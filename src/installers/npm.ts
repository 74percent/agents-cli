import fs from 'node:fs';
import path from 'node:path';
import spawn from 'cross-spawn';
import type {
  AppContext,
  AppLayout,
  AppState,
  InstallOptions,
  PlatformDriver,
  ToolActionResult,
  ToolAdapter,
} from '../core/contracts.js';
import { fetchJson } from '../core/http.js';
import { appendLog, recordToolState } from '../core/state.js';
import {
  buildInstallEnv,
  createStage,
  checkPackageCompatibility,
  cleanSecretEnv,
  execAsync,
  findExecutable,
  inspectManagedPrefix,
  readInstallationFile as read,
  installationMetadata as metadata,
  UnverifiedInstallation,
  isPrerelease,
  isValidVersion,
  pathKey,
  runVersionCheck,
  safeRm,
  semverCompare,
  shortOutput,
} from '../core/system.js';
import {
  checkInUseDeferred,
  recordInstallFailure,
  recordNetworkFailure,
  retryNotice,
  replaceInstallation,
} from './common.js';

import { inspectNpmTool, npmBinPath } from '../adapters/index.js';
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function sameLink(bin: string, file: string, platform: string): boolean {
  try {
    const st = fs.lstatSync(bin);
    if (!st.isSymbolicLink()) return false;
    const target = path.resolve(path.dirname(bin), fs.readlinkSync(bin));
    return pathKey(target, platform) === pathKey(file, platform);
  } catch {
    return false;
  }
}

/** Verify a user-level npm global package without changing it. */
export function globalPackage(layout: AppLayout, prefix: string, pkg: string, tool: string) {
  const win = layout.platform === 'win32';
  const dir = path.join(prefix, win ? '' : 'lib', 'node_modules', pkg);
  const binDir = win ? prefix : path.join(prefix, 'bin');
  const dirStat = stat(dir);
  if (!dirStat) return;
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink())
    throw new UnverifiedInstallation('unrecognized package directory');
  if (!stat(binDir)?.isDirectory() || stat(binDir)?.isSymbolicLink())
    throw new UnverifiedInstallation('unrecognized npm bin directory');
  const data = metadata(path.join(dir, 'package.json'));
  if (data.name !== pkg || !isValidVersion(data.version) || !data.bin?.[tool])
    throw new UnverifiedInstallation('unrecognized package');
  const entries: string[] = [];
  for (const [name, target] of Object.entries(data.bin)) {
    if (typeof target !== 'string' || (name !== tool && !(tool === 'opencode' && name === 'opencode2')))
      throw new UnverifiedInstallation('unexpected bin map');
    const file = path.resolve(dir, target);
    const rel = path.relative(dir, file);
    if (path.isAbsolute(rel) || rel.split(path.sep).includes('..') || !stat(file)?.isFile())
      throw new UnverifiedInstallation('missing package executable');
    const bin = path.join(binDir, name);
    if (!win) {
      if (!sameLink(bin, file, layout.platform)) throw new UnverifiedInstallation(`unrecognized link ${bin}`);
      entries.push(bin);
      continue;
    }
    const relPath = path.relative(prefix, file).replaceAll('\\', '/');
    for (const ext of ['.cmd', '.ps1', '']) {
      const entry = bin + ext;
      if (ext !== '.cmd' && !stat(entry)) continue;
      const shim = read(entry).replaceAll('\\', '/');
      if (!shim.includes((ext === '.cmd' ? '%dp0%/' : '$basedir/') + relPath + '"'))
        throw new UnverifiedInstallation(`unrecognized shim ${entry}`);
      entries.push(entry);
    }
  }
  return { dir, entries, version: data.version };
}

export function upgradeGlobalPackage(layout: AppLayout, prefix: string, pkg: string, version: string): void {
  const npm = resolveNpmCommand(layout.env, layout.platform);
  if (!npm) throw new Error(`Missing npm command to upgrade ${pkg}`);
  const r = spawn.sync(
    npm.cmd,
    [
      ...npm.prefixArgs,
      'install',
      '--global',
      '--prefix',
      prefix,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      `${pkg}@${version}`,
    ],
    {
      cwd: prefix,
      env: cleanSecretEnv(layout.env),
      timeout: 20 * 60 * 1000,
      stdio: 'ignore',
    },
  );
  if (r.error || r.status !== 0) {
    throw new Error(
      `npm upgrade failed (${(r.error as NodeJS.ErrnoException)?.code ?? r.signal ?? r.status}). Check ${prefix} before retrying.`,
    );
  }
}

interface NpmMeta {
  name?: string;
  'dist-tags'?: { latest?: string };
  versions?: Record<
    string,
    { name?: string; version?: string; os?: string[]; cpu?: string[]; engines?: { node?: string } }
  >;
}

export function resolveNpmCommand(env: NodeJS.ProcessEnv, platform: string) {
  if (platform === 'win32') {
    const npmCmd = findExecutable('npm.cmd', env.PATH, platform);
    if (npmCmd) {
      const cliJs = path.join(path.dirname(npmCmd), 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (fs.existsSync(cliJs)) return { cmd: process.execPath, prefixArgs: [cliJs] };
      return { cmd: npmCmd, prefixArgs: [] };
    }
    const fallback = findExecutable('npm', env.PATH, platform);
    return fallback ? { cmd: fallback, prefixArgs: [] } : null;
  }
  const npm = findExecutable('npm', env.PATH, platform);
  return npm ? { cmd: npm, prefixArgs: [] } : null;
}

export function uninstallNpm(layout: AppLayout, dir: string, pkg: string, global: boolean) {
  const npm = resolveNpmCommand(layout.env, layout.platform);
  if (!npm) throw new Error(`npm uninstall failed (ENOENT). Check ${dir} before retrying.`);
  const r = spawn.sync(
    npm.cmd,
    [
      ...npm.prefixArgs,
      'uninstall',
      '--prefix',
      dir,
      global ? '--global' : '--global=false',
      '--ignore-scripts',
      '--offline',
      '--no-audit',
      '--no-fund',
      ...(global ? [] : ['--save']),
      pkg,
    ],
    { cwd: dir, env: cleanSecretEnv(layout.env), timeout: 120_000, stdio: 'ignore' },
  );
  if (r.error || r.status !== 0) {
    throw new Error(
      `npm uninstall failed (${(r.error as NodeJS.ErrnoException)?.code ?? r.signal ?? r.status}). Check ${dir} before retrying.`,
    );
  }
}

export function uninstallManagedNpmPackage(
  layout: AppLayout,
  platform: PlatformDriver,
  toolName: string,
  pkg: string,
): boolean {
  const prefix = inspectManagedPrefix(layout, toolName, pkg);
  if (!prefix || !prefix.installed) return false;
  if (platform.processes.findUsingPath(prefix.dir).length)
    throw new Error(`${toolName} is in use. Close it and retry.`);
  uninstallNpm(layout, prefix.dir, pkg, false);
  const after = JSON.parse(fs.readFileSync(prefix.file, 'utf8')) as { dependencies?: Record<string, string> };
  const leftBin = ['', '.cmd', '.ps1'].some(ext =>
    Boolean(fs.lstatSync(path.join(prefix.modules, '.bin', toolName + ext), { throwIfNoEntry: false })),
  );
  if (
    fs.lstatSync(prefix.packageDir, { throwIfNoEntry: false }) ||
    Object.hasOwn(after.dependencies || {}, pkg) ||
    leftBin
  ) {
    throw new Error(`npm left package files or metadata in ${prefix.dir}. Check the installation.`);
  }
  return true;
}

function swapStaging(
  layout: AppLayout,
  adapter: ToolAdapter,
  stagingPath: string,
  version: string,
  oldVersion: string | null,
): string {
  const dest = layout.appDir(adapter.name);
  inspectManagedPrefix(layout, adapter.name, adapter.pkg!);
  if (fs.existsSync(dest)) {
    const allowed = new Set(['package.json', 'package-lock.json', 'node_modules']);
    if (fs.readdirSync(dest).some(f => !allowed.has(f)))
      throw new Error(`Unexpected files in ${dest}. Move them before updating.`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
  const prefix = path.join(layout.backupsDir, `${adapter.name}-${oldVersion || 'old'}-`);
  replaceInstallation(stagingPath, dest, prefix, () => {
    const check = runVersionCheck(npmBinPath(layout, adapter.name, adapter.binName), adapter.versionArgs);
    if (!check.ok || !check.version || semverCompare(check.version, version) !== 0) {
      throw new Error(`Post-install check failed: ${check.error || check.version || 'mismatch'}`);
    }
  });
  return version;
}

export async function installOrUpdateNpm(
  adapter: ToolAdapter,
  ctx: AppContext & { state: AppState },
  opts: InstallOptions = {},
): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const pkg = adapter.pkg!;
  const current = inspectNpmTool(adapter, layout);
  let healthy = current.installed && current.healthy;
  if (healthy && !opts.dryRun) {
    const c = runVersionCheck(npmBinPath(layout, adapter.name, adapter.binName), adapter.versionArgs, {
      timeout: 20_000,
    });
    healthy =
      c.ok && Boolean(c.version) && Boolean(current.version) && semverCompare(c.version!, current.version!) === 0;
  }

  let latest: string;
  let vmeta: NonNullable<NpmMeta['versions']>[string];
  try {
    const base = (
      layout.env.npm_config_registry ||
      layout.env.NPM_CONFIG_REGISTRY ||
      'https://registry.npmjs.org'
    ).replace(/\/+$/, '');
    const meta = await fetchJson<NpmMeta>(`${base}/${encodeURIComponent(pkg)}`, {
      timeout: 30_000,
      onRetry: retryNotice(adapter.title, opts),
    });
    const tag = meta['dist-tags']?.latest;
    if (!isValidVersion(tag)) throw new Error('Missing or invalid npm latest tag');
    const vm = meta.versions?.[tag];
    if (meta.name !== pkg || vm?.name !== pkg || vm.version !== tag)
      throw new Error('Package metadata does not match the requested release');
    latest = tag;
    vmeta = vm;
  } catch (err) {
    return recordNetworkFailure(layout, state, adapter.name, current, healthy, err, Boolean(opts.dryRun));
  }

  if (isPrerelease(latest)) {
    const action = current.installed && healthy ? 'Reused (skipped prerelease)' : 'Pending (latest is a prerelease)';
    recordToolState(state, adapter.name, {
      version: current.version || null,

      lastResult: action,
    });
    return {
      tool: adapter.name,
      ok: Boolean(current.installed && healthy),
      outcome: current.installed && healthy ? 'retained' : 'failed',
      action,
      version: current.version || null,
      detail: `latest=${latest} is a prerelease`,
    };
  }
  const compat = checkPackageCompatibility(vmeta, { platform: layout.platform });
  if (compat) {
    const action = current.installed && healthy ? 'Reused (incompatible platform)' : 'Pending (incompatible platform)';
    recordToolState(state, adapter.name, {
      version: current.version || null,

      lastResult: action,
    });
    if (!opts.dryRun) appendLog(layout, `${adapter.name} ${action}: ${compat}`);
    return {
      tool: adapter.name,
      ok: Boolean(current.installed && healthy),
      outcome: current.installed && healthy ? 'retained' : 'failed',
      action,
      version: current.version || null,
      detail: compat,
    };
  }
  if (current.installed && healthy && current.version && semverCompare(current.version, latest) >= 0) {
    recordToolState(state, adapter.name, {
      version: current.version,

      lastResult: 'Reused',
    });
    if (!opts.dryRun) appendLog(layout, `${adapter.name} reused: ${current.version}`);
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'reused',
      action: 'Reused',
      version: current.version,
      detail: `Current release: ${latest}`,
    };
  }
  if (opts.dryRun) {
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'preview',
      action: current.installed ? 'Would update' : 'Would install',
      version: latest,
      detail: `${current.version || 'not installed'} → ${latest}`,
    };
  }
  const dir = layout.appDir(adapter.name);
  const checkBusy = () =>
    fs.existsSync(dir) && checkInUseDeferred(layout, platform, state, adapter.name, [dir], current);
  const busy = checkBusy();
  if (busy) return busy;

  const work = createStage(layout, adapter.name);
  const staging = path.join(work, 'next');
  try {
    fs.mkdirSync(staging);
    const npm = resolveNpmCommand(layout.env, layout.platform);
    if (!npm) throw new Error('Missing npm command');
    fs.writeFileSync(
      path.join(staging, 'package.json'),
      JSON.stringify(
        { name: `agx-${adapter.name}`, private: true, version: '0.0.0', description: 'Managed by agx' },
        null,
        2,
      ) + '\n',
    );
    opts.progress?.(`Installing ${adapter.title} ${latest} via npm`);
    const r = await execAsync(
      npm.cmd,
      [
        ...npm.prefixArgs,
        'install',
        '--global=false',
        '--prefix',
        staging,
        '--no-audit',
        '--no-fund',
        '--omit=dev',
        '--include=optional',
        '--save-exact',
        '--loglevel=error',
        `${pkg}@${latest}`,
      ],
      {
        cwd: staging,
        // Keep npm downloads out of the user's shared cache.
        env: { ...buildInstallEnv(layout.env), npm_config_cache: path.join(work, 'cache') },
        timeout: 20 * 60 * 1000,
        maxBuffer: 60 * 1024 * 1024,
      },
    );
    if (!r.ok) {
      throw new Error(
        `npm install failed: ${r.status === null ? r.error : shortOutput(`${r.stderr} ${r.stdout}`) || r.error}`,
      );
    }
    opts.progress?.(`Verifying ${adapter.title}`);
    const stageVer = (
      JSON.parse(fs.readFileSync(path.join(staging, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8')) as {
        version?: string;
      }
    ).version;
    if (stageVer !== latest) throw new Error(`Staged version mismatch. Expected ${latest}, got ${stageVer}`);
    const stageBin = path.join(
      staging,
      'node_modules',
      '.bin',
      adapter.binName + (layout.platform === 'win32' ? '.cmd' : ''),
    );
    const verify = () => runVersionCheck(stageBin, adapter.versionArgs, { timeout: 25_000 });
    const matches = (check: ReturnType<typeof verify>) =>
      check.ok && !!check.version && semverCompare(check.version, latest) === 0;
    let stageCheck = verify();
    if (!matches(stageCheck)) {
      // One deterministic retry for a transient command failure without a version.
      if (stageCheck.retryable && !stageCheck.version) stageCheck = verify();
      if (!matches(stageCheck)) {
        throw new Error(`Staging check failed: ${stageCheck.error || stageCheck.version || 'mismatch'}`);
      }
    }
    const deferred = checkBusy();
    if (deferred) return deferred;
    const finalVer = swapStaging(layout, adapter, staging, latest, current.version);
    const action = !current.installed ? 'Installed' : current.version === latest ? 'Reinstalled' : 'Updated';
    recordToolState(state, adapter.name, {
      version: finalVer,

      lastResult: action,
    });
    appendLog(layout, `${adapter.name} ${action}: ${current.version || 'none'} -> ${finalVer}`);
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'installed',
      action,
      version: finalVer,
      detail: `${current.version || 'not installed'} → ${finalVer}`,
    };
  } catch (err) {
    const actual = adapter.inspect(layout, { inspectOnly: true });
    return recordInstallFailure(layout, state, adapter.name, actual, err);
  } finally {
    safeRm(work);
  }
}
