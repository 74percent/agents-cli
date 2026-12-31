import fs from 'node:fs';
import path from 'node:path';
import spawn from 'cross-spawn';
import type { AppContext, AppLayout, ToolAdapter, ToolActionResult } from '../core/contracts.js';
import { probeLauncher } from '../acceptance.js';
import { inspectCommandPath } from '../adapters/index.js';
import {
  checkManagedDirectories,
  cleanSecretEnv,
  fileSha256,
  UnverifiedInstallation,
  underHome,
  matchesSymlink,
  installationMetadata as metadata,
  readInstallationFile as read,
  isValidVersion,
  pathEntries,
  pathKey,
  semverCompare,
  sanitizeDetail,
} from '../core/system.js';
import { nativeRemoval } from './common.js';
import { globalPackage, resolveNpmCommand, upgradeGlobalPackage } from './npm.js';
import {
  packageManagerCandidate,
  packageManagerLabel,
  packageManagerOwner,
  uninstallOwnedPackage,
} from './packages.js';

const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

interface Copy {
  label: string;
  dir: string;
  entries: string[];
  remove: () => void | string[];
  retained?: () => string[];
}

export function npmGlobalPrefixes(layout: AppLayout): string[] {
  const win = layout.platform === 'win32';
  const roots = new Map<string, string>();
  function add(root: string) {
    if (!path.isAbsolute(root) || root.toLowerCase().split(path.sep).includes('node_modules')) return;
    const prefix = path.resolve(root);
    const key = pathKey(prefix, layout.platform);
    const managed = pathKey(layout.managedRoot, layout.platform);
    if (roots.has(key) || key === managed || key.startsWith(managed + path.sep)) return;
    try {
      const base = win ? prefix : path.join(prefix, 'lib');
      if (!stat(path.join(base, 'node_modules'))?.isDirectory()) return;
      if (
        (win ? [prefix] : [prefix, path.join(prefix, 'lib')]).some(
          dir => stat(path.join(dir, 'package.json')) || stat(path.join(dir, 'package-lock.json')),
        )
      )
        return;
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
  const meta = metadata(marker);
  const current = path.join(dir, 'current-version');
  const version = read(current);
  if (
    meta.kind !== 'pi-managed-install' ||
    meta.schemaVersion !== 1 ||
    meta.layout !== 'releases-v1' ||
    !isValidVersion(version)
  )
    throw new UnverifiedInstallation('unrecognized Pi installation');
  const versions = fs.readdirSync(releases);
  if (!versions.includes(version)) throw new UnverifiedInstallation('missing Pi release');
  for (const v of versions) {
    if (!isValidVersion(v)) throw new UnverifiedInstallation('unknown Pi release');
    const release = path.join(releases, v);
    const project = metadata(path.join(release, 'package.json'));
    const dependencies = project.dependencies || {};
    const [pkg] = Object.keys(dependencies);
    if (!pkg || pkg !== adapter.pkg || dependencies[pkg] !== v || Object.keys(dependencies).length !== 1)
      throw new UnverifiedInstallation(`unrecognized Pi release ${v}`);
    const folder = path.join(release, 'node_modules', pkg);
    checkManagedDirectories(folder, base);
    const manifest = metadata(path.join(folder, 'package.json'));
    if (typeof manifest.bin?.pi !== 'string') throw new UnverifiedInstallation('unrecognized Pi executable');
    const target = path.resolve(folder, manifest.bin.pi);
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
      throw new UnverifiedInstallation(`unrecognized Pi release ${v}`);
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
      throw new UnverifiedInstallation(`unrecognized launcher ${file}`);
  }
  if (!win) {
    const launcher = entries[0];
    for (const sub of ['.local/bin', 'bin', '.bin', 'local/bin']) {
      const link = path.join(layout.home, sub, 'pi');
      if (!matchesSymlink(layout, link, launcher)) continue;
      checkManagedDirectories(path.dirname(link), layout.home);
      entries.unshift(link);
    }
  }
  const staging = path.join(dir, 'staging');
  function extraFiles() {
    const extra = fs
      .readdirSync(dir)
      .filter(name => !['current-version', 'managed-install.json', 'releases', 'staging'].includes(name));
    const left = extra.length ? [`${dir} (${extra.length} unrecognized entries)`] : [];
    const staged = stat(staging);
    if (staged && (!staged.isDirectory() || fs.readdirSync(staging).length))
      left.push(`${staging} (not empty or unrecognized)`);
    return left;
  }
  return {
    dir,
    entries,
    retained: extraFiles,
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
      const leftovers = extraFiles();
      for (const folder of [staging, dir]) {
        if (stat(folder)?.isDirectory() && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
      }
      return leftovers;
    },
  };
}

function standaloneOpenCode(layout: AppLayout, preview: boolean): Copy | undefined {
  const dir = path.join(layout.home, '.opencode', 'bin');
  const file = path.join(dir, layout.platform === 'win32' ? 'opencode.exe' : 'opencode');
  const alias = path.join(dir, layout.platform === 'win32' ? 'opencode2.cmd' : 'opencode2');
  if (!stat(file)) {
    if (stat(alias)) throw new UnverifiedInstallation(`alias without a verified program at ${alias}`);
    return;
  }
  checkManagedDirectories(dir, layout.home);
  if (!stat(file)?.isFile()) throw new UnverifiedInstallation('unrecognized OpenCode entry');
  const target = path.join(layout.appDir('opencode'), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
  const win = layout.platform === 'win32';

  const script = win ? '@echo off\n"%~dp0opencode.exe" %*' : '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"';
  const checkAlias = () => read(alias).replaceAll('\r\n', '\n') === script;
  const aliasPlan = stat(alias) ? nativeRemoval(layout, alias, checkAlias) : undefined;
  const digest = preview ? null : fileSha256(target);
  const plan = preview
    ? undefined
    : nativeRemoval(layout, file, () => {
        if (!digest || !stat(file)?.isFile() || fileSha256(file) !== digest)
          throw new UnverifiedInstallation('standalone executable differs from the verified package');
        return true;
      });
  return {
    dir: file,
    entries: [file, alias],
    label: 'standalone OpenCode at ' + file,
    remove() {
      if (!plan) throw new Error('Cannot remove an unverified OpenCode installation');
      plan.unchanged();
      aliasPlan?.remove();
      plan.remove();
      for (const folder of [dir, path.dirname(dir)]) {
        try {
          if (stat(folder)?.isDirectory() && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
        } catch {
          /* keep non-empty or changed directories */
        }
      }
    },
  };
}

function claudeNativeCopy(layout: AppLayout): Copy | undefined {
  const entry = layout.claudeVendorEntry();
  const stats = stat(entry);
  if (!stats) return;
  let versions = layout.claudeVersionsDir();
  if (stat(versions)?.isDirectory()) {
    try {
      versions = fs.realpathSync(versions);
    } catch {
      /* keep reported path */
    }
  }
  const versionFiles: string[] = [];
  if (stat(versions)?.isDirectory()) {
    for (const name of fs.readdirSync(versions)) {
      const file = path.join(versions, name);
      if (!isValidVersion(name) || !stat(file)?.isFile())
        throw new UnverifiedInstallation(`unrecognized Claude version entry ${name}`);
      versionFiles.push(file);
    }
  }
  let target: string | null = null;
  if (stats.isSymbolicLink()) {
    const real = fs.realpathSync(entry);
    const rel = path.relative(versions, real);
    if (path.isAbsolute(rel) || rel.split(path.sep).includes('..'))
      throw new UnverifiedInstallation('unrecognized Claude native installation');
    if (!isValidVersion(path.basename(real)) || !stat(real)?.isFile())
      throw new UnverifiedInstallation('unrecognized Claude version');
    target = real;
  } else if (stats.isFile()) {
    if (!versionFiles.length) throw new UnverifiedInstallation('unrecognized Claude native installation');
    target = entry;
  } else {
    throw new UnverifiedInstallation('unrecognized Claude native installation');
  }
  if (stats.isSymbolicLink() && target && !versionFiles.includes(target))
    throw new UnverifiedInstallation('unrecognized Claude version');
  const entries = [entry, ...versionFiles];
  return {
    dir: entry,
    entries,
    label: `Claude native installation at ${entry}`,
    remove() {
      const fresh = claudeNativeCopy(layout);
      if (!fresh || fresh.entries.join('\n') !== entries.join('\n')) throw new Error('installation changed');
      for (const file of [entry, ...versionFiles]) if (stat(file)) fs.unlinkSync(file);
      if (stat(versions)?.isDirectory() && !fs.readdirSync(versions).length) fs.rmdirSync(versions);
    },
  };
}

export function migrateCopies(ctx: AppContext, adapter: ToolAdapter, result: ToolActionResult, dryRun: boolean) {
  const { layout, platform } = ctx;
  const notes: string[] = [];
  const seen = new Set<string>();
  const key = (file: string) => pathKey(file, layout.platform);
  let ready = result.runtime?.runtime === 'OK' ? true : undefined;
  function launcherReady() {
    return !!result.version && probeLauncher(layout, adapter, result.version).runtime === 'OK';
  }
  function migrate(find: () => Copy | undefined, label: string) {
    let copy: Copy | undefined;
    try {
      copy = find();
    } catch (err) {
      // Validation never mutates a copy. Unknown layouts are safe to leave alone.
      const code = (err as NodeJS.ErrnoException)?.code;
      if (err instanceof UnverifiedInstallation || code === 'ENOENT' || code === 'ENOTDIR') {
        notes.push(`Retained ${label}: ${sanitizeDetail((err as Error).message)}`);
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
        for (const path of copy.retained?.() ?? []) notes.push(`Would retain ${path}`);
        return;
      }
      const retained = copy.remove();
      notes.push(`Removed ${label}`);
      for (const path of retained ?? []) notes.push(`Retained ${path}`);
    } catch (err) {
      failed(label, err);
    }
  }
  function failed(label: string, err: unknown) {
    notes.push(`Migration failed for ${label}: ${sanitizeDetail(err instanceof Error ? err.message : String(err))}`);
    result.migrationPending = true;
  }
  if (adapter.pkg) {
    const pkg = adapter.pkg;
    const targetVersion = result.version;
    for (const prefix of npmGlobalPrefixes(layout)) {
      const label = `global ${pkg} at ${prefix}`;
      const run = () => {
        let copy: ReturnType<typeof globalPackage>;
        try {
          copy = globalPackage(layout, prefix, pkg, result.tool);
        } catch (err) {
          if (err instanceof UnverifiedInstallation || (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            notes.push(`Retained ${label}: ${sanitizeDetail((err as Error).message)}`);
            return;
          }
          failed(label, err);
          return;
        }
        if (!copy) return;
        for (const file of copy.entries) seen.add(key(file));
        if (!targetVersion || semverCompare(copy.version, targetVersion) >= 0) return;
        try {
          if (!dryRun && !(ready ??= launcherReady())) throw new Error('managed launcher failed its version check');
          if (platform.processes.findUsingPath(copy.dir).length) throw new Error('in use');
          if (dryRun) {
            notes.push(`Would upgrade ${label} (${copy.version} -> ${targetVersion})`);
            return;
          }
          upgradeGlobalPackage(layout, prefix, pkg, targetVersion);
          const updated = globalPackage(layout, prefix, pkg, result.tool);
          if (!updated || updated.version !== targetVersion)
            throw new Error(`npm installed unexpected version ${updated?.version || 'missing'}`);
          notes.push(`Upgraded ${label} (${copy.version} -> ${targetVersion})`);
        } catch (err) {
          failed(label, err);
        }
      };
      run();
    }
  }
  if (adapter.name === 'pi') migrate(() => piCopy(layout, adapter), 'Pi installer');
  if (adapter.name === 'opencode')
    migrate(() => standaloneOpenCode(layout, dryRun && result.outcome !== 'reused'), 'standalone OpenCode');
  if (adapter.name === 'claude') migrate(() => claudeNativeCopy(layout), 'Claude native installer');

  const activeProgram =
    result.program && fs.existsSync(result.program)
      ? key(fs.realpathSync(result.program))
      : result.program
        ? key(result.program)
        : null;
  const ownedHandled = new Set<string>();
  function tryOwnedPackage(file: string) {
    if (seen.has(key(file))) return;
    let owner: ReturnType<typeof packageManagerOwner>;
    try {
      owner = packageManagerOwner(layout, file);
    } catch {
      owner = null;
    }
    if (!owner) return;
    const realKey = key(owner.path);
    const ownerKey = `${owner.manager}:${owner.kind}:${owner.name}`;
    if (seen.has(realKey) || ownedHandled.has(ownerKey)) {
      seen.add(key(file));
      seen.add(realKey);
      return;
    }
    ownedHandled.add(ownerKey);
    const label = packageManagerLabel(owner);
    try {
      if (!dryRun && !(ready ??= launcherReady())) throw new Error('managed launcher failed its version check');
      if (activeProgram && realKey === activeProgram)
        throw new Error(`managed launcher still uses the ${label} installation`);
      if (platform.processes.findUsingPath(owner.path).length) throw new Error('in use');
      if (dryRun) {
        notes.push(`Would uninstall ${label} after verification`);
        return;
      }
      uninstallOwnedPackage(layout, owner);
      notes.push(`Removed ${label} (${owner.path})`);
    } catch (err) {
      failed(label, err);
    } finally {
      seen.add(key(file));
      seen.add(realKey);
    }
  }
  const ownedCandidates = new Set<string>();
  for (const { path: file } of inspectCommandPath(adapter, layout).conflicts) ownedCandidates.add(file);
  const vendor = adapter.findVendorEntry?.(layout);
  if (vendor) ownedCandidates.add(vendor);
  const ownedBin = packageManagerCandidate(layout, adapter.binName);
  if (ownedBin) ownedCandidates.add(ownedBin);
  for (const file of ownedCandidates) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) tryOwnedPackage(file);
  }
  if (vendor) {
    if (!seen.has(key(vendor))) {
      if (!activeProgram || key(vendor) !== activeProgram) notes.push(`Retained external entry: ${vendor}`);
      seen.add(key(vendor));
    }
  }
  for (const { path: file } of inspectCommandPath(adapter, layout).conflicts) {
    const command = key(layout.platform === 'win32' ? file.replace(/\.(cmd|ps1)$/i, '') : file);
    if (seen.has(command) || seen.has(key(file))) continue;
    if (activeProgram && key(file) === activeProgram) {
      seen.add(key(file));
      continue;
    }
    seen.add(command);
    notes.push(`Retained unverified entry: ${file}`);
  }
  return notes;
}
