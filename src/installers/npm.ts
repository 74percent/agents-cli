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
  isPrerelease,
  isValidVersion,
  nowIso,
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
    const allowed = new Set(['package.json', 'package-lock.json', 'node_modules', '.npm-cache']);
    if (fs.readdirSync(dest).some(f => !allowed.has(f)))
      throw new Error(`Unexpected files in ${dest}. Move them before updating.`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
  const prefix = path.join(layout.backupsDir, `${adapter.name}-${oldVersion || 'old'}-`);
  replaceInstallation(stagingPath, dest, prefix, () => {
    const check = runVersionCheck(adapter.resolveBin(layout), adapter.versionArgs);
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
  const current = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: state.tools?.[adapter.name]?.version });
  let healthy = current.installed && current.healthy;
  if (healthy && !opts.dryRun) {
    const c = runVersionCheck(adapter.resolveBin(layout), adapter.versionArgs, { timeout: 20_000 });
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
      source: current.source,
      lastResult: action,
    });
    return {
      tool: adapter.name,
      ok: Boolean(current.installed && healthy),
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
      source: current.source,
      lastResult: action,
    });
    if (!opts.dryRun) appendLog(layout, `${adapter.name} ${action}: ${compat}`);
    return {
      tool: adapter.name,
      ok: Boolean(current.installed && healthy),
      action,
      version: current.version || null,
      detail: compat,
    };
  }
  if (current.installed && healthy && current.version && semverCompare(current.version, latest) >= 0) {
    recordToolState(state, adapter.name, {
      version: current.version,
      source: current.source,
      pkg,
      lastResult: 'Reused',
      lastError: null,
    });
    if (!opts.dryRun && !opts.scheduled) appendLog(layout, `${adapter.name} reused: ${current.version}`);
    return {
      tool: adapter.name,
      ok: true,
      action: 'Reused',
      version: current.version,
      detail: `Current release: ${latest}`,
    };
  }
  if (opts.dryRun) {
    return {
      tool: adapter.name,
      ok: true,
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
    if (!r.ok)
      throw new Error(
        `npm install failed: ${r.status === null ? r.error : shortOutput(`${r.stderr} ${r.stdout}`) || r.error}`,
      );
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
    const stageCheck = runVersionCheck(stageBin, adapter.versionArgs, { timeout: 25_000 });
    if (!stageCheck.ok || !stageCheck.version || semverCompare(stageCheck.version, latest) !== 0) {
      throw new Error(`Staging check failed: ${stageCheck.error || stageCheck.version || 'mismatch'}`);
    }
    const deferred = checkBusy();
    if (deferred) return deferred;
    const finalVer = swapStaging(layout, adapter, staging, latest, current.version);
    const action = !current.installed ? 'Installed' : current.version === latest ? 'Reinstalled' : 'Updated';
    recordToolState(state, adapter.name, {
      version: finalVer,
      source: current.source,
      pkg,
      lastResult: action,
      lastError: null,
      installedAt: current.installed ? state.tools?.[adapter.name]?.installedAt : nowIso(),
    });
    appendLog(layout, `${adapter.name} ${action}: ${current.version || 'none'} -> ${finalVer}`);
    return {
      tool: adapter.name,
      ok: true,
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
