import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  appDir,
  managedBin,
  vendorAgyCandidates,
  binDir,
  claudeVendorEntry,
} from './paths.mjs';
import { cleanSecretEnv } from './creds.mjs';

export const TOOLS = [
  {
    name: 'pi',
    title: 'Pi',
    kind: 'npm',
    pkg: '@earendil-works/pi-coding-agent',
    binName: 'pi',
    versionArgs: ['--version'],
  },
  {
    name: 'opencode',
    title: 'OpenCode',
    kind: 'npm',
    pkg: '@opencode/cli',
    binName: 'opencode',
    versionArgs: ['--version'],
  },
  {
    name: 'codex',
    title: 'Codex',
    kind: 'npm',
    pkg: '@openai/codex',
    binName: 'codex',
    versionArgs: ['--version'],
  },
  {
    name: 'claude',
    title: 'Claude Code',
    kind: 'official',
    pkg: null,
    binName: 'claude',
    versionArgs: ['--version'],
  },
  {
    name: 'agy',
    title: 'agy',
    kind: 'native',
    pkg: null,
    binName: 'agy',
    versionArgs: ['--version'],
  },
];

export function toolByName(name) {
  return TOOLS.find((t) => t.name === name) || null;
}

export function legacyClaudeNpmBin() {
  const bin = path.join(appDir('claude'), 'node_modules', '.bin', 'claude');
  try {
    if (!fs.existsSync(bin)) return null;
    fs.accessSync(bin, fs.constants.X_OK);
    return bin;
  } catch {
    return null;
  }
}

export function appBinPath(tool) {
  if (tool.kind === 'native') return findVendorAgy();
  if (tool.kind === 'official') return findVendorClaude() || legacyClaudeNpmBin();
  return path.join(appDir(tool.name), 'node_modules', '.bin', tool.binName);
}

export function findVendorClaude() {
  const entry = claudeVendorEntry();
  try {
    if (!fs.existsSync(entry)) return null;
    fs.accessSync(entry, fs.constants.X_OK);
    const st = fs.statSync(entry);
    if (!st.isFile()) return null;
    return entry;
  } catch {
    return null;
  }
}

function legacyClaudeNpmVersion() {
  try {
    const p = path.join(appDir('claude'), 'node_modules', '@anthropic-ai', 'claude-code', 'package.json');
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

export function packageJsonPath(tool) {
  if (tool.kind !== 'npm') return null;
  const parts = tool.pkg.split('/');
  return path.join(appDir(tool.name), 'node_modules', ...parts, 'package.json');
}

export function getPackageVersion(tool) {
  if (tool.kind !== 'npm') return null;
  try {
    const p = packageJsonPath(tool);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

export function findVendorAgy() {
  const managed = path.resolve(managedBin('agy'));
  for (const candidate of vendorAgyCandidates()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      if (path.resolve(candidate) === managed) continue;
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    if (path.resolve(dir) === path.resolve(binDir())) continue;
    const candidate = path.join(dir, 'agy');
    try {
      if (!fs.existsSync(candidate)) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

export function parseVersion(text) {
  const m = String(text || '').match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

export function runVersionCheck(binPath, args = ['--version'], opts = {}) {
  if (!binPath || !fs.existsSync(binPath)) {
    return { ok: false, version: null, output: '', error: '程序入口不存在' };
  }
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-verify-'));
  try {
    const env = cleanSecretEnv(process.env);
    env.HOME = tempHome;
    env.USERPROFILE = tempHome;
    env.XDG_CONFIG_HOME = path.join(tempHome, '.config');
    env.XDG_DATA_HOME = path.join(tempHome, '.local', 'share');
    env.XDG_CACHE_HOME = path.join(tempHome, '.cache');
    env.XDG_STATE_HOME = path.join(tempHome, '.local', 'state');
    env.APPDATA = path.join(tempHome, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(tempHome, 'AppData', 'Local');
    env.NO_COLOR = '1';
    env.TERM = 'dumb';
    const r = spawnSync(binPath, args, {
      cwd: tempHome,
      env,
      encoding: 'utf8',
      timeout: opts.timeout ?? 25000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
    if (r.error) {
      return { ok: false, version: parseVersion(output), output, error: r.error.message };
    }
    if (r.status !== 0) {
      return { ok: false, version: parseVersion(output), output, error: `退出码 ${r.status}` };
    }
    return { ok: true, version: parseVersion(output), output, error: null };
  } finally {
    try {
      fs.rmSync(tempHome, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export function getInstalledStatus(tool, opts = {}) {
  if (tool.kind === 'official') {
    const vendor = findVendorClaude();
    if (!vendor) {
      const legacy = legacyClaudeNpmBin();
      if (legacy) {
        const legacyVersion = legacyClaudeNpmVersion();
        const check = runVersionCheck(legacy, tool.versionArgs, { timeout: opts.timeout ?? 15000 });
        return {
          tool: tool.name,
          installed: true,
          healthy: check.ok,
          bound: isManagedBound(tool),
          version: legacyVersion || check.version || null,
          program: legacy,
          legacyNpm: true,
          source: 'npm @anthropic-ai/claude-code（旧安装，待迁移官方原生）',
          managedEntry: managedBin(tool.name),
        };
      }
      return {
        tool: tool.name,
        installed: false,
        healthy: false,
        bound: isManagedBound(tool),
        version: null,
        program: claudeVendorEntry(),
        source: '官方原生下载（downloads.claude.ai/claude-code-releases）',
        managedEntry: managedBin(tool.name),
      };
    }
    const check = runVersionCheck(vendor, tool.versionArgs, { timeout: opts.timeout ?? 15000 });
    const version = check.version || opts.fallbackVersion || null;
    return {
      tool: tool.name,
      installed: true,
      healthy: check.ok,
      bound: isManagedBound(tool),
      version,
      program: vendor,
      source: '官方原生下载（downloads.claude.ai/claude-code-releases）',
      managedEntry: managedBin(tool.name),
    };
  }
  if (tool.kind === 'native') {
    const vendor = findVendorAgy();
    if (!vendor) {
      return {
        tool: tool.name,
        installed: false,
        healthy: false,
        bound: isManagedBound(tool),
        version: null,
        program: null,
        source: '官方原生安装（厂商自更新）',
        managedEntry: managedBin(tool.name),
      };
    }
    const check = runVersionCheck(vendor, tool.versionArgs, { timeout: opts.timeout ?? 7000 });
    const version = check.version || opts.fallbackVersion || null;
    return {
      tool: tool.name,
      installed: true,
      healthy: check.ok,
      bound: isManagedBound(tool),
      version,
      program: vendor,
      source: '官方原生安装（厂商自更新）',
      managedEntry: managedBin(tool.name),
    };
  }
  const binPath = appBinPath(tool);
  const version = getPackageVersion(tool);
  let healthy = false;
  if (version && binPath && fs.existsSync(binPath)) {
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
      healthy = true;
    } catch {
      healthy = false;
    }
  }
  return {
    tool: tool.name,
    installed: Boolean(version && binPath && fs.existsSync(binPath)),
    healthy,
    bound: isManagedBound(tool),
    version: version || null,
    program: binPath,
    source: `npm ${tool.pkg}`,
    managedEntry: managedBin(tool.name),
  };
}

export function isManagedBound(tool) {
  const p = managedBin(tool.name);
  try {
    const st = fs.lstatSync(p);
    if (tool.kind === 'native') {
      if (!st.isSymbolicLink()) return false;
      const target = fs.realpathSync(p);
      const vendor = findVendorAgy();
      return Boolean(vendor && path.resolve(target) === path.resolve(fs.realpathSync(vendor)));
    }
    return st.isFile();
  } catch {
    return false;
  }
}

export function commandEntries(name) {
  const dirs = [];
  const managed = path.resolve(binDir());
  dirs.push(binDir());
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    if (path.resolve(dir) === managed) continue;
    dirs.push(dir);
  }
  const seenDirs = new Set();
  const entries = [];
  for (const dir of dirs) {
    const resolvedDir = path.resolve(dir);
    if (seenDirs.has(resolvedDir)) continue;
    seenDirs.add(resolvedDir);
    const candidate = path.join(dir, name);
    try {
      if (!fs.existsSync(candidate)) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.lstatSync(candidate);
      let realPath = candidate;
      try {
        realPath = fs.realpathSync(candidate);
      } catch {
        /* broken link */
      }
      entries.push({
        path: candidate,
        realPath,
        isSymlink: st.isSymbolicLink(),
        managed: resolvedDir === managed,
      });
    } catch {
      /* not executable / missing */
    }
  }
  return entries;
}

export function findConflictEntries(tool) {
  const entries = commandEntries(tool.binName || tool.name);
  const managedPath = path.resolve(managedBin(tool.name));
  const managedEntry = entries.find((e) => path.resolve(e.path) === managedPath);
  const managedReal = managedEntry ? managedEntry.realPath : null;
  const targetReal = tool.kind === 'native'
    ? (() => {
        const v = findVendorAgy();
        if (!v) return null;
        try {
          return fs.realpathSync(v);
        } catch {
          return path.resolve(v);
        }
      })()
    : (() => {
        const b = appBinPath(tool);
        if (!b || !fs.existsSync(b)) return null;
        try {
          return fs.realpathSync(b);
        } catch {
          return path.resolve(b);
        }
      })();
  const out = [];
  const seen = new Set();
  for (const entry of entries) {
    if (path.resolve(entry.path) === managedPath) continue;
    if (entry.realPath && seen.has(entry.realPath)) continue;
    if (entry.realPath && targetReal && entry.realPath === targetReal) continue;
    // A symlink from another directory to our managed launcher/entry is the same program.
    if (managedReal && entry.realPath === managedReal) continue;
    seen.add(entry.realPath || entry.path);
    out.push(entry);
  }
  return out;
}

export function isProcessUsingPath(dir) {
  const target = path.resolve(dir);
  const hits = [];
  if (process.platform === 'linux') {
    let pids = [];
    try {
      pids = fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x));
    } catch {
      return hits;
    }
    const inside = (p) => {
      if (!p) return false;
      const resolved = path.resolve(p);
      return resolved === target || resolved.startsWith(target + path.sep);
    };
    for (const pid of pids) {
      if (Number(pid) === process.pid) continue;
      let exe = null;
      let cwd = null;
      let args = [];
      try {
        exe = fs.readlinkSync(`/proc/${pid}/exe`);
      } catch {
        /* ignore */
      }
      try {
        cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        /* ignore */
      }
      try {
        args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      } catch {
        /* ignore */
      }
      let hit = inside(exe) || inside(cwd);
      if (!hit) {
        for (const arg of args) {
          if (!arg || arg.startsWith('-')) continue;
          const candidate = path.isAbsolute(arg) ? arg : cwd ? path.join(cwd, arg) : null;
          if (candidate && inside(candidate)) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        hits.push({ pid: Number(pid), exe: exe || args[0] || '未知' });
      }
    }
  }
  return hits;
}

export function semverCompare(a, b) {
  const pa = String(a || '').replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

export function satisfiesNodeRange(range, version = process.versions.node) {
  if (!range || typeof range !== 'string') return true;
  const parts = range.trim().split(/\s+/).filter(Boolean);
  for (const part of parts) {
    if (part === '*' || part === 'x') continue;
    if (part.startsWith('||')) continue;
    const m = part.match(/^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    if (!m) continue;
    const op = m[1] || '=';
    const target = `${m[2]}.${m[3] || '0'}.${m[4] || '0'}`;
    const cmp = semverCompare(version, target);
    if (op === '>=' && cmp < 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
    if (op === '^') {
      const major = parseInt(m[2], 10);
      if (cmp < 0) return false;
      if (major > 0 && parseInt(version.split('.')[0], 10) !== major) return false;
    }
    if (op === '~') {
      if (cmp < 0) return false;
      const majorMinor = `${m[2]}.${m[3] || '0'}`;
      if (!version.startsWith(majorMinor + '.')) return false;
    }
  }
  return true;
}
