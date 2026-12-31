import fs from 'node:fs';
import path from 'node:path';
import spawn from 'cross-spawn';
import type { AppContext, AppLayout, ToolAdapter, ToolActionResult } from '../core/contracts.js';
import { inspectCommandPath } from '../adapters/index.js';
import {
  checkManagedDirectories,
  cleanSecretEnv,
  fileSha256,
  isOwnedNativeSymlink,
  isValidVersion,
  pathEntries,
  pathKey,
  parseVersion,
  sanitizeDetail,
} from '../core/system.js';
import { resolveNpmCommand, uninstallNpm } from './npm.js';

const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function read(file: string) {
  const info = stat(file);
  if (!info?.isFile() || info.size > 1024 * 1024) throw new Error(`Cannot verify ${file}`);
  return fs
    .readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
}

// Map the physical spelling of HOME back to the configured home. Child links
// still go through the same directory checks as every other installation.
function underHome(layout: AppLayout, file: string) {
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

function samePath(layout: AppLayout, a: string, b: string) {
  return pathKey(underHome(layout, a), layout.platform) === pathKey(underHome(layout, b), layout.platform);
}

function npmLink(layout: AppLayout, bin: string, file: string) {
  return stat(bin)?.isSymbolicLink() && samePath(layout, path.resolve(path.dirname(bin), fs.readlinkSync(bin)), file);
}

function isProject(prefix: string, win: boolean) {
  return (win ? [prefix] : [prefix, path.join(prefix, 'lib')]).some(
    dir => stat(path.join(dir, 'package.json')) || stat(path.join(dir, 'package-lock.json')),
  );
}

// The active npm prefix and other per-user Node installations on PATH are independent.
export function npmPrefixes(layout: AppLayout): string[] {
  const win = layout.platform === 'win32';
  const roots = new Map<string, string>();
  function add(root: string) {
    if (!path.isAbsolute(root) || root.toLowerCase().split(path.sep).includes('node_modules')) return;
    const prefix = win ? path.resolve(root) : underHome(layout, root);
    const key = pathKey(prefix, layout.platform);
    const managed = pathKey(layout.managedRoot, layout.platform);
    if (roots.has(key) || key === managed || key.startsWith(managed + path.sep)) return;
    try {
      checkManagedDirectories(prefix, layout.home);
      // Global npm installs do not reliably create a lockfile. Exclude project roots.
      const base = win ? prefix : path.join(prefix, 'lib');
      if (!stat(path.join(base, 'node_modules'))?.isDirectory()) return;
      if (isProject(prefix, win)) return;
      roots.set(key, prefix);
    } catch {
      /* shared, linked or inaccessible prefix */
    }
  }
  const npm = resolveNpmCommand(layout.env, layout.platform);
  if (npm) {
    const r = spawn.sync(npm.cmd, [...npm.prefixArgs, 'prefix', '--global', '--offline', '--logs-max=0'], {
      cwd: layout.home,
      env: cleanSecretEnv(layout.env),
      timeout: 10000,
      encoding: 'utf8',
    });
    const prefix = r.stdout?.trim();
    if (r.status === 0 && prefix && !/[\r\n]/.test(prefix)) add(prefix);
  }
  for (const dir of pathEntries(layout.env.PATH, layout.platform)) {
    if (!path.isAbsolute(dir)) continue;
    if (win) add(dir);
    else if (path.basename(dir) === 'bin') add(path.dirname(dir));
  }
  return [...roots.values()];
}

// npm can unlink every command in the bin map, including OpenCode's second entry.
function globalPackage(layout: AppLayout, prefix: string, pkg: string, tool: string, version?: string | null) {
  const win = layout.platform === 'win32';
  const dir = path.join(prefix, win ? '' : 'lib', 'node_modules', pkg);
  const binDir = win ? prefix : path.join(prefix, 'bin');
  if (!stat(dir)) return;
  checkManagedDirectories(dir, layout.home);
  checkManagedDirectories(binDir, layout.home);
  const data = JSON.parse(read(path.join(dir, 'package.json')));
  if (data.name !== pkg || !isValidVersion(data.version) || !data.bin?.[tool]) throw new Error('unrecognized package');
  const entries: string[] = [];
  let sharedTarget: string | undefined;
  let npmTarget: string | undefined;
  for (const [name, target] of Object.entries(data.bin)) {
    if (typeof target !== 'string' || (name !== tool && !(tool === 'opencode' && name === 'opencode2')))
      throw new Error('unexpected bin map');
    const file = path.resolve(dir, target);
    checkManagedDirectories(path.dirname(file), dir);
    if (!stat(file)?.isFile()) throw new Error('missing package executable');
    const bin = path.join(binDir, name);
    if (!win) {
      // A successful native install can take over npm's ~/.local/bin/claude symlink.
      if (tool === 'claude' && samePath(layout, bin, layout.claudeVendorEntry()) && isValidVersion(version)) {
        npmTarget = file;
        const native = path.join(layout.claudeVersionsDir(), version);
        if (npmLink(layout, bin, native)) {
          sharedTarget = native;
          continue;
        }
      }
      if (!npmLink(layout, bin, file)) throw new Error(`unrecognized link ${bin}`);
      entries.push(bin);
      continue;
    }
    const rel = path.relative(prefix, file).replaceAll('\\', '/');
    for (const ext of ['.cmd', '.ps1', '']) {
      const entry = bin + ext;
      if (ext !== '.cmd' && !stat(entry)) continue;
      const shim = read(entry).replaceAll('\\', '/');
      if (!shim.includes((ext === '.cmd' ? '%dp0%/' : '$basedir/') + rel + '"'))
        throw new Error(`unrecognized shim ${entry}`);
      entries.push(entry);
    }
  }
  return { dir, entries, sharedTarget, npmTarget };
}

export function sharedClaudePackage(layout: AppLayout, pkg: string) {
  const entry = layout.claudeVendorEntry();
  if (layout.platform === 'win32' || !stat(entry)?.isSymbolicLink()) return;
  const prefix = path.dirname(path.dirname(entry));
  try {
    const copy = globalPackage(layout, prefix, pkg, 'claude');
    if (copy && npmPrefixes(layout).some(p => samePath(layout, p, prefix))) return copy.dir;
  } catch {
    // Leave unrecognized links to the normal vendor ownership check.
  }
  return undefined;
}

// An interrupted global uninstall may leave a complete npm package behind
// the native symlink. Validate it without relying on the shell's current PATH.
export function sharedClaudeFallback(layout: AppLayout, pkg: string, version: string) {
  if (layout.platform === 'win32') return undefined;
  const prefix = path.dirname(path.dirname(layout.claudeVendorEntry()));
  const copy = globalPackage(layout, prefix, pkg, 'claude', version);
  if (!copy) return undefined;
  if (isProject(prefix, false) || !copy.npmTarget)
    throw new Error('Cannot verify the previous Claude npm installation');
  return { target: copy.npmTarget, restored: !copy.sharedTarget };
}

interface Copy {
  label: string;
  dir: string;
  entries: string[];
  remove: () => void | string;
}

function npmCopy(layout: AppLayout, prefix: string, pkg: string, result: ToolActionResult): Copy | undefined {
  const inspect = () => globalPackage(layout, prefix, pkg, result.tool, result.version);
  const copy = inspect();
  if (!copy) return;
  return {
    ...copy,
    label: `global ${pkg} at ${prefix}`,
    remove() {
      const live = inspect();
      if (!live || live.sharedTarget !== copy.sharedTarget) throw new Error('installation changed');
      const entry = layout.claudeVendorEntry();
      try {
        uninstallNpm(layout, prefix, pkg, true);
      } finally {
        // npm may unlink the bin name even if the verified native link has replaced it.
        if (live.sharedTarget && !stat(entry)) fs.symlinkSync(live.sharedTarget, entry);
      }
      if (live.sharedTarget && !npmLink(layout, entry, live.sharedTarget)) throw new Error('Claude entry changed');
      if (stat(copy.dir) || copy.entries.some(stat)) throw new Error('npm left installation files');
    },
  };
}

// Pi's official releases-v1 tree sits beside settings and sessions. Never remove the agent directory.
function piCopy(layout: AppLayout, adapter: ToolAdapter): Copy | undefined {
  const base = underHome(layout, layout.piAgentDir());
  const dir = path.join(base, 'install');
  const marker = path.join(dir, 'managed-install.json');
  if (!stat(marker)) return;
  const bin = path.join(base, 'bin');
  const releases = path.join(dir, 'releases');
  checkManagedDirectories(bin, layout.home);
  checkManagedDirectories(releases, layout.home);
  const meta = JSON.parse(read(marker));
  const current = path.join(dir, 'current-version');
  const version = read(current);
  if (
    meta.kind !== 'pi-managed-install' ||
    meta.schemaVersion !== 1 ||
    meta.layout !== 'releases-v1' ||
    !isValidVersion(version)
  )
    throw new Error('unrecognized Pi installation');
  const versions = fs.readdirSync(releases);
  if (!versions.includes(version)) throw new Error('missing Pi release');
  for (const v of versions) {
    if (!isValidVersion(v)) throw new Error('unknown Pi release');
    const release = path.join(releases, v);
    const project = JSON.parse(read(path.join(release, 'package.json')));
    const dependencies = project.dependencies || {};
    const [pkg] = Object.keys(dependencies);
    if (
      !pkg ||
      (pkg !== adapter.pkg && pkg !== adapter.legacyPkg) ||
      dependencies[pkg] !== v ||
      Object.keys(dependencies).length !== 1
    )
      throw new Error(`unrecognized Pi release ${v}`);
    const folder = path.join(release, 'node_modules', pkg);
    checkManagedDirectories(folder, base);
    const manifest = JSON.parse(read(path.join(folder, 'package.json')));
    const target = path.resolve(folder, manifest.bin?.pi || '');
    checkManagedDirectories(path.dirname(target), folder);
    if (
      manifest.name !== pkg ||
      manifest.version !== v ||
      !stat(target)?.isFile() ||
      fs
        .readdirSync(release)
        .some(
          name =>
            name !== 'node_modules' &&
            (!['package.json', 'package-lock.json', 'metadata.json'].includes(name) ||
              !stat(path.join(release, name))?.isFile()),
        )
    )
      throw new Error(`unrecognized Pi release ${v}`);
  }
  const win = layout.platform === 'win32';
  const entries = (win ? ['pi', 'pi.cmd', 'pi.ps1', 'pi-launcher.js'] : ['pi']).map(n => path.join(bin, n));
  for (const file of entries) {
    const body = read(file);
    if (
      win && !file.endsWith('.js')
        ? !body.includes('pi-launcher.js')
        : !body.includes('PI_MANAGED_INSTALL_ROOT') || !body.includes('current-version')
    )
      throw new Error(`unrecognized launcher ${file}`);
  }
  if (!win) {
    const launcher = entries[0];
    for (const sub of ['.local/bin', 'bin', '.bin', 'local/bin']) {
      const link = path.join(layout.home, sub, 'pi');
      if (!isOwnedNativeSymlink(link, launcher)) continue;
      checkManagedDirectories(path.dirname(link), layout.home);
      entries.unshift(link);
    }
  }
  return {
    dir,
    entries,
    label: `Pi installation at ${dir}`,
    remove() {
      const fresh = piCopy(layout, adapter);
      if (!fresh || fresh.entries.join('\n') !== entries.join('\n') || read(current) !== version)
        throw new Error('installation changed');
      // Keep the old installation recoverable until every verified item can be moved.
      const work = fs.mkdtempSync(path.join(dir, '.agx-removal-'));
      const moved = new Map<string, string>();
      try {
        for (const file of [releases, current, marker, ...entries]) {
          const target = path.join(work, String(moved.size) + '-' + path.basename(file));
          fs.renameSync(file, target);
          moved.set(file, target);
        }
      } catch (err) {
        for (const [file, target] of [...moved].reverse()) {
          if (stat(file)) throw new Error(`Installation changed. Previous files retained at ${work}`);
          fs.renameSync(target, file);
        }
        fs.rmdirSync(work);
        throw err;
      }
      fs.rmSync(work, { recursive: true, maxRetries: 3 });
      for (const folder of [path.join(dir, 'staging'), dir]) {
        if (stat(folder)?.isDirectory() && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
      }
    },
  };
}

function standaloneOpenCode(layout: AppLayout, preview: boolean): Copy | undefined {
  const dir = path.join(layout.home, '.opencode', 'bin');
  const file = path.join(dir, layout.platform === 'win32' ? 'opencode.exe' : 'opencode');
  if (!stat(file)) return;
  checkManagedDirectories(dir, layout.home);
  if (!stat(file)?.isFile()) throw new Error('unrecognized OpenCode entry');
  const target = path.join(layout.appDir('opencode'), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  const win = layout.platform === 'win32';
  const alias = path.join(dir, win ? 'opencode2.cmd' : 'opencode2');
  const script = win ? '@echo off\n"%~dp0opencode.exe" %*' : '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"';
  const checkAlias = () => {
    if (!stat(alias)) return false;
    if (read(alias).replaceAll('\r\n', '\n') !== script) throw new Error('unrecognized OpenCode alias');
    return true;
  };
  checkAlias();
  const matches = () => {
    const digest = fileSha256(target);
    return digest && stat(file)?.isFile() && fileSha256(file) === digest;
  };
  if (preview && !matches()) throw new Error('standalone executable differs from the verified package');
  return {
    dir: file,
    entries: [file, alias],
    label: 'standalone OpenCode at ' + file,
    remove() {
      checkManagedDirectories(dir, layout.home);
      if (!matches()) return 'standalone executable differs from the verified package';
      if (checkAlias()) fs.unlinkSync(alias);
      fs.unlinkSync(file);
      return undefined;
    },
  };
}

export function migrateCopies(
  ctx: AppContext,
  adapter: ToolAdapter,
  result: ToolActionResult,
  prefixes: string[],
  dryRun: boolean,
) {
  const { layout, platform } = ctx;
  const notes: string[] = [];
  const seen = new Set<string>();
  const key = (file: string) => pathKey(file, layout.platform);
  let ready: boolean | undefined;
  function launcherReady() {
    const local = adapter.inspect(layout, { inspectOnly: true });
    if (!local.healthy || !local.bound || !result.version) return false;
    // The launcher locates the installed program through the user's home.
    const check = spawn.sync(layout.managedBin(adapter.name), adapter.versionArgs, {
      cwd: layout.managedRoot,
      env: { ...cleanSecretEnv(layout.env), HOME: layout.home, USERPROFILE: layout.home },
      encoding: 'utf8',
      timeout: 25000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return check.status === 0 && parseVersion(check.stdout + '\n' + check.stderr) === result.version;
  }
  function migrate(find: () => Copy | undefined, label: string) {
    let copy: Copy | undefined;
    try {
      copy = find();
    } catch (err) {
      // Validation never mutates a copy. Unknown layouts are safe to leave alone.
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || code === 'ENOENT' || code === 'ENOTDIR') {
        const reason = err instanceof SyntaxError ? 'unrecognized metadata' : sanitizeDetail((err as Error).message);
        notes.push(`Retained ${label}: ${reason}`);
        return;
      }
      failed(label, err);
      return;
    }
    if (!copy) return;
    try {
      label = copy.label;
      for (const file of copy.entries) seen.add(key(file));
      if (!dryRun && !(ready ??= launcherReady())) throw new Error('managed launcher failed its version check');
      if (platform.processes.findUsingPath(copy.dir).length) throw new Error('in use');
      if (dryRun) {
        notes.push(`Would remove ${label} after verification`);
        return;
      }
      const reason = copy.remove();
      notes.push(reason ? `Retained ${label}: ${reason}` : `Removed ${label}`);
    } catch (err) {
      failed(label, err);
    }
  }
  function failed(label: string, err: unknown) {
    notes.push(`Migration failed for ${label}: ${sanitizeDetail((err as Error).message)}`);
    result.migrationPending = true;
  }
  for (const prefix of prefixes)
    for (const pkg of [adapter.pkg, adapter.legacyPkg]) {
      if (pkg) migrate(() => npmCopy(layout, prefix, pkg, result), `${pkg} at ${prefix}`);
    }
  if (adapter.name === 'pi') migrate(() => piCopy(layout, adapter), 'Pi installer');
  if (adapter.name === 'opencode')
    migrate(() => standaloneOpenCode(layout, dryRun && result.action === 'Reused'), 'OpenCode installer');
  for (const { path: file } of inspectCommandPath(adapter, layout).conflicts) {
    const command = key(layout.platform === 'win32' ? file.replace(/\.(cmd|ps1)$/i, '') : file);
    if (seen.has(command) || seen.has(key(file))) continue;
    seen.add(command);
    notes.push(`Retained unverified entry: ${file}`);
  }
  return notes;
}
