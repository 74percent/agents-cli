import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { safeRm } from './system.js';

const USER_AGENT = 'agx/1.0';
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeout?: number;
  maxBytes?: number;
  redirects?: number;
  onRetry?: (attempt: number, seconds: number) => void;
}

function assertHttpUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Unsupported protocol');
  return url;
}

/** Single shared redirect + timeout fetch helper used by both buffered and streaming calls. */
async function fetchFollowingRedirects(
  urlString: string,
  opts: RequestOptions,
  signal: AbortSignal,
): Promise<Response> {
  let url = assertHttpUrl(urlString);
  let headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...(opts.headers || {}) };
  let redirectsLeft = opts.redirects ?? 5;
  while (true) {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      redirect: 'manual',
      signal,
    });
    const location = res.headers.get('location');
    if (REDIRECT_CODES.has(res.status) && location && redirectsLeft > 0) {
      const nextUrl = assertHttpUrl(new URL(location, url).toString());
      if (url.protocol === 'https:' && nextUrl.protocol === 'http:') {
        await res.body?.cancel().catch(() => {});
        throw new Error('Refusing insecure redirect from HTTPS to HTTP');
      }
      if (nextUrl.origin !== url.origin) {
        const sanitized: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() !== 'authorization') sanitized[k] = v;
        }
        headers = sanitized;
      }
      url = nextUrl;
      redirectsLeft--;
      await res.body?.cancel().catch(() => {});
      continue;
    }
    return res;
  }
}

const RETRY_DELAYS = [2, 5];
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function interrupted(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException };
  const code = err?.cause?.code ?? err?.code;
  return code
    ? /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_(SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(
        code,
      )
    : err instanceof TypeError && (err.message === 'terminated' || err.message === 'fetch failed');
}

// Each GET attempt owns a fresh timeout and reads the entire response, including streamed files.
async function request<T>(
  url: string,
  opts: RequestOptions,
  read: (res: Response) => Promise<T>,
  operation = 'Request',
): Promise<T> {
  const retry = (opts.method ?? 'GET').toUpperCase() === 'GET' && opts.body === undefined;
  for (let i = 0; ; i++) {
    const delay = retry ? RETRY_DELAYS[i] : 0;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeout ?? 30_000);
    try {
      const res = await fetchFollowingRedirects(url, opts, controller.signal);
      if (!delay || !TRANSIENT_STATUS.has(res.status)) return await read(res);
      await res.body?.cancel().catch(() => {});
    } catch (err) {
      const timeout = controller.signal.aborted;
      if (!timeout && !interrupted(err)) throw err;
      if (!delay) {
        if (timeout) throw new Error(`${operation} timed out`);
        if (!i) throw err;
        throw new Error(`${operation} interrupted after ${i + 1} attempts`, { cause: err });
      }
    } finally {
      clearTimeout(timer);
    }
    opts.onRetry?.(i + 2, delay);
    await new Promise(resolve => setTimeout(resolve, delay * 1000));
  }
}

export async function httpRequest(
  urlString: string,
  opts: RequestOptions = {},
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const maxBytes = opts.maxBytes ?? 120 * 1024 * 1024;
  return request(urlString, opts, async res => {
    const reader = res.body?.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error('Response too large');
        }
        chunks.push(Buffer.from(value));
      }
    }
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks) };
  });
}

export async function fetchJson<T = unknown>(urlString: string, opts: RequestOptions = {}): Promise<T> {
  const res = await httpRequest(urlString, {
    ...opts,
    headers: { Accept: 'application/json', ...(opts.headers || {}) },
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  try {
    return JSON.parse(res.body.toString('utf8')) as T;
  } catch {
    throw new Error('Invalid JSON response');
  }
}

export async function fetchText(urlString: string, opts: RequestOptions = {}): Promise<string> {
  const res = await httpRequest(urlString, { ...opts, headers: { Accept: 'text/plain', ...(opts.headers || {}) } });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return res.body.toString('utf8');
}

export async function downloadFile(
  urlString: string,
  dest: string,
  opts: RequestOptions & {
    expectedSize?: number | null;
    mode?: number;
    onProgress?: (received: number, total?: number) => void;
  } = {},
): Promise<{ size: number; sha256: string }> {
  const expectedSize =
    typeof opts.expectedSize === 'number' && Number.isFinite(opts.expectedSize) ? opts.expectedSize : null;
  const maxBytes = opts.maxBytes ?? (expectedSize ? expectedSize + 1024 * 1024 : 1024 * 1024 * 1024);
  return request(
    urlString,
    { ...opts, timeout: opts.timeout ?? 10 * 60_000 },
    async res => {
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`Download failed: HTTP ${res.status}`);
      }
      if (!res.body) throw new Error('Download returned an empty body');
      // Fetch decodes compressed bodies, so their wire length is not the file size.
      const length =
        expectedSize ?? (res.headers.has('content-encoding') ? 0 : Number(res.headers.get('content-length')));
      const size = Number.isSafeInteger(length) && length > 0 ? length : undefined;
      const hash = crypto.createHash('sha256');
      let total = 0;
      const nodeStream = Readable.fromWeb(res.body as unknown as WebReadableStream);
      nodeStream.on('data', (chunk: Buffer) => {
        hash.update(chunk);
        total += chunk.length;
        if (total > maxBytes) nodeStream.destroy(new Error('Download too large'));
        else opts.onProgress?.(total, size);
      });
      try {
        await pipeline(nodeStream, fs.createWriteStream(dest, { mode: opts.mode ?? 0o755 }));
        if (expectedSize !== null && total !== expectedSize) {
          throw new Error(`Size mismatch. Expected ${expectedSize}, got ${total}`);
        }
        return { size: total, sha256: hash.digest('hex') };
      } catch (err) {
        safeRm(dest);
        throw err;
      }
    },
    'Download',
  );
}
