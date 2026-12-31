import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { downloadFile, httpRequest } from '../dist/core/http.js';
import { createProgress } from '../dist/progress.js';

test('interactive progress refreshes in place, fits the terminal and stops cleanly', t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frames = [];
  const out = { isTTY: true, columns: 80, write: s => frames.push(s) };
  const progress = createProgress(out);
  const message = '[2/5] Downloading Claude Code 2.1.358 (linux-x64)';
  progress.update(message);
  assert.match(frames[0], /Downloading Claude Code/);
  progress.update(message, 1048576);
  t.mock.timers.tick(100);
  assert.match(frames.at(-1), /1\.0 MiB/);
  assert.doesNotMatch(frames.at(-1), /%/);
  progress.update(message, 1048576, 2097152);
  t.mock.timers.tick(100);
  assert.match(frames.at(-1), /\[#####-----\] 50% 1\.0\/2\.0 MiB/);
  out.columns = 42;
  progress.update(message, 2097152, 2097152);
  assert.match(frames.at(-1), /100%/);
  assert.ok(frames.at(-1).replace('\r\x1b[2K', '').length < out.columns);
  progress.stop();
  assert.equal(frames.at(-1), '\r\x1b[2K');
  const count = frames.length;
  t.mock.timers.tick(500);
  assert.equal(frames.length, count);
});

test('redirected progress emits one plain line per stage', () => {
  const lines = [];
  const progress = createProgress({ write: s => lines.push(s) });
  progress.update('Installing Pi');
  progress.update('Downloading Claude Code');
  for (let n = 1; n <= 10; n++) progress.update('Downloading Claude Code', n, 10);
  progress.stop();
  assert.deepEqual(lines, ['Installing Pi...\n', 'Downloading Claude Code...\n']);
});

test('download progress counts file bytes and ignores compressed transfer lengths', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-progress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'download');
  const headers = { 'content-length': '6' };
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(Buffer.from('ab'));
            stream.enqueue(Buffer.from('cdef'));
            stream.close();
          },
        }),
        { headers },
      ),
  );
  const events = [];
  const download = expectedSize =>
    downloadFile('https://example.test/tool', file, {
      expectedSize,
      onProgress: (n, size) => events.push([n, size]),
    });
  await download();
  assert.deepEqual(events.splice(0), [
    [2, 6],
    [6, 6],
  ]);
  headers['content-encoding'] = 'gzip';
  headers['content-length'] = '20';
  await download();
  assert.deepEqual(events.splice(0), [
    [2, undefined],
    [6, undefined],
  ]);
  await download(6);
  assert.deepEqual(events.splice(0), [
    [2, 6],
    [6, 6],
  ]);
  await assert.rejects(download(7), /Size mismatch/);
  assert.equal(fs.existsSync(file), false);
});

function captureBackoff(t) {
  const delays = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 2000 || ms === 5000) {
      delays.push(ms);
      return schedule(fn, 0, ...args);
    }
    return schedule(fn, ms, ...args);
  });
  return delays;
}

test('downloads restart cleanly after a partial stream and a temporary HTTP error', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'download');
  const delays = captureBackoff(t);
  const notices = [];
  const bytes = [];
  let calls = 0;
  let partial;
  const server = http.createServer((_, res) => {
    calls++;
    if (calls === 1) {
      partial = res;
      res.write('bad');
    } else if (calls === 2) res.writeHead(503).end();
    else res.end('good');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const result = await downloadFile(`http://127.0.0.1:${server.address().port}/tool`, file, {
    expectedSize: 4,
    timeout: 3000,
    onRetry: (...args) => {
      assert.equal(fs.existsSync(file), false);
      notices.push(args);
    },
    onProgress: n => {
      bytes.push(n);
      if (calls === 1) partial.destroy();
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 5000]);
  assert.deepEqual(notices, [
    [2, 2],
    [3, 5],
  ]);
  assert.deepEqual(bytes, [3, 4]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'good');
  assert.deepEqual(result, { size: 4, sha256: createHash('sha256').update('good').digest('hex') });
});

test('GET gets a fresh timeout per attempt and stops after three attempts', async t => {
  const delays = captureBackoff(t);
  const signals = new Set();
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    signals.add(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  await assert.rejects(httpRequest('https://example.test/latest', { timeout: 5 }), /Request timed out/);
  assert.equal(signals.size, 3);
  assert.deepEqual(delays, [2000, 5000]);
});

test('permanent errors, validation failures and model requests are never retried', async t => {
  const delays = captureBackoff(t);
  const url = 'https://example.test/test';
  const responses = [404, 200, 503, 0];
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    const status = responses.shift();
    if (!status) throw new TypeError('terminated');
    return new Response('too long', { status });
  });
  assert.equal((await httpRequest(url)).status, 404);
  await assert.rejects(httpRequest(url, { maxBytes: 1 }), /too large/);
  const post = { method: 'POST', body: '{}' };
  assert.equal((await httpRequest(url, post)).status, 503);
  await assert.rejects(httpRequest(url, post), /terminated/);
  assert.equal(fetch.mock.callCount(), 4);
  assert.deepEqual(delays, []);
});

test('an undefined file timeout keeps the ten-minute default', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const schedule = globalThis.setTimeout;
  const seen = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    seen.push(ms);
    return schedule(fn, ms, ...args);
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  await downloadFile('https://example.test/download', path.join(dir, 'data'), { timeout: undefined });
  assert.equal(seen[0], 600000);
});

test('download timeouts identify the file operation', async t => {
  const delays = captureBackoff(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(
    globalThis,
    'fetch',
    async (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  );
  await assert.rejects(
    downloadFile('https://example.test/file', path.join(dir, 'file'), { timeout: 5 }),
    /Download timed out/,
  );
  assert.deepEqual(delays, [2000, 5000]);
});
