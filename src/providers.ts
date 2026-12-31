import path from 'node:path';
import type { AppLayout, ProviderProfile } from './core/contracts.js';
import { DEFAULT_EFFORT, DEFAULT_MODEL, DEFAULT_PROVIDER } from './core/paths.js';
import { httpRequest } from './core/http.js';
import { readJsonLoose, readJsonLooseText, sanitizeDetail } from './core/system.js';

export function isOfficialDeepSeekUrl(raw: string | null | undefined, { claude = false } = {}): boolean {
  if (!raw) return true;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (u.hostname.toLowerCase() !== 'api.deepseek.com') return false;
    if (u.port && u.port !== '443') return false;
    return !claude || ['/anthropic', '/anthropic/', '/anthropic/v1'].includes(u.pathname);
  } catch {
    return false;
  }
}

function checkOpenCodeBase(obj: Record<string, unknown> | null): string | null {
  const ds = (obj?.providers as Record<string, Record<string, unknown>> | undefined)?.deepseek;
  if (!ds || typeof ds !== 'object') return null;
  const settings = ds.settings as Record<string, unknown> | undefined;
  const base = (settings?.baseURL || settings?.baseUrl || ds.baseURL || ds.baseUrl) as string | undefined;
  if (base && !isOfficialDeepSeekUrl(base))
    return 'OpenCode config: DeepSeek baseURL does not point to the official endpoint';
  const models = ds.models as Record<string, { settings?: { baseURL?: string; baseUrl?: string } }> | undefined;
  for (const m of Object.values(models || {})) {
    const b = m?.settings?.baseURL || m?.settings?.baseUrl;
    if (b && !isOfficialDeepSeekUrl(b)) return 'OpenCode model config: baseURL does not point to the official endpoint';
  }
  return null;
}

function openCodeConfigFiles(layout: AppLayout, cwd?: string): string[] {
  const files = ['opencode.json', 'opencode.jsonc'].map(f => path.join(layout.opencodeConfigDir(), f));
  const dirs: string[] = [];
  for (let d = path.resolve(cwd || process.cwd()); ; d = path.dirname(d)) {
    dirs.unshift(d);
    if (path.dirname(d) === d) break;
  }
  for (const d of dirs) {
    files.push(
      path.join(d, 'opencode.json'),
      path.join(d, 'opencode.jsonc'),
      path.join(d, '.opencode', 'opencode.json'),
      path.join(d, '.opencode', 'opencode.jsonc'),
    );
  }
  return files;
}

export function deepseekChat(key: string, body: Record<string, unknown>, timeout: number, maxBytes: number) {
  return httpRequest('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    timeout,
    maxBytes,
    redirects: 0,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
}

export const deepseekProvider: ProviderProfile = {
  id: 'deepseek',
  title: 'DeepSeek',
  envKey: 'DEEPSEEK_API_KEY',
  baseUrl: 'https://api.deepseek.com/',
  anthropicBaseUrl: 'https://api.deepseek.com/anthropic',
  defaultModel: DEFAULT_MODEL,
  defaultEffort: DEFAULT_EFFORT,
  requiresCredential: true,

  detectUnsafeOverride({ toolName, args, env, layout, cwd, anyConfigArg }) {
    for (const name of ['DEEPSEEK_BASE_URL', 'DEEPSEEK_API_BASE', 'DEEPSEEK_API_URL']) {
      if (env[name] && !isOfficialDeepSeekUrl(env[name])) return `${name} does not use the official DeepSeek endpoint`;
    }
    if (toolName === 'claude') {
      if (env.ANTHROPIC_BASE_URL && !isOfficialDeepSeekUrl(env.ANTHROPIC_BASE_URL, { claude: true }))
        return 'ANTHROPIC_BASE_URL does not use the official DeepSeek endpoint';
      for (const file of [layout.claudeHome(), path.join(cwd || process.cwd(), '.claude')].flatMap(d => [
        path.join(d, 'settings.json'),
        path.join(d, 'settings.local.json'),
      ])) {
        const b = readJsonLoose<{ env?: { ANTHROPIC_BASE_URL?: string } }>(file)?.env?.ANTHROPIC_BASE_URL;
        if (b && !isOfficialDeepSeekUrl(b, { claude: true }))
          return `Claude config ${file}: ANTHROPIC_BASE_URL does not use the official DeepSeek endpoint`;
      }
    }
    if (toolName === 'pi') {
      for (const file of [
        path.join(layout.piAgentDir(), 'models.json'),
        path.join(cwd || process.cwd(), '.pi', 'models.json'),
      ]) {
        const p = readJsonLoose<{
          providers?: {
            deepseek?: { baseUrl?: string; baseURL?: string; models?: Array<{ baseUrl?: string; baseURL?: string }> };
          };
        }>(file)?.providers?.deepseek;
        if (p && (p.baseUrl || p.baseURL) && !isOfficialDeepSeekUrl(p.baseUrl || p.baseURL))
          return `Pi config ${file}: DeepSeek baseUrl does not point to the official endpoint`;
        if (p?.models?.some(m => (m?.baseUrl || m?.baseURL) && !isOfficialDeepSeekUrl(m.baseUrl || m.baseURL)))
          return `Pi model config ${file}: baseUrl does not point to the official endpoint`;
      }
    }
    if (toolName === 'opencode') {
      const fromEnv =
        (env.OPENCODE_CONFIG_CONTENT && checkOpenCodeBase(readJsonLooseText(env.OPENCODE_CONFIG_CONTENT))) ||
        (env.OPENCODE_CONFIG && checkOpenCodeBase(readJsonLoose(env.OPENCODE_CONFIG)));
      if (fromEnv) return fromEnv;
      for (const file of openCodeConfigFiles(layout, cwd)) {
        const issue = checkOpenCodeBase(readJsonLoose(file));
        if (issue) return `${issue} (${file})`;
      }
    }
    if (toolName === 'codex' && anyConfigArg) {
      const p = anyConfigArg(args, k => k === 'model_provider');
      if (p?.value && p.value !== 'deepseek')
        return `Codex explicitly selected a different model_provider (${p.value})`;
      if (anyConfigArg(args, (k, v) => k.endsWith('base_url') && Boolean(v) && !isOfficialDeepSeekUrl(v))) {
        return 'Codex overridden base_url does not use the official DeepSeek endpoint';
      }
    }
    return null;
  },

  async validateCredential(key, { model = DEFAULT_MODEL, effort = DEFAULT_EFFORT } = {}) {
    let res;
    try {
      res = await deepseekChat(
        key,
        {
          model,
          messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
          max_tokens: 128,
          stream: false,
          thinking: { type: 'enabled' },
          reasoning_effort: effort,
        },
        25_000,
        2 * 1024 * 1024,
      );
    } catch (err) {
      const e = err as Error & { code?: string; cause?: { code?: string } };
      const code = e?.cause?.code || e?.code;
      const reason =
        code === 'ENOTFOUND'
          ? 'DNS lookup failed'
          : code === 'ECONNREFUSED'
            ? 'Connection refused'
            : /timeout/i.test(String(e?.message))
              ? 'Request timed out'
              : e?.message || 'Network error';
      return { ok: false, kind: 'network', message: `Network error: ${reason}` };
    }
    const text = res.body.toString('utf8');
    let parsed: {
      model?: string;
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      error?: { message?: string; type?: string };
    } | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* ignore */
    }
    if (res.status === 200 && parsed) {
      const msg = parsed.choices?.[0]?.message;
      if (!msg?.content?.trim()) return { ok: false, kind: 'model', message: 'No usable response from DeepSeek.' };
      return {
        ok: true,
        status: 200,
        model: parsed.model || model,
        effort,
        reasoning: Boolean(msg.reasoning_content),
        responseModel: parsed.model || null,
      };
    }
    const safeMsg = sanitizeDetail(
      parsed?.error?.message || parsed?.error?.type || text.slice(0, 200) || `HTTP ${res.status}`,
      [key],
    );
    if (res.status === 401 || res.status === 403)
      return { ok: false, kind: 'auth', status: res.status, message: `Key invalid or unauthorized: ${safeMsg}` };
    if ([400, 404, 422].includes(res.status))
      return {
        ok: false,
        kind: 'model',
        status: res.status,
        message: `Model unavailable or request rejected: ${safeMsg}`,
      };
    return { ok: false, kind: 'http', status: res.status, message: `API error (HTTP ${res.status}): ${safeMsg}` };
  },
};

export const noneProvider: ProviderProfile = {
  id: 'none',
  title: 'None (manage CLIs only)',
  envKey: null,
  defaultModel: null,
  defaultEffort: null,
  requiresCredential: false,
  detectUnsafeOverride: () => null,
  validateCredential: async () => ({ ok: true, skipped: true }),
};

export const PROVIDERS: ProviderProfile[] = [deepseekProvider, noneProvider];
export const providerById = (id?: string | null): ProviderProfile | null =>
  PROVIDERS.find(p => p.id === (id || DEFAULT_PROVIDER)) || null;
export const listProviderIds = (): string[] => PROVIDERS.map(p => p.id);
