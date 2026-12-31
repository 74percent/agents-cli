import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import spawn from 'cross-spawn';
import semver from 'semver';
import type { AppLayout, PathEntry } from './contracts.js';

export const MAX_BACKUPS_PER_NAME = 5;
export const MANAGED_LAUNCHER_HEADER = '#!/bin/sh\n# managed by agx\n';
export const MANAGED_CMD_MARKER = 'REM managed by agx';
export const MANAGED_PS1_HEADER = '# managed by agx';

export const SECRET_ENV_NAMES = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_API_KEY_FILE',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
] as const;

export const nowIso = (): string => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

export function shortOutput(text: unknown, limit = 400): string {
  const s = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

export function sanitizeDetail(text: unknown, extraSecrets: Array<string | undefined | null> = []): string {
  let s = shortOutput(text, 500);
  const secrets = [...SECRET_ENV_NAMES.map(k => process.env[k]), ...extraSecrets];
  for (const secret of secrets) {
    if (secret && secret.length > 4) s = s.split(secret).join('<redacted>');
  }
  return s;
}

export function cleanSecretEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of SECRET_ENV_NAMES) delete env[name];
  return env;
}

export function buildInstallEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...cleanSecretEnv(base),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_progress: 'false',
    NO_COLOR: '1',
    CI: '1',
  };
}

/** The marker only lives in the outer work directory, never in an installed prefix. */
export function createStage(layout: AppLayout, name: string, parentDir: string = layout.stagingDir): string {
  if (parentDir === layout.stagingDir) checkLayoutDirectory(layout, parentDir);
  else checkManagedDirectories(parentDir, layout.home);
  fs.mkdirSync(parentDir, { recursive: true, mode: parentDir === layout.stagingDir ? 0o700 : 0o755 });
  const dir = fs.mkdtempSync(path.join(parentDir, `${name}-`));
  fs.writeFileSync(path.join(dir, '.agx-stage'), '', { flag: 'wx', mode: 0o600 });
  return dir;
}

/** Only sweep marked work directories. Any previous entry may be needed for recovery. */
export function sweepStages(parent: string, pattern: RegExp): number {
  if (!fs.existsSync(parent)) return 0;
  let removed = 0;
  for (const item of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!item.isDirectory() || !pattern.test(item.name)) continue;
    const dir = path.join(parent, item.name);
    if (!fs.lstatSync(path.join(dir, '.agx-stage'), { throwIfNoEntry: false })?.isFile()) continue;
    if (fs.lstatSync(path.join(dir, 'previous'), { throwIfNoEntry: false })) continue;
    fs.rmSync(dir, { recursive: true });
    removed++;
  }
  return removed;
}

export function atomicTempTarget(file: string): string | undefined {
  return /^(.+)\.tmp-\d+-\d+$/.exec(file)?.[1];
}

export function pathKey(file: string, platform: string = process.platform): string {
  if (platform !== 'win32') return path.resolve(file);
  return path.win32.resolve(file.trim().replace(/^"(.*)"$/, '$1')).toLowerCase();
}

/** Parse for lookup only. Preserve the original PATH when writing to the user's profile. */
export function pathEntries(value: string | undefined, platform: string = process.platform): string[] {
  if (!value) return [];
  if (platform !== 'win32') return value.split(':').filter(Boolean);
  // A quoted Windows directory can itself contain a semicolon.
  const entries = value.match(/(?:[^;"]+|"[^"]*")+/g) ?? [];
  return entries.map(entry => entry.replace(/"/g, '').trim()).filter(Boolean);
}

export function safeRm(target: string | null | undefined): void {
  if (!target) return;
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

const VENDOR_DIR_ENV = [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'PI_CODING_AGENT_DIR',
  'PI_CODING_AGENT_SESSION_DIR',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_DB',
];

/** A disposable user environment for read-only CLI probes. */
export function isolatedEnv(base: NodeJS.ProcessEnv, prefix = 'agx-probe-', parent?: string) {
  let root = os.tmpdir();
  if (parent) {
    try {
      const st = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (!st || (st.isDirectory() && !st.isSymbolicLink())) {
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        root = parent;
      }
    } catch {
      /* fall back to the system temporary directory */
    }
  }
  const home = fs.mkdtempSync(path.join(root, prefix));
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    DISABLE_AUTOUPDATER: '1',
  };
  for (const key of VENDOR_DIR_ENV) delete env[key];
  return { home, env };
}

export function fileSha256(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function isExecutableFile(candidate: string, platform: string = process.platform): boolean {
  try {
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function findExecutable(
  name: string,
  pathEnv: string = process.env.PATH || '',
  platform: string = process.platform,
): string | null {
  for (const dir of pathEntries(pathEnv, platform)) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

export function statPath(p: string | null | undefined) {
  if (!p) return { exists: false, symlink: null as string | null, type: null as PathEntry['type'], broken: false };
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      let target: string | null = null;
      try {
        target = fs.readlinkSync(p);
      } catch {
        /* ignore */
      }
      let broken = false;
      try {
        fs.statSync(p);
      } catch {
        broken = true;
      }
      return { exists: true, symlink: target, type: 'link' as const, broken };
    }
    return {
      exists: true,
      symlink: null,
      type: st.isDirectory() ? ('directory' as const) : st.isFile() ? ('file' as const) : ('other' as const),
      broken: false,
    };
  } catch {
    return { exists: false, symlink: null as string | null, type: null as PathEntry['type'], broken: false };
  }
}

export function pathEntry(
  category: string,
  label: string,
  p: string | null | undefined,
  opts: { source?: string; note?: string; unknown?: boolean } = {},
): PathEntry {
  const st = statPath(p);
  return {
    category,
    label,
    path: p || null,
    source: opts.source || 'default',
    note: opts.note || '',
    ...st,
    unknown: Boolean(opts.unknown),
  };
}

export function pathStatusText(e: Pick<PathEntry, 'unknown' | 'path' | 'exists' | 'symlink' | 'broken'>): string {
  if (e.unknown || !e.path) return 'unknown';
  if (!e.exists) return 'missing';
  if (e.symlink) return e.broken ? `broken link -> ${e.symlink}` : `link -> ${e.symlink}`;
  return 'present';
}

export const sourceEnvOr = (env: NodeJS.ProcessEnv | undefined, envName: string, fallback = 'default'): string =>
  env?.[envName] ? `environment variable ${envName}` : fallback;

export function findDbFiles(root: string | null | undefined, { maxDepth = 3 } = {}): string[] {
  const out: string[] = [];
  if (!root || !fs.existsSync(root)) return out;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === 'sessions' || ent.name === 'node_modules' || ent.name === 'releases') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (/\.(sqlite|db)$/i.test(ent.name)) out.push(full);
    }
  };
  walk(root, 0);
  return out.sort();
}

export function writeFileAtomic(file: string, content: string | Buffer, mode = 0o644): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    try {
      fs.chmodSync(tmp, mode);
    } catch {
      /* ignore */
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    safeRm(tmp);
    throw err;
  }
}

export function pruneBackupsForPrefix(
  backupsDir: string | null | undefined,
  prefix: string,
  keep = MAX_BACKUPS_PER_NAME,
): void {
  if (!backupsDir || !fs.existsSync(backupsDir)) return;
  try {
    const marker = `${prefix}.bak-`;
    const matches = fs
      .readdirSync(backupsDir)
      .filter(n => n.startsWith(marker))
      .sort()
      .reverse();
    for (const old of matches.slice(keep)) safeRm(path.join(backupsDir, old));
  } catch {
    /* ignore */
  }
}

export function backupFile(file: string, backupsDir: string, { keep = MAX_BACKUPS_PER_NAME } = {}): string | null {
  if (!fs.existsSync(file)) return null;
  try {
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    const base = path.basename(file);
    const dst = path.join(backupsDir, `${base}.bak-${Date.now()}`);
    fs.copyFileSync(file, dst);
    try {
      fs.chmodSync(dst, 0o600);
    } catch {
      /* ignore */
    }
    pruneBackupsForPrefix(backupsDir, base, keep);
    return dst;
  } catch {
    return null;
  }
}

export function ensureFileContent(file: string, content: string, mode: number): boolean {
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
  writeFileAtomic(file, content, mode);
  return true;
}

// --- Ownership ---
const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });

// Map the physical spelling of HOME back to the configured home. Child links
// still go through the same directory checks as every other installation.
export function underHome(layout: AppLayout, file: string) {
  const absolute = path.resolve(file);
  const local = path.relative(layout.home, absolute);
  if (!path.isAbsolute(local) && !local.split(path.sep).includes('..')) return absolute;
  try {
    const home = fs.realpathSync(layout.home);
    const relative = path.relative(home, fs.realpathSync(absolute));
    if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) return absolute;
    // Only the home component may be an alias. Preserve child paths for ownership checks.
    let parent = absolute;
    if (relative) for (const _ of relative.split(path.sep)) parent = path.dirname(parent);
    if (fs.realpathSync(parent) === home) return path.resolve(layout.home, path.relative(parent, absolute));
  } catch {
    // Missing and inaccessible paths cannot establish an alias.
  }
  return absolute;
}

export function samePath(layout: AppLayout, a: string, b: string) {
  return pathKey(underHome(layout, a), layout.platform) === pathKey(underHome(layout, b), layout.platform);
}

export function matchesSymlink(layout: AppLayout, bin: string, file: string) {
  return lstat(bin)?.isSymbolicLink() && samePath(layout, path.resolve(path.dirname(bin), fs.readlinkSync(bin)), file);
}

export class UnverifiedInstallation extends Error {}

export function readInstallationFile(file: string) {
  const info = lstat(file);
  if (!info?.isFile() || info.size > 1024 * 1024) throw new UnverifiedInstallation(`Cannot verify ${file}`);
  return fs
    .readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
}

export function installationMetadata(file: string) {
  const raw = readInstallationFile(file);
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new UnverifiedInstallation(`unrecognized metadata at ${file}`);
}

export function checkManagedDirectories(dir: string, home: string): void {
  const relative = path.relative(home, dir);
  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
    throw new UnverifiedInstallation('Expected a directory under the user home.');
  }
  let current = home;
  for (const part of relative.split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    const item = lstat(current);
    if (!item) return;
    if (!item.isDirectory() || item.isSymbolicLink()) {
      throw new UnverifiedInstallation(`Refusing to modify a linked or non-directory path: ${current}`);
    }
  }
}

/** Check the root itself as well as each child directory before writing. */
export function checkLayoutDirectory(layout: AppLayout, dir: string): void {
  checkManagedDirectories(layout.managedRoot, layout.home);
  checkManagedDirectories(dir, layout.managedRoot);
}

export function inspectManagedPrefix(layout: AppLayout, toolName: string, pkg: string) {
  const dir = layout.appDir(toolName);
  const modules = path.join(dir, 'node_modules');
  const packageDir = path.join(modules, ...pkg.split('/'));
  checkLayoutDirectory(layout, packageDir);
  checkLayoutDirectory(layout, path.join(modules, '.bin'));
  const file = path.join(dir, 'package.json');
  if (!lstat(dir) || !fs.readdirSync(dir).length) return false as const;
  if (!lstat(file)?.isFile()) throw new Error(`Missing managed package manifest in ${dir}`);
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    name?: string;
    private?: boolean;
    description?: string;
    workspaces?: unknown;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  if (
    data.name !== `agx-${toolName}` ||
    data.private !== true ||
    data.description !== 'Managed by agx' ||
    data.workspaces
  ) {
    throw new Error(`Cannot confirm ownership of ${dir}`);
  }
  const deps = (['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const).flatMap(k =>
    Object.keys(data[k] || {}),
  );
  if (deps.some(d => d !== pkg)) throw new Error('Unexpected packages in the managed prefix.');
  const hasLauncher = ['', '.cmd', '.ps1'].some(ext => lstat(path.join(modules, '.bin', toolName + ext)));
  return { dir, file, packageDir, modules, installed: deps.includes(pkg) || Boolean(lstat(packageDir)) || hasLauncher };
}

export function isOwnedWindowsLauncher(entryPath: string): boolean {
  const st = lstat(entryPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return false;
  try {
    const content = fs.readFileSync(entryPath, 'utf8');
    const lower = entryPath.toLowerCase();
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return content.split(/\r?\n/, 2)[1] === MANAGED_CMD_MARKER;
    if (lower.endsWith('.ps1')) return content.split(/\r?\n/, 1)[0] === MANAGED_PS1_HEADER;
    return false;
  } catch {
    return false;
  }
}

export function isOwnedLauncherFile(entryPath: string): boolean {
  const lower = entryPath.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1')) {
    return isOwnedWindowsLauncher(entryPath);
  }
  const st = lstat(entryPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return false;
  try {
    return fs.readFileSync(entryPath, 'utf8').startsWith(MANAGED_LAUNCHER_HEADER);
  } catch {
    return false;
  }
}

export function isOwnedNativeSymlink(entryPath: string, expectedTarget: string | null): boolean {
  const st = lstat(entryPath);
  if (!st || !st.isSymbolicLink() || !expectedTarget) return false;
  try {
    return path.resolve(path.dirname(entryPath), fs.readlinkSync(entryPath)) === path.resolve(expectedTarget);
  } catch {
    return false;
  }
}

export function assertManagedLauncher(
  entryPath: string,
  { isNative = false, expectedTarget = null }: { isNative?: boolean; expectedTarget?: string | null } = {},
): fs.Stats | null {
  const st = lstat(entryPath);
  if (!st) return null;
  const lower = entryPath.toLowerCase();
  const owned =
    lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1')
      ? isOwnedWindowsLauncher(entryPath)
      : isNative
        ? isOwnedNativeSymlink(entryPath, expectedTarget)
        : isOwnedLauncherFile(entryPath);
  if (!owned) throw new Error(`Unrecognized launcher. Left intact: ${entryPath}`);
  return st;
}

export function isMuslLinux(): boolean {
  return fs.existsSync('/lib/ld-musl-x86_64.so.1') || fs.existsSync('/lib/ld-musl-aarch64.so.1');
}

// --- Semver ---
export function parseVersion(text: unknown): string | null {
  const m = String(text || '').match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/);
  return m ? semver.valid(m[1]) : null;
}
export const isValidVersion = (v: unknown): v is string => typeof v === 'string' && Boolean(semver.valid(v));
export const isPrerelease = (v: string): boolean => Boolean(semver.prerelease(v));
export const semverCompare = (a: string, b: string): number => semver.compare(a, b);
export const satisfiesNodeRange = (range?: string | null, v: string = process.versions.node): boolean =>
  !range || semver.satisfies(v, range);

function matchesPackageTarget(list: string[], actual: string): boolean {
  if (list.includes('!' + actual)) return false;
  const allowed = list.filter(target => !target.startsWith('!'));
  return !allowed.length || allowed.includes('any') || allowed.includes(actual);
}

export function checkPackageCompatibility(
  meta: { os?: string[] | null; cpu?: string[] | null; engines?: { node?: string } | null },
  {
    platform = process.platform,
    arch = process.arch,
    nodeVersion = process.versions.node,
  }: { platform?: string; arch?: string; nodeVersion?: string } = {},
): string | null {
  if (Array.isArray(meta.os) && !matchesPackageTarget(meta.os, platform))
    return `Supported platforms: ${meta.os.join(', ')}, current: ${platform}`;
  if (Array.isArray(meta.cpu) && !matchesPackageTarget(meta.cpu, arch))
    return `Supported architectures: ${meta.cpu.join(', ')}, current: ${arch}`;
  if (meta.engines?.node && !satisfiesNodeRange(meta.engines.node, nodeVersion)) {
    return `Node version mismatch. Required: ${meta.engines.node}, current: ${nodeVersion}`;
  }
  return null;
}

// --- JSON / TOML ---
export function stripJsonComments(text: string): string {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === '/' && n === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function readJsonLooseText<T = Record<string, unknown>>(text: unknown): T | null {
  try {
    return JSON.parse(stripJsonComments(String(text || ''))) as T;
  } catch {
    return null;
  }
}

export function readJsonLoose<T = Record<string, unknown>>(file: string): T | null {
  try {
    return readJsonLooseText<T>(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function parseJsonLines<T = Record<string, unknown>>(text: string): T[] {
  const items: T[] = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      items.push(JSON.parse(s) as T);
    } catch {
      /* ignore */
    }
  }
  return items;
}

export const tomlValue = (v: unknown): string =>
  typeof v === 'boolean' ? (v ? 'true' : 'false') : typeof v === 'number' ? String(v) : JSON.stringify(String(v));

// --- Process execution ---
const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

export function execAsync(
  command: string,
  args: string[] = [],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } = {},
): Promise<{ ok: boolean; status: number | null; stdout: string; stderr: string; error: string | null }> {
  const timeout = opts.timeout ?? 30_000;
  const maxBuffer = opts.maxBuffer ?? 12 * 1024 * 1024;
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (r: {
      ok: boolean;
      status: number | null;
      stdout: string;
      stderr: string;
      error: string | null;
    }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    const onTimeout = () => finish({ ok: false, status: null, stdout, stderr, error: 'timeout' });
    const timer =
      timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            // Stop inherited pipes and wait for the installer to exit before cleaning its staging directory.
            child?.stdout?.destroy();
            child?.stderr?.destroy();
            try {
              if (child?.kill('SIGKILL')) return;
            } catch {
              /* ignore */
            }
            onTimeout();
          }, timeout)
        : null;
    try {
      child = spawn(command, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ ok: false, status: null, stdout: '', stderr: '', error: (err as Error).message });
      return;
    }
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      if (stdout.length < maxBuffer) stdout += c;
    });
    child.stderr?.on('data', (c: string) => {
      if (stderr.length < maxBuffer) stderr += c;
    });
    child.on('error', err => {
      if (timedOut) return onTimeout();
      finish({ ok: false, status: null, stdout, stderr, error: err.message });
    });
    child.on('close', (status, signal) => {
      if (timedOut) return onTimeout();
      finish({
        ok: status === 0,
        status,
        stdout,
        stderr,
        error: status === 0 ? null : `exit code ${status ?? signal}`,
      });
    });
  });
}

export function spawnInteractive(
  binPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  { onWarn = () => {} }: { onWarn?: (msg: string) => void } = {},
): Promise<number> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binPath, args, { stdio: 'inherit', env });
    } catch (err) {
      onWarn(`Cannot start ${binPath}: ${(err as Error).message}`);
      resolve(127);
      return;
    }
    let settled = false;
    const sigs: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers: Partial<Record<NodeJS.Signals, () => void>> = {};
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      for (const s of sigs) {
        if (handlers[s])
          try {
            process.removeListener(s, handlers[s]!);
          } catch {
            /* ignore */
          }
      }
      resolve(code);
    };
    for (const s of sigs) {
      const h = () => {
        try {
          child.kill(s);
        } catch {
          /* ignore */
        }
      };
      handlers[s] = h;
      try {
        process.on(s, h);
      } catch {
        /* ignore */
      }
    }
    child.on('error', err => {
      onWarn(`Cannot start ${binPath}: ${err.message}`);
      done(127);
    });
    child.on('exit', (code, signal) =>
      done(typeof code === 'number' ? code : signal ? 128 + (SIGNALS[signal] || 0) : 1),
    );
  });
}

// Signals and conventional signal exit codes must never trigger recovery.
export function unsuccessfulExit(status: number | null) {
  return status !== null && status > 0 && status < 128;
}

export function runVersionCheck(
  binPath: string | null | undefined,
  args: string[] = ['--version'],
  opts: { timeout?: number } = {},
) {
  if (!binPath || !fs.existsSync(binPath)) {
    return { ok: false, version: null as string | null, output: '', error: 'Program entry not found' };
  }
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-verify-'));
  try {
    const env: NodeJS.ProcessEnv = {
      ...cleanSecretEnv(process.env),
      HOME: tempHome,
      USERPROFILE: tempHome,
      XDG_CONFIG_HOME: path.join(tempHome, '.config'),
      XDG_DATA_HOME: path.join(tempHome, '.local', 'share'),
      XDG_CACHE_HOME: path.join(tempHome, '.cache'),
      XDG_STATE_HOME: path.join(tempHome, '.local', 'state'),
      APPDATA: path.join(tempHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(tempHome, 'AppData', 'Local'),
      NO_COLOR: '1',
      TERM: 'dumb',
      DISABLE_AUTOUPDATER: '1',
    };
    const r = spawn.sync(binPath, args, {
      cwd: tempHome,
      env,
      encoding: 'utf8',
      timeout: opts.timeout ?? 25_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
    if (r.error) return { ok: false, version: parseVersion(output), output, error: r.error.message };
    if (r.status !== 0)
      return {
        ok: false,
        version: parseVersion(output),
        output,
        error: `exit code ${r.status}`,
        retryable: unsuccessfulExit(r.status),
      };
    return { ok: true, version: parseVersion(output), output, error: null };
  } finally {
    safeRm(tempHome);
  }
}
