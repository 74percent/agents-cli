import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { credsDir, homeDir } from './paths.mjs';

export const SECRET_ENV_NAMES = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_API_KEY_FILE',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
];

export function cleanSecretEnv(base = process.env) {
  const env = { ...base };
  for (const name of SECRET_ENV_NAMES) delete env[name];
  return env;
}

export class NoSecureStoreError extends Error {
  constructor(message) {
    super(message || '未找到可用的安全凭据存储');
    this.name = 'NoSecureStoreError';
  }
}

function findExecutable(name) {
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeout ?? 15000,
    maxBuffer: 10 * 1024 * 1024,
    env: cleanSecretEnv(process.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function secretToolPath() {
  return findExecutable('secret-tool');
}

function systemdCredsPath() {
  return findExecutable('systemd-creds');
}

export function credentialFilePath() {
  return path.join(credsDir(), 'deepseek.cred');
}

function systemdName() {
  return 'agents-deepseek';
}

let cachedSecretTool;
function secretToolUsable() {
  if (cachedSecretTool !== undefined) return cachedSecretTool;
  const bin = secretToolPath();
  if (!bin) {
    cachedSecretTool = false;
    return false;
  }
  const r = run(bin, ['lookup', 'service', 'agents-cli-probe', 'key', 'probe'], { timeout: 5000 });
  const stderr = (r.stderr || '').toLowerCase();
  const failedToConnect =
    stderr.includes('dbus') ||
    stderr.includes('cannot autolaunch') ||
    stderr.includes('no such file') && stderr.includes('bus');
  cachedSecretTool = !r.error && !failedToConnect && (r.status === 0 || r.status === 1);
  return cachedSecretTool;
}

let cachedSystemd;
function systemdCredsUsable() {
  if (cachedSystemd !== undefined) return cachedSystemd;
  const bin = systemdCredsPath();
  if (!bin) {
    cachedSystemd = false;
    return false;
  }
  const probeName = 'agents-cli-probe';
  const probeValue = 'agents-cli-probe-value';
  const enc = run(bin, ['encrypt', '--user', '--with-key=auto', `--name=${probeName}`, '-', '-'], {
    input: probeValue,
    timeout: 10000,
  });
  if (enc.error || enc.status !== 0 || !enc.stdout) {
    cachedSystemd = false;
    return false;
  }
  const dec = run(bin, ['decrypt', '--user', `--name=${probeName}`, '-', '-'], {
    input: enc.stdout,
    timeout: 10000,
  });
  cachedSystemd = !dec.error && dec.status === 0 && (dec.stdout || '').trim() === probeValue;
  return cachedSystemd;
}

export function secureStoreStatus() {
  if (process.platform !== 'linux') {
    return { available: false, backend: null, detail: `当前平台（${process.platform}）未在此部署中启用安全凭据存储` };
  }
  if (secretToolUsable()) {
    return { available: true, backend: 'secret-tool', detail: '通过 Secret Service（secret-tool）保存' };
  }
  if (systemdCredsUsable()) {
    return {
      available: true,
      backend: 'systemd-creds',
      detail: '通过 systemd-creds 用户作用域加密凭据文件保存（~/.agents/cli/credentials/deepseek.cred）',
    };
  }
  return {
    available: false,
    backend: null,
    detail: '未检测到可用的 Secret Service（secret-tool）或 systemd-creds 用户作用域加密；不会以明文保存 Key',
  };
}

function readSystemdCredential() {
  const bin = systemdCredsPath();
  const file = credentialFilePath();
  if (!bin || !fs.existsSync(file)) return null;
  const r = run(bin, ['decrypt', '--user', `--name=${systemdName()}`, file, '-'], { timeout: 15000 });
  if (r.error || r.status !== 0) {
    throw new Error('无法解密安全保存的 DeepSeek Key');
  }
  const value = (r.stdout || '').replace(/[\r\n]+$/, '');
  return value || null;
}

function writeSystemdCredential(key) {
  const bin = systemdCredsPath();
  if (!bin) throw new NoSecureStoreError();
  const dir = credsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
  const enc = run(bin, ['encrypt', '--user', '--with-key=auto', `--name=${systemdName()}`, '-', '-'], {
    input: key,
    timeout: 15000,
  });
  if (enc.error || enc.status !== 0 || !enc.stdout) {
    throw new Error('systemd-creds 加密失败');
  }
  const target = credentialFilePath();
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, enc.stdout, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    /* ignore */
  }
}

export function readKey() {
  if (process.platform !== 'linux') return null;
  let lastError = null;
  if (secretToolUsable()) {
    const bin = secretToolPath();
    const r = run(bin, ['lookup', 'service', 'agents-cli', 'key', 'deepseek-api-key'], { timeout: 10000 });
    if (!r.error && r.status === 0) {
      const value = (r.stdout || '').trim();
      if (value) return { key: value, backend: 'secret-tool' };
    } else if (r.error || r.status > 1) {
      lastError = 'Secret Service 读取失败';
    }
  }
  if (fs.existsSync(credentialFilePath())) {
    try {
      const value = readSystemdCredential();
      if (value) return { key: value, backend: 'systemd-creds' };
    } catch (err) {
      lastError = err.message;
    }
  }
  if (lastError) {
    const e = new Error(lastError);
    e.code = 'CRED_READ_FAILED';
    throw e;
  }
  return null;
}

export function saveKey(key) {
  if (process.platform !== 'linux') throw new NoSecureStoreError();
  if (secretToolUsable()) {
    const bin = secretToolPath();
    const r = run(
      bin,
      ['store', '--label=Agents CLI DeepSeek API Key', 'service', 'agents-cli', 'key', 'deepseek-api-key'],
      { input: key, timeout: 15000 },
    );
    if (r.error || r.status !== 0) throw new Error('Secret Service 保存失败');
    return { backend: 'secret-tool' };
  }
  if (systemdCredsUsable()) {
    writeSystemdCredential(key);
    return { backend: 'systemd-creds' };
  }
  throw new NoSecureStoreError(secureStoreStatus().detail);
}

export function deleteKey() {
  if (process.platform !== 'linux') return;
  if (secretToolUsable()) {
    const bin = secretToolPath();
    run(bin, ['clear', 'service', 'agents-cli', 'key', 'deepseek-api-key'], { timeout: 10000 });
  }
  try {
    fs.rmSync(credentialFilePath(), { force: true });
  } catch {
    /* ignore */
  }
}

export function credentialPathForDisplay() {
  const status = secureStoreStatus();
  if (status.backend === 'secret-tool') return 'Secret Service（service=agents-cli, key=deepseek-api-key）';
  if (status.backend === 'systemd-creds') return credentialFilePath();
  return '未知';
}

export function homeDirForCreds() {
  return homeDir();
}
