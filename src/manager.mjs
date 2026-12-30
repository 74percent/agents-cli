import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_MODEL,
  DEFAULT_EFFORT,
  UPDATE_INTERVAL_HOURS,
  homeDir,
  managedRoot,
  binDir,
  libDir,
  assetsDir,
  appDir,
  credsDir,
  stateFile,
  logsDir,
  stagingDir,
  backupsDir,
  lockDir,
  managedBin,
  vendorAgyCandidates,
  opencodeConfigDir,
  claudeVendorEntry,
  claudeVersionsDir,
} from './paths.mjs';
import {
  TOOLS,
  toolByName,
  appBinPath,
  getPackageVersion,
  getInstalledStatus,
  runVersionCheck,
  findVendorAgy,
  findVendorClaude,
  legacyClaudeNpmBin,
  findConflictEntries,
  isProcessUsingPath,
  parseVersion,
  semverCompare,
  satisfiesNodeRange,
  isManagedBound,
} from './tools.mjs';
import {
  secureStoreStatus,
  readKey,
  saveKey,
  cleanSecretEnv,
  NoSecureStoreError,
} from './creds.mjs';

export class LockBusyError extends Error {
  constructor() {
    super('另一个 agents 更新任务正在运行');
    this.name = 'LockBusyError';
  }
}

export function nowIso() {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

export function ensureRootDirs() {
  for (const dir of [managedRoot(), binDir(), libDir(), assetsDir(), appDir(''), credsDir(), stateDirSafe(), logsDir(), stagingDir(), backupsDir(), lockDir()]) {
    if (!dir) continue;
    fs.mkdirSync(dir, { recursive: true });
  }
  try {
    fs.chmodSync(managedRoot(), 0o700);
    fs.chmodSync(credsDir(), 0o700);
    fs.chmodSync(backupsDir(), 0o700);
    fs.chmodSync(logsDir(), 0o700);
    fs.chmodSync(stagingDir(), 0o700);
    fs.chmodSync(lockDir(), 0o700);
  } catch {
    /* ignore */
  }
  const apps = path.join(managedRoot(), 'apps');
  try {
    fs.chmodSync(apps, 0o755);
  } catch {
    /* ignore */
  }
}

function stateDirSafe() {
  return path.dirname(stateFile());
}

export function loadState() {
  try {
    const raw = fs.readFileSync(stateFile(), 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') throw new Error('bad state');
    if (!data.tools) data.tools = {};
    return data;
  } catch {
    return {
      schemaVersion: 1,
      defaultModel: DEFAULT_MODEL,
      reasoningEffort: DEFAULT_EFFORT,
      updateIntervalHours: UPDATE_INTERVAL_HOURS,
      tools: {},
      updateTask: null,
      keyValidation: null,
      createdAt: nowIso(),
    };
  }
}

export function saveState(state) {
  ensureRootDirs();
  const tmp = `${stateFile()}.tmp-${process.pid}-${Date.now()}`;
  const content = JSON.stringify(state, null, 2) + '\n';
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, stateFile());
}

export function appendLog(message) {
  try {
    ensureRootDirs();
    const line = `[${nowIso()}] ${String(message).replace(/[\r\n]+/g, ' ')}\n`;
    fs.appendFileSync(path.join(logsDir(), 'update.log'), line, { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid) {
  if (!pid || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export async function acquireLock({ waitMs = 30000 } = {}) {
  ensureRootDirs();
  const lockFile = path.join(lockDir(), 'update.lock');
  const start = Date.now();
  while (true) {
    try {
      fs.writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.pid, startedAt: Date.now(), createdAt: nowIso() }),
        { flag: 'wx', mode: 0o600 },
      );
      return () => {
        try {
          const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
          if (data.pid === process.pid) fs.rmSync(lockFile, { force: true });
        } catch {
          try {
            fs.rmSync(lockFile, { force: true });
          } catch {
            /* ignore */
          }
        }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (!pidAlive(data.pid) || Date.now() - (data.startedAt || 0) > 2 * 60 * 60 * 1000) stale = true;
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {
          /* ignore */
        }
        continue;
      }
      if (Date.now() - start >= waitMs) throw new LockBusyError();
      await sleep(500);
    }
  }
}

function httpRequest(urlString, opts = {}) {
  const timeout = opts.timeout ?? 30000;
  const maxBytes = opts.maxBytes ?? 120 * 1024 * 1024;
  const redirects = opts.redirects ?? 5;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (err) {
      reject(new Error('无效的 URL'));
      return;
    }
    const mod = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
    if (!mod) {
      reject(new Error('不支持的协议'));
      return;
    }
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: opts.method || 'GET',
        headers: opts.headers || {},
        timeout,
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirects > 0) {
          const nextUrl = new URL(res.headers.location, url).toString();
          res.resume();
          httpRequest(nextUrl, { ...opts, redirects: redirects - 1 }).then(resolve, reject);
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('响应过大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function registryBase() {
  const raw =
    process.env.npm_config_registry ||
    process.env.NPM_CONFIG_REGISTRY ||
    'https://registry.npmjs.org';
  return raw.replace(/\/+$/, '');
}

async function fetchLatestPackage(tool) {
  const base = registryBase();
  const url = `${base}/${encodeURIComponent(tool.pkg)}`;
  const res = await httpRequest(url, {
    timeout: 30000,
    headers: { Accept: 'application/json', 'User-Agent': 'agents-cli/1.0' },
  });
  if (res.status !== 200) {
    throw new Error(`npm registry 返回 HTTP ${res.status}`);
  }
  let meta;
  try {
    meta = JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new Error('npm registry 返回格式无效');
  }
  const latest = meta['dist-tags'] && meta['dist-tags'].latest;
  if (!latest) throw new Error('未找到 latest 标签');
  const vmeta = (meta.versions && meta.versions[latest]) || {};
  return {
    latest,
    prerelease: String(latest).includes('-'),
    os: vmeta.os || null,
    cpu: vmeta.cpu || null,
    engines: vmeta.engines || null,
    deprecated: vmeta.deprecated || null,
    registry: base,
  };
}

function checkCompatibility(meta) {
  if (meta.os && Array.isArray(meta.os) && !meta.os.includes(process.platform)) {
    return `平台不兼容：包仅支持 ${meta.os.join(', ')}，当前 ${process.platform}`;
  }
  if (meta.cpu && Array.isArray(meta.cpu) && !meta.cpu.includes(process.arch)) {
    return `架构不兼容：包仅支持 ${meta.cpu.join(', ')}，当前 ${process.arch}`;
  }
  if (meta.engines && meta.engines.node && !satisfiesNodeRange(meta.engines.node, process.versions.node)) {
    return `Node 版本不兼容：需要 ${meta.engines.node}，当前 ${process.versions.node}`;
  }
  return null;
}

function findExecutable(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function shortOutput(text, limit = 400) {
  const s = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

function sanitizeDetail(text) {
  let s = shortOutput(text, 500);
  for (const secret of [process.env.DEEPSEEK_API_KEY, process.env.ANTHROPIC_AUTH_TOKEN]) {
    if (secret && secret.length > 4) s = s.split(secret).join('<redacted>');
  }
  return s;
}

function installEnv() {
  const env = cleanSecretEnv(process.env);
  env.npm_config_audit = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_update_notifier = 'false';
  env.npm_config_ignore_scripts = 'false';
  env.npm_config_progress = 'false';
  env.NO_COLOR = '1';
  env.CI = '1';
  return env;
}

function runNpmInstall(tool, version, dest) {
  const npm = findExecutable(process.platform === 'win32' ? 'npm.cmd' : 'npm');
  if (!npm) throw new Error('未找到 npm 命令');
  const pkgJson = {
    name: `agents-${tool.name}`,
    private: true,
    version: '0.0.0',
    description: 'Managed by agents CLI',
  };
  fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n');
  const args = [
    'install',
    '--prefix',
    dest,
    '--no-audit',
    '--no-fund',
    '--omit=dev',
    '--loglevel=error',
    `${tool.pkg}@${version}`,
  ];
  const r = spawnSync(npm, args, {
    cwd: dest,
    env: installEnv(),
    encoding: 'utf8',
    timeout: 20 * 60 * 1000,
    maxBuffer: 60 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) throw new Error(`npm install 失败：${r.error.message}`);
  if (r.status !== 0) {
    const msg = shortOutput(`${r.stderr || ''} ${r.stdout || ''}`) || `退出码 ${r.status}`;
    throw new Error(`npm install 失败：${msg}`);
  }
}

function backupShellProfiles() {
  const files = [path.join(homeDir(), '.profile'), path.join(homeDir(), '.bashrc'), path.join(homeDir(), '.zshrc')];
  fs.mkdirSync(backupsDir(), { recursive: true, mode: 0o700 });
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const dst = path.join(backupsDir(), `${path.basename(f)}.bak-${Date.now()}`);
    try {
      fs.copyFileSync(f, dst);
      fs.chmodSync(dst, 0o600);
    } catch {
      /* ignore */
    }
  }
}

async function ensureAgy(state, opts = {}) {
  const installed = getInstalledStatus(toolByName('agy'), {
    fallbackVersion: state.tools.agy && state.tools.agy.version,
  });
  if (installed.installed) {
    const action = '复用';
    recordTool(state, 'agy', {
      installed: true,
      version: installed.version || null,
      source: installed.source,
      lastResult: '厂商自更新（状态已确认）',
    });
    if (!opts.scheduled) appendLog(`agy 复用（厂商自更新）：${installed.version || '未知'}`);
    return { tool: 'agy', ok: true, action, version: installed.version || null, detail: '官方原生安装，厂商自更新' };
  }
  const staging = path.join(stagingDir(), `agy-install-${Date.now()}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  backupShellProfiles();
  try {
    const url = 'https://antigravity.google/cli/install.sh';
    const res = opts.agyScriptPath
      ? { status: 200, body: fs.readFileSync(opts.agyScriptPath) }
      : await httpRequest(url, { timeout: 30000, maxBytes: 2 * 1024 * 1024 });
    if (res.status !== 200) throw new Error(`下载官方安装脚本失败：HTTP ${res.status}`);
    const script = path.join(staging, 'install.sh');
    fs.writeFileSync(script, res.body, { mode: 0o700 });
    const r = spawnSync(process.platform === 'win32' ? 'powershell.exe' : '/bin/bash', process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass', '-File', script] : [script], {
      env: installEnv(),
      encoding: 'utf8',
      timeout: 25 * 60 * 1000,
      maxBuffer: 40 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.error) throw new Error(`官方安装脚本失败：${r.error.message}`);
    if (r.status !== 0) {
      throw new Error(`官方安装脚本失败：${shortOutput(`${r.stderr || ''} ${r.stdout || ''}`) || `退出码 ${r.status}`}`);
    }
    const check = getInstalledStatus(toolByName('agy'));
    if (!check.installed || !check.healthy) {
      throw new Error('agy 已安装但版本校验失败');
    }
    recordTool(state, 'agy', {
      installed: true,
      version: check.version || null,
      source: check.source,
      lastResult: '新装（官方原生安装）',
    });
    appendLog(`agy 新装：${check.version || '未知'}`);
    return { tool: 'agy', ok: true, action: '新装', version: check.version || null, detail: '官方原生安装，厂商自更新' };
  } catch (err) {
    recordTool(state, 'agy', {
      installed: Boolean(findVendorAgy()),
      lastResult: `失败：${sanitizeDetail(err.message)}`,
    });
    appendLog(`agy 安装失败：${sanitizeDetail(err.message)}`);
    return { tool: 'agy', ok: false, action: '失败', version: null, detail: sanitizeDetail(err.message) };
  } finally {
    try {
      fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

const CLAUDE_RELEASE_BASE = 'https://downloads.claude.ai/claude-code-releases';

function claudePlatformKey() {
  const p = process.platform;
  const a = process.arch;
  if (p === 'linux') {
    let musl = false;
    try {
      musl = fs.existsSync('/lib/ld-musl-x86_64.so.1') || fs.existsSync('/lib/ld-musl-aarch64.so.1');
    } catch {
      /* ignore */
    }
    return `linux-${a}${musl ? '-musl' : ''}`;
  }
  if (p === 'darwin') return `darwin-${a}`;
  if (p === 'win32') return `win32-${a}`;
  throw new Error(`不支持的平台：${p} ${a}`);
}

async function fetchClaudeLatestVersion() {
  const res = await httpRequest(`${CLAUDE_RELEASE_BASE}/latest`, {
    timeout: 30000,
    maxBytes: 4096,
    headers: { Accept: 'text/plain', 'User-Agent': 'agents-cli/1.0' },
  });
  if (res.status !== 200) throw new Error(`官方版本接口返回 HTTP ${res.status}`);
  const version = res.body.toString('utf8').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`官方版本号无效：${version.slice(0, 40)}`);
  }
  return version;
}

function downloadFile(urlString, dest, opts = {}) {
  const timeout = opts.timeout ?? 10 * 60 * 1000;
  const redirects = opts.redirects ?? 5;
  const expectedSize = Number.isFinite(opts.expectedSize) ? opts.expectedSize : null;
  const maxBytes = opts.maxBytes ?? (expectedSize ? expectedSize + 1024 * 1024 : 1024 * 1024 * 1024);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        fs.rmSync(dest, { force: true });
      } catch {
        /* ignore */
      }
      reject(err);
    };
    const start = (urlStr, redirectsLeft) => {
      let url;
      try {
        url = new URL(urlStr);
      } catch {
        fail(new Error('无效的下载 URL'));
        return;
      }
      const mod = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
      if (!mod) {
        fail(new Error('不支持的下载协议'));
        return;
      }
      const req = mod.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: 'GET',
          headers: { 'User-Agent': 'agents-cli/1.0', ...(opts.headers || {}) },
          timeout,
        },
        (res) => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            start(new URL(res.headers.location, url).toString(), redirectsLeft - 1);
            return;
          }
          if (status !== 200) {
            res.resume();
            fail(new Error(`下载失败：HTTP ${status}`));
            return;
          }
          const hash = crypto.createHash('sha256');
          let total = 0;
          let aborted = false;
          const out = fs.createWriteStream(dest, { mode: 0o755 });
          res.on('data', (chunk) => {
            hash.update(chunk);
            total += chunk.length;
            if (total > maxBytes) {
              aborted = true;
              req.destroy(new Error('下载内容过大'));
              out.destroy();
            }
          });
          res.on('error', (err) => {
            if (!aborted) {
              out.destroy();
              fail(err);
            }
          });
          out.on('error', (err) => fail(err));
          res.pipe(out);
          out.on('finish', () => {
            if (aborted) return;
            if (expectedSize !== null && total !== expectedSize) {
              fail(new Error(`下载大小不匹配：期望 ${expectedSize}，实际 ${total}`));
              return;
            }
            if (settled) return;
            settled = true;
            resolve({ size: total, sha256: hash.digest('hex') });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('下载超时')));
      req.on('error', (err) => {
        if (!settled) fail(err);
      });
      req.end();
    };
    start(urlString, redirects);
  });
}

function swapClaudeBinary(stagedBin, version) {
  const versionsDir = claudeVersionsDir();
  fs.mkdirSync(versionsDir, { recursive: true });
  const target = path.join(versionsDir, version);
  const entry = claudeVendorEntry();
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  let targetBackup = null;
  let oldEntry = null;
  try {
    if (fs.existsSync(target)) {
      targetBackup = path.join(backupsDir(), `claude-version-${version}-${Date.now()}`);
      fs.mkdirSync(backupsDir(), { recursive: true, mode: 0o700 });
      fs.renameSync(target, targetBackup);
    }
    fs.renameSync(stagedBin, target);
    fs.chmodSync(target, 0o755);
    const targetCheck = runVersionCheck(target, ['--version'], { timeout: 30000 });
    if (!targetCheck.ok || (targetCheck.version && semverCompare(targetCheck.version, version) !== 0)) {
      throw new Error(`官方二进制校验失败：${targetCheck.error || targetCheck.version || '未知错误'}`);
    }
    try {
      const st = fs.lstatSync(entry);
      if (st.isSymbolicLink()) {
        oldEntry = { type: 'symlink', target: fs.readlinkSync(entry) };
      } else {
        fs.mkdirSync(backupsDir(), { recursive: true, mode: 0o700 });
        oldEntry = { type: 'file', backup: path.join(backupsDir(), `claude-entry-${Date.now()}`) };
        fs.renameSync(entry, oldEntry.backup);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    const tmpLink = `${entry}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.rmSync(tmpLink, { force: true });
    } catch {
      /* ignore */
    }
    fs.symlinkSync(target, tmpLink);
    fs.renameSync(tmpLink, entry);
    const entryCheck = runVersionCheck(entry, ['--version'], { timeout: 30000 });
    if (!entryCheck.ok) throw new Error(`官方入口校验失败：${entryCheck.error || '未知错误'}`);
    if (targetBackup && fs.existsSync(targetBackup)) {
      try {
        fs.rmSync(targetBackup, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    return { target, oldEntry };
  } catch (err) {
    try {
      if (oldEntry) {
        if (oldEntry.type === 'symlink') {
          const tmp = `${entry}.rollback-${process.pid}-${Date.now()}`;
          try {
            fs.rmSync(tmp, { force: true });
          } catch {
            /* ignore */
          }
          fs.symlinkSync(oldEntry.target, tmp);
          fs.renameSync(tmp, entry);
        } else {
          try {
            fs.rmSync(entry, { force: true });
          } catch {
            /* ignore */
          }
          if (oldEntry.backup && fs.existsSync(oldEntry.backup)) fs.renameSync(oldEntry.backup, entry);
        }
      } else {
        try {
          const st = fs.lstatSync(entry);
          if (st.isSymbolicLink()) fs.rmSync(entry, { force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (targetBackup && fs.existsSync(targetBackup)) {
      try {
        fs.renameSync(targetBackup, target);
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}

async function ensureClaude(state, opts = {}) {
  const tool = toolByName('claude');
  const legacyDir = appDir('claude');
  const hadLegacyNpm = Boolean(legacyClaudeNpmBin()) || fs.existsSync(path.join(legacyDir, 'node_modules', '@anthropic-ai', 'claude-code'));
  const current = getInstalledStatus(tool, {
    fallbackVersion: state.tools && state.tools.claude && state.tools.claude.version,
  });
  const usingLegacyNpm = Boolean(current.legacyNpm) || Boolean(findVendorClaude() === null && hadLegacyNpm);
  let currentHealthy = current.installed && current.healthy;
  if (currentHealthy) {
    const check = runVersionCheck(appBinPath(tool), tool.versionArgs, { timeout: 20000 });
    currentHealthy = check.ok;
    if (check.version) current.version = check.version;
  }

  let latest;
  try {
    latest = await fetchClaudeLatestVersion();
  } catch (err) {
    const detail = sanitizeDetail(err.message);
    const action = current.installed && currentHealthy ? '失败（网络，保留原程序）' : '待处理（网络不可用）';
    recordTool(state, 'claude', {
      installed: current.installed,
      version: current.version || null,
      source: current.source,
      lastResult: action,
      lastError: detail,
    });
    appendLog(`claude ${action}：${detail}`);
    return { tool: 'claude', ok: false, action, version: current.version || null, detail };
  }

  if (currentHealthy && !usingLegacyNpm && current.version && semverCompare(current.version, latest) === 0) {
    let cleanedLegacy = false;
    if (hadLegacyNpm && !isProcessUsingPath(legacyDir).length) {
      try {
        fs.rmSync(legacyDir, { recursive: true, force: true });
        cleanedLegacy = true;
      } catch {
        /* ignore */
      }
    }
    recordTool(state, 'claude', {
      installed: true,
      version: current.version,
      source: '官方原生下载（downloads.claude.ai/claude-code-releases）',
      pkg: null,
      lastResult: '复用',
      lastError: null,
    });
    if (!opts.scheduled) appendLog(`claude 复用：${current.version}${cleanedLegacy ? '（已清理旧 npm 安装）' : ''}`);
    return { tool: 'claude', ok: true, action: '复用', version: current.version, detail: '已是最新官方版本' };
  }

  if (current.installed || hadLegacyNpm) {
    const dirs = [];
    if (current.installed && !usingLegacyNpm) dirs.push(claudeVersionsDir());
    if (hadLegacyNpm) dirs.push(legacyDir);
    for (const d of dirs) {
      const inUse = isProcessUsingPath(d);
      if (inUse.length) {
        const detail = `进程 ${inUse.map((x) => x.pid).join(', ')} 正在使用`;
        recordTool(state, 'claude', {
          installed: current.installed || hadLegacyNpm,
          version: current.version || null,
          source: current.source,
          lastResult: '延后（工具正在使用）',
          lastError: detail,
        });
        appendLog(`claude 延后更新：${detail}`);
        return { tool: 'claude', ok: true, action: '延后（工具正在使用）', version: current.version || null, detail };
      }
    }
  }

  const staging = path.join(stagingDir(), `claude-${latest}-${Date.now()}-${process.pid}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const stagedBin = path.join(staging, 'claude');
  try {
    const platformKey = claudePlatformKey();
    const manifestRes = await httpRequest(`${CLAUDE_RELEASE_BASE}/${latest}/manifest.json`, {
      timeout: 30000,
      maxBytes: 2 * 1024 * 1024,
      headers: { Accept: 'application/json', 'User-Agent': 'agents-cli/1.0' },
    });
    if (manifestRes.status !== 200) throw new Error(`官方清单返回 HTTP ${manifestRes.status}`);
    let manifest;
    try {
      manifest = JSON.parse(manifestRes.body.toString('utf8'));
    } catch {
      throw new Error('官方清单格式无效');
    }
    const platformMeta = manifest.platforms && manifest.platforms[platformKey];
    if (!platformMeta) throw new Error(`官方清单缺少平台 ${platformKey}`);
    const binaryName = platformMeta.binary || (process.platform === 'win32' ? 'claude.exe' : 'claude');
    const downloadUrl = `${CLAUDE_RELEASE_BASE}/${latest}/${platformKey}/${binaryName}`;
    process.stderr.write(`下载 Claude Code ${latest}（${platformKey}）...\n`);
    const dl = await downloadFile(downloadUrl, stagedBin, {
      expectedSize: typeof platformMeta.size === 'number' ? platformMeta.size : null,
      maxBytes: typeof platformMeta.size === 'number' ? platformMeta.size + 1024 * 1024 : undefined,
      timeout: 10 * 60 * 1000,
    });
    if (platformMeta.checksum && dl.sha256.toLowerCase() !== String(platformMeta.checksum).toLowerCase()) {
      throw new Error('官方二进制 SHA256 校验不匹配');
    }
    const stageCheck = runVersionCheck(stagedBin, tool.versionArgs, { timeout: 30000 });
    if (!stageCheck.ok) throw new Error(`临时安装验证失败：${stageCheck.error || '未知错误'}`);
    if (stageCheck.version && semverCompare(stageCheck.version, latest) !== 0) {
      throw new Error(`临时安装版本不匹配：期望 ${latest}，实际 ${stageCheck.version}`);
    }
    const swap = swapClaudeBinary(stagedBin, latest);
    // Clean up old official version file (single managed version) if it was the previous entry target.
    if (swap.oldEntry && swap.oldEntry.type === 'symlink' && swap.oldEntry.target) {
      const oldPath = path.resolve(path.dirname(claudeVendorEntry()), swap.oldEntry.target);
      const versionsDir = path.resolve(claudeVersionsDir());
      if (
        oldPath !== path.resolve(swap.target) &&
        (oldPath === versionsDir || oldPath.startsWith(versionsDir + path.sep)) &&
        fs.existsSync(oldPath)
      ) {
        try {
          fs.rmSync(oldPath, { force: true });
          appendLog(`claude 已清理旧版本文件：${path.basename(oldPath)}`);
        } catch {
          /* ignore */
        }
      }
    }
    let cleanedLegacy = false;
    if (hadLegacyNpm) {
      if (!isProcessUsingPath(legacyDir).length) {
        try {
          fs.rmSync(legacyDir, { recursive: true, force: true });
          cleanedLegacy = true;
          appendLog('claude 已清理旧 npm 受管安装（保留配置和数据）');
        } catch (err) {
          appendLog(`claude 旧 npm 安装清理失败：${sanitizeDetail(err.message)}`);
        }
      } else {
        appendLog('claude 旧 npm 安装正在使用，暂未清理');
      }
    }
    const action = usingLegacyNpm ? '重装' : !current.installed ? '新装' : current.version === latest ? '重装' : '升级';
    const detailParts = [];
    if (usingLegacyNpm) detailParts.push('从 npm 迁移为官方原生下载');
    if (cleanedLegacy) detailParts.push('已清理旧 npm 安装');
    const detail = detailParts.join('；') || `${current.version || '未安装'} → ${latest}`;
    recordTool(state, 'claude', {
      installed: true,
      version: latest,
      source: '官方原生下载（downloads.claude.ai/claude-code-releases）',
      pkg: null,
      lastResult: action,
      lastError: null,
      installedAt: current.installed ? state.tools.claude?.installedAt : nowIso(),
    });
    appendLog(`claude ${action}：${detail}`);
    return { tool: 'claude', ok: true, action, version: latest, detail };
  } catch (err) {
    try {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    const detail = sanitizeDetail(err.message);
    const action = current.installed || hadLegacyNpm ? '失败（保留原程序）' : '失败';
    recordTool(state, 'claude', {
      installed: current.installed || hadLegacyNpm,
      version: current.version || null,
      source: current.source,
      lastResult: action,
      lastError: detail,
    });
    appendLog(`claude ${action}：${detail}`);
    return { tool: 'claude', ok: false, action, version: current.version || null, detail };
  } finally {
    try {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function recordTool(state, name, fields) {
  state.tools = state.tools || {};
  const prev = state.tools[name] || {};
  state.tools[name] = { ...prev, ...fields, lastUpdateAt: fields.lastUpdateAt || nowIso() };
}

function swapStaging(tool, stagingPath, version, oldVersion) {
  const dest = appDir(tool.name);
  const backup = path.join(backupsDir(), `${tool.name}-${oldVersion || 'old'}-${Date.now()}`);
  let movedOld = false;
  if (fs.existsSync(dest)) {
    fs.mkdirSync(backupsDir(), { recursive: true, mode: 0o700 });
    try {
      fs.renameSync(dest, backup);
      movedOld = true;
    } catch (err) {
      throw new Error(`无法移开旧程序（可能正在使用）：${err.message}`);
    }
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(stagingPath, dest);
    const check = runVersionCheck(appBinPath(tool), tool.versionArgs);
    if (!check.ok) throw new Error(`新版本运行校验失败：${check.error || '未知错误'}`);
    if (check.version && version && semverCompare(check.version, version) !== 0) {
      throw new Error(`新版本号不匹配：期望 ${version}，实际 ${check.version}`);
    }
    if (movedOld) {
      try {
        fs.rmSync(backup, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    return check.version || version;
  } catch (err) {
    try {
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (movedOld && fs.existsSync(backup)) {
      try {
        fs.renameSync(backup, dest);
      } catch {
        /* ignore */
      }
    }
    throw err;
  }
}

export async function installOrUpdateTool(toolName, state, opts = {}) {
  const tool = toolByName(toolName);
  if (!tool) throw new Error(`未知工具：${toolName}`);
  if (tool.kind === 'native') return ensureAgy(state, opts);
  if (tool.kind === 'official') return ensureClaude(state, opts);

  const current = getInstalledStatus(tool, {
    fallbackVersion: state.tools && state.tools[tool.name] && state.tools[tool.name].version,
  });
  let currentHealthy = current.installed && current.healthy;
  if (currentHealthy) {
    const check = runVersionCheck(appBinPath(tool), tool.versionArgs, { timeout: 20000 });
    currentHealthy = check.ok;
  }

  let meta;
  try {
    meta = await fetchLatestPackage(tool);
  } catch (err) {
    const detail = sanitizeDetail(err.message);
    const action = current.installed && currentHealthy ? '失败（网络，保留原程序）' : '待处理（网络不可用）';
    recordTool(state, tool.name, {
      installed: current.installed,
      version: current.version || null,
      source: current.source,
      lastResult: action,
      lastError: detail,
    });
    appendLog(`${tool.name} ${action}：${detail}`);
    return { tool: tool.name, ok: false, action, version: current.version || null, detail };
  }

  if (meta.prerelease) {
    const action = current.installed && currentHealthy ? '复用（跳过预发布）' : '待处理（latest 为预发布）';
    recordTool(state, tool.name, {
      installed: current.installed,
      version: current.version || null,
      source: current.source,
      lastResult: action,
    });
    return { tool: tool.name, ok: Boolean(current.installed && currentHealthy), action, version: current.version || null, detail: `latest=${meta.latest} 为预发布` };
  }

  const compat = checkCompatibility(meta);
  if (compat) {
    const action = current.installed && currentHealthy ? '复用（平台不兼容，保留原程序）' : '待处理（平台不兼容）';
    recordTool(state, tool.name, {
      installed: current.installed,
      version: current.version || null,
      source: current.source,
      lastResult: action,
    });
    appendLog(`${tool.name} ${action}：${compat}`);
    return { tool: tool.name, ok: Boolean(current.installed && currentHealthy), action, version: current.version || null, detail: compat };
  }

  if (current.installed && currentHealthy && current.version && semverCompare(current.version, meta.latest) === 0) {
    recordTool(state, tool.name, {
      installed: true,
      version: current.version,
      source: current.source,
      pkg: tool.pkg,
      lastResult: '复用',
      lastError: null,
    });
    if (!opts.scheduled) appendLog(`${tool.name} 复用：${current.version}`);
    return { tool: tool.name, ok: true, action: '复用', version: current.version, detail: `已是最新 ${meta.latest}` };
  }

  if (current.installed) {
    const inUse = isProcessUsingPath(appDir(tool.name));
    if (inUse.length) {
      const detail = `进程 ${inUse.map((x) => x.pid).join(', ')} 正在使用`;
      recordTool(state, tool.name, {
        installed: true,
        version: current.version || null,
        source: current.source,
        lastResult: '延后（工具正在使用）',
        lastError: detail,
      });
      appendLog(`${tool.name} 延后更新：${detail}`);
      return { tool: tool.name, ok: true, action: '延后（工具正在使用）', version: current.version || null, detail };
    }
  }

  const stagingPath = path.join(stagingDir(), `${tool.name}-${meta.latest}-${Date.now()}-${process.pid}`);
  fs.mkdirSync(stagingPath, { recursive: true, mode: 0o700 });
  try {
    runNpmInstall(tool, meta.latest, stagingPath);
    const parts = tool.pkg.split('/');
    const stagePkgPath = path.join(stagingPath, 'node_modules', ...parts, 'package.json');
    let installedStageVersion = null;
    try {
      installedStageVersion = JSON.parse(fs.readFileSync(stagePkgPath, 'utf8')).version || null;
    } catch {
      throw new Error('临时安装缺少包元数据');
    }
    if (installedStageVersion !== meta.latest) {
      throw new Error(`临时安装版本不匹配：期望 ${meta.latest}，实际 ${installedStageVersion}`);
    }
    const stageBin = path.join(stagingPath, 'node_modules', '.bin', tool.binName);
    const stageCheck = runVersionCheck(stageBin, tool.versionArgs, { timeout: 25000 });
    if (!stageCheck.ok) throw new Error(`临时安装验证失败：${stageCheck.error || '未知错误'}`);
    if (stageCheck.version && semverCompare(stageCheck.version, meta.latest) !== 0) {
      throw new Error(`临时安装版本校验不匹配：期望 ${meta.latest}，实际 ${stageCheck.version}`);
    }
    const finalVersion = swapStaging(tool, stagingPath, meta.latest, current.version);
    const action = !current.installed ? '新装' : current.version === meta.latest ? '重装' : '升级';
    recordTool(state, tool.name, {
      installed: true,
      version: finalVersion || meta.latest,
      source: current.source,
      pkg: tool.pkg,
      lastResult: action,
      lastError: null,
      installedAt: current.installed ? state.tools[tool.name]?.installedAt : nowIso(),
    });
    appendLog(`${tool.name} ${action}：${current.version || '无'} -> ${finalVersion || meta.latest}`);
    return {
      tool: tool.name,
      ok: true,
      action,
      version: finalVersion || meta.latest,
      detail: action === '复用' ? '' : `${current.version || '未安装'} → ${finalVersion || meta.latest}`,
    };
  } catch (err) {
    try {
      if (fs.existsSync(stagingPath)) fs.rmSync(stagingPath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    const detail = sanitizeDetail(err.message);
    const action = current.installed ? '失败（保留原程序）' : '失败';
    recordTool(state, tool.name, {
      installed: current.installed,
      version: current.version || null,
      source: current.source,
      lastResult: action,
      lastError: detail,
    });
    appendLog(`${tool.name} ${action}：${detail}`);
    return { tool: tool.name, ok: false, action, version: current.version || null, detail };
  }
}

function shellLauncherTemplate(toolName) {
  const target = toolName
    ? `"$dir/../lib/launcher.mjs" ${toolName} "$@"`
    : `"$dir/../lib/cli.mjs" "$@"`;
  return `#!/bin/sh
# managed by agents CLI
self=$0
case "$self" in */*) ;; *) self=$(command -v -- "$self" 2>/dev/null) || exit 127 ;; esac
dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
is_node_ge_26() {
  _v=$("$1" -v 2>/dev/null) || return 1
  _v=\${_v#v}
  _major=\${_v%%.*}
  case "$_major" in ''|*[!0-9]*) return 1 ;; esac
  [ "$_major" -ge 26 ]
}
NODE=$(command -v node 2>/dev/null)
if [ -n "$NODE" ] && ! is_node_ge_26 "$NODE"; then
  NODE=""
fi
if [ -z "$NODE" ]; then
  for c in "$HOME/.local/share/pi-node/current/bin/node" "$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] || continue
    if is_node_ge_26 "$c"; then NODE="$c"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  echo "agents: Node.js >= 26 is required" >&2
  exit 127
fi
exec "$NODE" ${target}
`;
}

function writeFileAtomic(file, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, file);
}

function ensureFileContent(file, content, mode) {
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) {
      try {
        fs.chmodSync(file, mode);
      } catch {
        /* ignore */
      }
      return false;
    }
  } catch {
    /* rewrite */
  }
  if (fs.existsSync(file)) {
    try {
      const backup = path.join(backupsDir(), `${path.basename(file)}.bak-${Date.now()}`);
      fs.copyFileSync(file, backup);
      fs.chmodSync(backup, 0o600);
    } catch {
      /* ignore */
    }
  }
  writeFileAtomic(file, content, mode);
  return true;
}

export function ensureLaunchers() {
  ensureRootDirs();
  const agentsWrapper = path.join(binDir(), 'agents');
  ensureFileContent(agentsWrapper, shellLauncherTemplate(null), 0o755);
  const runUpdate = path.join(libDir(), 'run-update.sh');
  const runUpdateContent = `#!/bin/sh
# managed by agents CLI
PATH="$HOME/.agents/cli/bin:$HOME/.local/share/pi-node/current/bin:/usr/local/bin:/usr/bin:/bin"
export PATH
is_node_ge_26() {
  _v=$("$1" -v 2>/dev/null) || return 1
  _v=\${_v#v}
  _major=\${_v%%.*}
  case "$_major" in ''|*[!0-9]*) return 1 ;; esac
  [ "$_major" -ge 26 ]
}
NODE=$(command -v node 2>/dev/null)
if [ -n "$NODE" ] && ! is_node_ge_26 "$NODE"; then
  NODE=""
fi
if [ -z "$NODE" ]; then
  for c in "$HOME/.local/share/pi-node/current/bin/node" "$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] || continue
    if is_node_ge_26 "$c"; then NODE="$c"; break; fi
  done
fi
if [ -z "$NODE" ]; then
  exit 127
fi
exec "$NODE" "$HOME/.agents/cli/lib/cli.mjs" update --scheduled
`;
  ensureFileContent(runUpdate, runUpdateContent, 0o755);

  for (const tool of TOOLS) {
    const entry = managedBin(tool.name);
    const status = getInstalledStatus(tool);
    if (tool.kind === 'native') {
      if (!status.installed) {
        try {
          if (fs.lstatSync(entry).isSymbolicLink()) fs.rmSync(entry, { force: true });
        } catch {
          /* ignore */
        }
        continue;
      }
      const target = findVendorAgy();
      if (!target) continue;
      let existing = null;
      try {
        existing = fs.lstatSync(entry);
      } catch {
        /* absent */
      }
      if (existing && existing.isSymbolicLink()) {
        let currentTarget = null;
        try {
          currentTarget = fs.readlinkSync(entry);
        } catch {
          /* ignore */
        }
        if (currentTarget && path.resolve(path.dirname(entry), currentTarget) === path.resolve(target)) continue;
      }
      if (existing) {
        const backup = path.join(backupsDir(), `entry-${tool.name}-${Date.now()}`);
        try {
          fs.renameSync(entry, backup);
        } catch {
          /* ignore */
        }
      }
      const tmpLink = `${entry}.tmp-${process.pid}`;
      try {
        fs.rmSync(tmpLink, { force: true });
        fs.symlinkSync(target, tmpLink);
        fs.renameSync(tmpLink, entry);
      } catch (err) {
        appendLog(`创建 ${tool.name} 受管入口失败：${sanitizeDetail(err.message)}`);
      }
      continue;
    }
    if (!status.installed || !status.healthy) {
      try {
        if (fs.existsSync(entry) && fs.readFileSync(entry, 'utf8').includes('managed by agents CLI')) {
          fs.rmSync(entry, { force: true });
        }
      } catch {
        /* ignore */
      }
      continue;
    }
    ensureFileContent(entry, shellLauncherTemplate(tool.name), 0o755);
  }
}

const PATH_MARKER_START = '# >>> agents CLI PATH >>>';
const PATH_MARKER_END = '# <<< agents CLI PATH <<<';
const PATH_BLOCK_BASH = `${PATH_MARKER_START}
_agents_cli_bin="$HOME/.agents/cli/bin"
_agents_cli_old_ifs=$IFS
IFS=:
_agents_cli_path=""
for _agents_cli_p in $PATH; do
  [ -z "$_agents_cli_p" ] && continue
  [ "$_agents_cli_p" = "$_agents_cli_bin" ] && continue
  _agents_cli_path="\${_agents_cli_path:+$_agents_cli_path:}$_agents_cli_p"
done
IFS=$_agents_cli_old_ifs
PATH="$_agents_cli_bin\${_agents_cli_path:+:$_agents_cli_path}"
export PATH
unset _agents_cli_bin _agents_cli_old_ifs _agents_cli_path _agents_cli_p
${PATH_MARKER_END}
`;
const PATH_BLOCK_FISH = `# >>> agents CLI PATH >>>\nif not contains -- "$HOME/.agents/cli/bin" $PATH\n    set -gx PATH "$HOME/.agents/cli/bin" $PATH\nend\n# <<< agents CLI PATH <<<\n`;

export function ensurePathInProfiles() {
  const home = homeDir();
  const candidates = [
    [path.join(home, '.profile'), PATH_BLOCK_BASH],
    [path.join(home, '.bashrc'), PATH_BLOCK_BASH],
    [path.join(home, '.zshrc'), PATH_BLOCK_BASH],
    [path.join(home, '.config', 'fish', 'config.fish'), PATH_BLOCK_FISH],
  ];
  fs.mkdirSync(backupsDir(), { recursive: true, mode: 0o700 });
  let changed = false;
  for (const [file, block] of candidates) {
    if (!fs.existsSync(file)) continue;
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (content.includes(PATH_MARKER_START)) continue;
    try {
      const backup = path.join(backupsDir(), `${path.basename(file)}.bak-${Date.now()}`);
      fs.copyFileSync(file, backup);
      fs.chmodSync(backup, 0o600);
    } catch {
      /* ignore */
    }
    const sep = content.endsWith('\n') ? '\n' : '\n\n';
    fs.writeFileSync(file, `${content}${sep}${block}`);
    changed = true;
  }
  const current = process.env.PATH || '';
  const managed = path.join(home, '.agents', 'cli', 'bin');
  if (!current.split(path.delimiter).includes(managed)) {
    process.env.PATH = `${managed}${path.delimiter}${current}`;
  }
  return changed;
}

function systemdUserDir() {
  return path.join(homeDir(), '.config', 'systemd', 'user');
}

export function ensureUpdateTask(state) {
  if (process.platform !== 'linux') {
    state.updateTask = {
      type: 'unsupported',
      detail: `当前平台 ${process.platform} 的定时任务未在此部署中启用`,
      updatedAt: nowIso(),
    };
    saveState(state);
    return { ok: false, action: '不支持', type: 'unsupported' };
  }
  const runScript = path.join(libDir(), 'run-update.sh');
  const unitDir = systemdUserDir();
  const serviceFile = path.join(unitDir, 'agents-cli-update.service');
  const timerFile = path.join(unitDir, 'agents-cli-update.timer');
  const serviceContent = `[Unit]
Description=Agents CLI managed auto-update
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${runScript}
Nice=10
`;
  const timerContent = `[Unit]
Description=Check and update managed CLIs on login and every 24 hours

[Timer]
OnStartupSec=2min
OnUnitActiveSec=24h
AccuracySec=1min
RandomizedDelaySec=5min
Unit=agents-cli-update.service

[Install]
WantedBy=timers.target
`;
  let changed = false;
  try {
    fs.mkdirSync(unitDir, { recursive: true });
    changed = ensureFileContent(serviceFile, serviceContent, 0o644) || changed;
    changed = ensureFileContent(timerFile, timerContent, 0o644) || changed;
  } catch (err) {
    appendLog(`写入 systemd 用户单元失败：${sanitizeDetail(err.message)}`);
  }
  const systemctl = findExecutable('systemctl');
  if (!systemctl) {
    const res = ensureCronFallback(runScript);
    state.updateTask = {
      type: 'cron',
      action: res.action,
      detail: res.detail,
      updatedAt: nowIso(),
    };
    saveState(state);
    return res;
  }
  const run = (args) =>
    spawnSync(systemctl, args, {
      env: cleanSecretEnv(process.env),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    });
  let ok = true;
  let detail = '';
  try {
    const reload = run(['--user', 'daemon-reload']);
    if (reload.error || reload.status !== 0) {
      ok = false;
      detail = shortOutput(reload.stderr || reload.stdout) || 'daemon-reload 失败';
    }
    if (ok) {
      const enabled = run(['--user', 'is-enabled', 'agents-cli-update.timer']);
      const active = run(['--user', 'is-active', 'agents-cli-update.timer']);
      if (enabled.status !== 0 || enabled.stdout.trim() !== 'enabled') {
        const r = run(['--user', 'enable', '--now', 'agents-cli-update.timer']);
        if (r.error || r.status !== 0) {
          ok = false;
          detail = shortOutput(r.stderr || r.stdout) || 'enable 失败';
        }
      } else if (active.status !== 0 || active.stdout.trim() !== 'active') {
        const r = run(['--user', 'start', 'agents-cli-update.timer']);
        if (r.error || r.status !== 0) {
          ok = false;
          detail = shortOutput(r.stderr || r.stdout) || 'start 失败';
        }
      } else if (changed) {
        run(['--user', 'restart', 'agents-cli-update.timer']);
      }
    }
  } catch (err) {
    ok = false;
    detail = sanitizeDetail(err.message);
  }
  if (!ok) {
    const fallback = ensureCronFallback(runScript);
    state.updateTask = {
      type: fallback.type,
      unit: fallback.type === 'systemd' ? 'agents-cli-update.timer' : null,
      action: fallback.action,
      detail: `${detail}；${fallback.detail}`,
      updatedAt: nowIso(),
    };
    saveState(state);
    appendLog(`更新任务：${fallback.detail}（${detail}）`);
    return { ...fallback, ok: true, detail: `${fallback.detail}（systemd 不可用：${detail}）` };
  }
  const action = changed ? '已注册/更新' : '复用';
  state.updateTask = {
    type: 'systemd',
    unit: 'agents-cli-update.timer',
    service: 'agents-cli-update.service',
    action,
    detail: '登录后检查，每 24 小时更新一次',
    updatedAt: nowIso(),
  };
  saveState(state);
  appendLog(`systemd 用户定时器 ${action}：agents-cli-update.timer`);
  return { ok: true, type: 'systemd', unit: 'agents-cli-update.timer', action, detail: '登录后检查，每 24 小时更新一次' };
}

function ensureCronFallback(runScript) {
  const cron = findExecutable('crontab');
  if (!cron) {
    return { type: 'none', action: '未注册', detail: 'systemd 用户定时器与 crontab 均不可用' };
  }
  const get = spawnSync(cron, ['-l'], { encoding: 'utf8', timeout: 10000 });
  const current = get.status === 0 ? get.stdout : '';
  const marker = '# agents-cli-update';
  if (current.includes(marker)) {
    return { type: 'cron', action: '复用', detail: 'crontab 定时更新已存在' };
  }
  const lines = [
    `@reboot ${runScript} ${marker}`,
    `0 4 * * * ${runScript} ${marker}`,
  ];
  const next = `${current.replace(/\s*$/, '')}${current.trim() ? '\n' : ''}${lines.join('\n')}\n`;
  const r = spawnSync(cron, ['-'], { input: next, encoding: 'utf8', timeout: 10000 });
  if (r.error || r.status !== 0) {
    return { type: 'none', action: '失败', detail: shortOutput(r.stderr || 'crontab 写入失败') };
  }
  return { type: 'cron', action: '已注册', detail: '已注册 crontab（@reboot 与每日 04:00）' };
}

export async function deployAll(opts = {}) {
  const state = opts.state || loadState();
  ensureRootDirs();
  ensureLaunchers();
  const results = [];
  for (const tool of TOOLS) {
    const res = await installOrUpdateTool(tool.name, state, opts);
    results.push(res);
    saveState(state);
  }
  ensureLaunchers();
  ensurePathInProfiles();
  const task = ensureUpdateTask(state);
  saveState(state);
  return { results, task, state };
}

export async function updateTools(toolNames, opts = {}) {
  const state = loadState();
  ensureRootDirs();
  const names = toolNames && toolNames.length ? toolNames : TOOLS.map((t) => t.name);
  const results = [];
  for (const name of names) {
    const res = await installOrUpdateTool(name, state, opts);
    results.push(res);
    saveState(state);
  }
  ensureLaunchers();
  saveState(state);
  return { results, state };
}

export function removeTool(toolName) {
  const tool = toolByName(toolName);
  if (!tool) throw new Error(`未知工具：${toolName}`);
  const state = loadState();
  ensureRootDirs();
  const entry = managedBin(tool.name);
  if (tool.kind === 'official') {
    let removedWrapper = false;
    try {
      if (fs.existsSync(entry) && fs.readFileSync(entry, 'utf8').includes('managed by agents CLI')) {
        fs.rmSync(entry, { force: true });
        removedWrapper = true;
      }
    } catch {
      /* ignore */
    }
    let removedVendorEntry = false;
    let removedVersions = 0;
    const vendorEntry = claudeVendorEntry();
    const versionsDir = path.resolve(claudeVersionsDir());
    try {
      const st = fs.lstatSync(vendorEntry);
      if (st.isSymbolicLink()) {
        const target = path.resolve(path.dirname(vendorEntry), fs.readlinkSync(vendorEntry));
        fs.rmSync(vendorEntry, { force: true });
        removedVendorEntry = true;
        if (target === versionsDir || target.startsWith(versionsDir + path.sep)) {
          if (fs.existsSync(target)) {
            fs.rmSync(target, { recursive: true, force: true });
            removedVersions++;
          }
        }
      }
    } catch {
      /* absent */
    }
    try {
      if (fs.existsSync(versionsDir)) {
        for (const name of fs.readdirSync(versionsDir)) {
          const p = path.join(versionsDir, name);
          fs.rmSync(p, { recursive: true, force: true });
          removedVersions++;
        }
        try {
          fs.rmdirSync(versionsDir);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    let removedLegacyNpm = false;
    const legacyDir = appDir('claude');
    if (fs.existsSync(legacyDir)) {
      fs.rmSync(legacyDir, { recursive: true, force: true });
      removedLegacyNpm = true;
    }
    recordTool(state, 'claude', {
      installed: false,
      bound: false,
      version: null,
      pkg: null,
      lastResult: '已移除（保留配置与数据）',
      lastError: null,
    });
    saveState(state);
    appendLog('claude 已移除受管入口与官方原生程序（保留配置与数据）');
    const parts = [];
    if (removedWrapper) parts.push('受管入口');
    if (removedVendorEntry) parts.push('官方入口');
    if (removedVersions) parts.push(`官方版本文件 ${removedVersions} 个`);
    if (removedLegacyNpm) parts.push('旧 npm 程序');
    return {
      tool: 'claude',
      action: '已移除',
      detail: `${parts.length ? `删除${parts.join('、')}` : '原本未安装'}；配置与用户数据保持不变`,
    };
  }
  if (tool.kind === 'native') {
    let removed = false;
    try {
      const st = fs.lstatSync(entry);
      if (st.isSymbolicLink()) {
        fs.rmSync(entry, { force: true });
        removed = true;
      } else if (st.isFile() && fs.readFileSync(entry, 'utf8').includes('managed by agents CLI')) {
        fs.rmSync(entry, { force: true });
        removed = true;
      }
    } catch {
      /* absent */
    }
    recordTool(state, tool.name, {
      installed: Boolean(findVendorAgy()),
      bound: false,
      lastResult: '已解绑（保留厂商程序与配置数据）',
      lastError: null,
    });
    saveState(state);
    appendLog(`agy 已解绑受管入口${removed ? '' : '（入口原本不存在）'}，保留厂商程序与数据`);
    return {
      tool: 'agy',
      action: removed ? '已解绑' : '复用（未绑定）',
      detail: '仅移除受管入口/绑定，保留官方 agy 程序、配置和数据',
      vendorKept: Boolean(findVendorAgy()),
    };
  }
  let removedProgram = false;
  const dir = appDir(tool.name);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    removedProgram = true;
  }
  let removedEntry = false;
  try {
    if (fs.existsSync(entry) && fs.readFileSync(entry, 'utf8').includes('managed by agents CLI')) {
      fs.rmSync(entry, { force: true });
      removedEntry = true;
    }
  } catch {
    /* ignore */
  }
  recordTool(state, tool.name, {
    installed: false,
    bound: false,
    version: null,
    lastResult: '已移除（保留配置与数据）',
    lastError: null,
  });
  saveState(state);
  appendLog(`${tool.name} 已移除受管程序（保留配置与数据）`);
  return {
    tool: tool.name,
    action: '已移除',
    detail: `删除受管程序${removedProgram ? '' : '（原本未安装）'}${removedEntry ? '与受管入口' : ''}；配置与用户数据保持不变`,
  };
}

export function modelStatusForTool(toolName, state) {
  if (toolName === 'agy') {
    return '未接入 DeepSeek（保留官方认证；如未登录请运行 agy login）';
  }
  const v = state.tools && state.tools[toolName] && state.tools[toolName].verification;
  if (v && v.status === 'passed') {
    return `已通过（模型 ${v.model || DEFAULT_MODEL}，推理 ${v.effort || DEFAULT_EFFORT}${v.detail ? `；${v.detail}` : ''}）`;
  }
  if (v && v.status === 'failed') {
    return `未通过：${v.detail || '未知错误'}（受管配置：${DEFAULT_MODEL} / ${DEFAULT_EFFORT}）`;
  }
  let hasKey = false;
  try {
    hasKey = Boolean(readKey());
  } catch {
    hasKey = false;
  }
  return `未验证（受管配置：${DEFAULT_MODEL} / ${DEFAULT_EFFORT}；原因：${hasKey ? '尚未执行模型测试' : 'DeepSeek Key 未配置'}）`;
}

export async function validateDeepSeekKey(key) {
  const payload = {
    model: DEFAULT_MODEL,
    messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
    max_tokens: 128,
    stream: false,
    thinking: { type: 'enabled' },
    reasoning_effort: DEFAULT_EFFORT,
  };
  const body = JSON.stringify(payload);
  let res;
  try {
    res = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: 'api.deepseek.com',
          port: 443,
          path: '/chat/completions',
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Accept: 'application/json',
            'User-Agent': 'agents-cli/1.0',
          },
          timeout: 25000,
        },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.write(body);
      req.end();
    });
  } catch (err) {
    const reason =
      err.code === 'ENOTFOUND'
        ? 'DNS 解析失败'
        : err.code === 'ECONNREFUSED'
          ? '连接被拒绝'
          : err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT' || err.message === 'timeout'
            ? '请求超时'
            : err.message || '网络错误';
    return { ok: false, kind: 'network', message: `网络错误：${reason}` };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    /* ignore */
  }
  if (res.status === 200 && parsed) {
    const msg = parsed.choices && parsed.choices[0] && parsed.choices[0].message;
    return {
      ok: true,
      status: 200,
      model: parsed.model || DEFAULT_MODEL,
      effort: DEFAULT_EFFORT,
      reasoning: Boolean(msg && msg.reasoning_content),
      content: (msg && typeof msg.content === 'string' ? msg.content : '').slice(0, 80),
      responseModel: parsed.model || null,
    };
  }
  const errMsg =
    (parsed && parsed.error && (parsed.error.message || parsed.error.type)) ||
    (res.body || '').slice(0, 200) ||
    `HTTP ${res.status}`;
  const safeMsg = String(errMsg).split(key).join('<redacted>');
  if (res.status === 401 || res.status === 403) {
    return { ok: false, kind: 'auth', status: res.status, message: `Key 无效或未授权：${safeMsg}` };
  }
  if (res.status === 400 || res.status === 404 || res.status === 422) {
    return { ok: false, kind: 'model', status: res.status, message: `模型不可用或请求被拒绝：${safeMsg}` };
  }
  return { ok: false, kind: 'http', status: res.status, message: `接口返回错误（HTTP ${res.status}）：${safeMsg}` };
}

export async function verifyAllTools(state, opts = {}) {
  const results = [];
  for (const tool of TOOLS) {
    if (tool.kind === 'native') continue;
    const r = await verifyOneTool(tool, opts);
    results.push(r);
    state.tools = state.tools || {};
    const prev = state.tools[tool.name] || {};
    state.tools[tool.name] = {
      ...prev,
      verification: {
        status: r.ok ? 'passed' : 'failed',
        model: r.model || DEFAULT_MODEL,
        effort: r.effort || DEFAULT_EFFORT,
        detail: r.detail || '',
        at: nowIso(),
      },
    };
    saveState(state);
  }
  return results;
}

function emptyTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agents-model-test-'));
}

async function runLauncherTest(toolName, args, { timeout = 120000, extraEnv = {} } = {}) {
  const launcher = managedBin(toolName);
  const cwd = emptyTempWorkspace();
  const env = cleanSecretEnv(process.env);
  env.AGENTS_VERIFY_NO_TOOLS = '1';
  Object.assign(env, extraEnv);
  try {
    return await new Promise((resolve) => {
      const child = spawnSync(launcher, args, {
        cwd,
        env,
        encoding: 'utf8',
        timeout,
        maxBuffer: 12 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (child.error) {
        resolve({ ok: false, stdout: child.stdout || '', stderr: child.stderr || '', error: child.error.message });
        return;
      }
      resolve({
        ok: child.status === 0,
        stdout: child.stdout || '',
        stderr: child.stderr || '',
        error: child.status === 0 ? null : `退出码 ${child.status}`,
      });
    });
  } finally {
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function parseJsonLines(text) {
  const items = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      items.push(JSON.parse(s));
    } catch {
      /* ignore non-JSON line */
    }
  }
  return items;
}

function parsePiOutput(stdout) {
  const events = parseJsonLines(stdout);
  for (const ev of events) {
    if (ev.type === 'message_end' && ev.message && ev.message.role === 'assistant') {
      const msg = ev.message;
      if (msg.stopReason === 'error' || msg.errorMessage) {
        return { ok: false, detail: String(msg.errorMessage || 'Pi 返回错误').slice(0, 300) };
      }
      const content = Array.isArray(msg.content) ? msg.content : [];
      const text = content
        .map((c) => (c && c.type === 'text' ? c.text : ''))
        .join('')
        .trim();
      const thinking = content.some((c) => c && c.type === 'thinking');
      if (text || thinking) {
        return {
          ok: true,
          model: msg.model || DEFAULT_MODEL,
          provider: msg.provider || 'deepseek',
          text: text || 'OK',
          effort: msg.thinkingLevel || DEFAULT_EFFORT,
        };
      }
    }
  }
  const err = events.find((e) => e.type === 'error');
  return { ok: false, detail: err ? err.message || err.error || 'Pi 返回错误' : '未收到助手响应' };
}

function parseOpenCodeOutput(stdout) {
  const events = parseJsonLines(stdout);
  let text = '';
  for (const ev of events) {
    if (ev.type === 'error') {
      const msg = ev.error && (ev.error.message || ev.error.type) ? ev.error.message || ev.error.type : 'OpenCode 返回错误';
      return { ok: false, detail: msg };
    }
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
      text += ev.part.text;
    }
  }
  if (!text.trim()) return { ok: false, detail: '未收到助手文本响应' };
  return { ok: true, model: DEFAULT_MODEL, provider: 'deepseek', text: text.trim(), effort: DEFAULT_EFFORT };
}

function parseCodexOutput(stdout) {
  const events = parseJsonLines(stdout);
  let text = '';
  let failure = null;
  let sawTurnCompleted = false;
  for (const ev of events) {
    const type = ev.type || '';
    if (type === 'error') {
      failure = ev.message || 'Codex 返回错误';
    }
    if (type === 'turn.failed') {
      failure = (ev.error && ev.error.message) || failure || 'Codex 回合失败';
    }
    if (type === 'turn.completed') sawTurnCompleted = true;
    if (type === 'item.completed' && ev.item) {
      const item = ev.item;
      if (typeof item.text === 'string' && item.type !== 'reasoning') text += item.text;
      if (item.content && Array.isArray(item.content)) {
        for (const c of item.content) if (c && typeof c.text === 'string') text += c.text;
      }
    }
  }
  if (failure) return { ok: false, detail: failure };
  if (!sawTurnCompleted && !text.trim()) return { ok: false, detail: 'Codex 未返回完成响应' };
  return { ok: true, model: DEFAULT_MODEL, provider: 'deepseek', text: (text || 'OK').trim().slice(0, 200), effort: DEFAULT_EFFORT };
}

function parseClaudeOutput(stdout) {
  try {
    const obj = JSON.parse(String(stdout || '').trim());
    if (obj.is_error === true || obj.subtype === 'error' || obj.error) {
      const msg = obj.error || obj.message || obj.result || 'Claude Code 返回错误';
      return { ok: false, detail: String(msg).slice(0, 300) };
    }
    const text = typeof obj.result === 'string' ? obj.result : '';
    const usageKeys = obj.modelUsage && typeof obj.modelUsage === 'object' ? Object.keys(obj.modelUsage) : [];
    const model = usageKeys.length ? usageKeys[0].replace(/\[.*\]$/, '') : DEFAULT_MODEL;
    if (!text && !usageKeys.length) return { ok: false, detail: 'Claude Code 未返回结果' };
    return { ok: true, model, provider: 'deepseek', text: text || 'OK', effort: DEFAULT_EFFORT };
  } catch {
    return { ok: false, detail: 'Claude Code 输出不是有效的 JSON' };
  }
}

async function verifyOneTool(tool, opts = {}) {
  const tempAgentDir = tool.name === 'pi' ? fs.mkdtempSync(path.join(os.tmpdir(), 'agents-pi-verify-')) : null;
  try {
    const tempArgs = {
      pi: [
        '--agent-dir',
        tempAgentDir,
        '--print',
        '--no-tools',
        '--no-session',
        '--no-extensions',
        '--no-mcp',
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        '--mode',
        'json',
        'Reply with the single word OK.',
      ],
      opencode: ['run', '--format', 'json', 'Reply with the single word OK.'],
      codex: [
        'exec',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--web-search',
        'disabled',
        '--json',
        'Reply with the single word OK.',
      ],
      claude: [
        '-p',
        '--bare',
        '--strict-mcp-config',
        '--no-chrome',
        '--output-format',
        'json',
        '--no-session-persistence',
        'Reply with the single word OK.',
        '--tools',
        '',
      ],
    };
    const args = opts.args || tempArgs[tool.name];
    if (!args) return { tool: tool.name, ok: false, detail: '未实现验证命令' };
    const r = await runLauncherTest(tool.name, args);
    const combined = sanitizeDetail(`${r.stderr || ''}\n${r.stdout || ''}`);
    if (!r.ok) {
      const parsedErr = tool.name === 'pi' ? parsePiOutput(r.stdout) : tool.name === 'opencode' ? parseOpenCodeOutput(r.stdout) : tool.name === 'codex' ? parseCodexOutput(r.stdout) : parseClaudeOutput(r.stdout);
      return {
        tool: tool.name,
        ok: false,
        detail: parsedErr.ok ? r.error || combined.slice(0, 300) : parsedErr.detail || r.error || combined.slice(0, 300),
        model: DEFAULT_MODEL,
        effort: DEFAULT_EFFORT,
      };
    }
    const parsed =
      tool.name === 'pi'
        ? parsePiOutput(r.stdout)
        : tool.name === 'opencode'
          ? parseOpenCodeOutput(r.stdout)
          : tool.name === 'codex'
            ? parseCodexOutput(r.stdout)
            : parseClaudeOutput(r.stdout);
    if (!parsed.ok) {
      return { tool: tool.name, ok: false, detail: parsed.detail || combined.slice(0, 300) || '未收到有效响应', model: DEFAULT_MODEL, effort: DEFAULT_EFFORT };
    }
    return {
      tool: tool.name,
      ok: true,
      model: parsed.model || DEFAULT_MODEL,
      effort: parsed.effort || DEFAULT_EFFORT,
      detail: `响应：${sanitizeDetail(parsed.text || 'OK').slice(0, 100)}`,
    };
  } finally {
    if (tempAgentDir) {
      try {
        fs.rmSync(tempAgentDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
