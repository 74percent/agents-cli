import fs from 'node:fs';
import path from 'node:path';
import spawn from 'cross-spawn';
import type { AppContext, AppLayout, AppState, InstallOptions, PlatformDriver, ToolActionResult, ToolAdapter } from '../core/contracts.js';
import { fetchJson } from '../core/http.js';
import { appendLog, recordToolState } from '../core/state.js';
import {
  buildInstallEnv, checkPackageCompatibility, cleanSecretEnv, findExecutable,
  inspectManagedPrefix, isPrerelease, isValidVersion, nowIso, runVersionCheck,
  safeRm, semverCompare, shortOutput,
} from '../core/system.js';
import { checkInUseDeferred, recordInstallFailure, recordNetworkFailure } from './common.js';

interface NpmMeta {
  name?: string;
  'dist-tags'?: { latest?: string };
  versions?: Record<string, { name?: string; version?: string; os?: string[]; cpu?: string[]; engines?: { node?: string } }>;
}

function resolveNpmCommand(env: NodeJS.ProcessEnv, platform: string) {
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

export function uninstallManagedNpmPackage(layout: AppLayout, platform: PlatformDriver, toolName: string, pkg: string): boolean {
  const prefix = inspectManagedPrefix(layout, toolName, pkg);
  if (!prefix || !prefix.installed) return false;
  if (platform.processes.findUsingPath(prefix.dir).length) throw new Error(`${toolName} is in use. Close it and retry.`);
  const npm = resolveNpmCommand(layout.env, layout.platform);
  if (!npm) throw new Error(`npm uninstall failed (ENOENT). Check ${prefix.dir} before retrying.`);
  const r = spawn.sync(
    npm.cmd,
    [...npm.prefixArgs, 'uninstall', '--prefix', prefix.dir, '--global=false', '--ignore-scripts', '--offline', '--no-audit', '--no-fund', '--save', pkg],
    { cwd: prefix.dir, env: cleanSecretEnv(layout.env), timeout: 120_000, stdio: 'ignore' },
  );
  if (r.error || r.status !== 0) {
    throw new Error(`npm uninstall failed (${(r.error as NodeJS.ErrnoException)?.code ?? r.signal ?? r.status}). Check ${prefix.dir} before retrying.`);
  }
  const after = JSON.parse(fs.readFileSync(prefix.file, 'utf8')) as { dependencies?: Record<string, string> };
  const leftBin = ['', '.cmd', '.ps1'].some((ext) => Boolean(fs.lstatSync(path.join(prefix.modules, '.bin', toolName + ext), { throwIfNoEntry: false })));
  if (fs.lstatSync(prefix.packageDir, { throwIfNoEntry: false }) || Object.hasOwn(after.dependencies || {}, pkg) || leftBin) {
    throw new Error(`npm left package files or metadata in ${prefix.dir}. Check the installation.`);
  }
  return true;
}

function swapStaging(layout: AppLayout, adapter: ToolAdapter, stagingPath: string, version: string, oldVersion: string | null): string {
  const dest = layout.appDir(adapter.name);
  const backup = path.join(layout.backupsDir, `${adapter.name}-${oldVersion || 'old'}-${Date.now()}`);
  let movedOld = false;
  inspectManagedPrefix(layout, adapter.name, adapter.pkg!);
  if (fs.existsSync(dest)) {
    const allowed = new Set(['package.json', 'package-lock.json', 'node_modules', '.npm-cache']);
    if (fs.readdirSync(dest).some((f) => !allowed.has(f))) throw new Error(`Unexpected files in ${dest}. Move them before updating.`);
    fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
    fs.renameSync(dest, backup);
    movedOld = true;
  }
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(stagingPath, dest);
    const check = runVersionCheck(adapter.resolveBin(layout), adapter.versionArgs);
    if (!check.ok || !check.version || semverCompare(check.version, version) !== 0) {
      throw new Error(`Post-install check failed: ${check.error || check.version || 'mismatch'}`);
    }
    if (movedOld) safeRm(backup);
    return check.version || version;
  } catch (err) {
    safeRm(dest);
    if (movedOld && fs.existsSync(backup)) try { fs.renameSync(backup, dest); } catch { /* ignore */ }
    throw err;
  }
}

export async function installOrUpdateNpm(adapter: ToolAdapter, ctx: AppContext & { state: AppState }, opts: InstallOptions = {}): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const pkg = adapter.pkg!;
  const current = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: state.tools?.[adapter.name]?.version });
  let healthy = current.installed && current.healthy;
  if (healthy && !opts.dryRun) {
    const c = runVersionCheck(adapter.resolveBin(layout), adapter.versionArgs, { timeout: 20_000 });
    healthy = c.ok && Boolean(c.version) && Boolean(current.version) && semverCompare(c.version!, current.version!) === 0;
  }

  let latest: string;
  let vmeta: NonNullable<NpmMeta['versions']>[string];
  try {
    const base = (layout.env.npm_config_registry || layout.env.NPM_CONFIG_REGISTRY || 'https://registry.npmjs.org').replace(/\/+$/, '');
    const meta = await fetchJson<NpmMeta>(`${base}/${encodeURIComponent(pkg)}`, { timeout: 30_000 });
    const tag = meta['dist-tags']?.latest;
    if (!isValidVersion(tag)) throw new Error('Missing or invalid npm latest tag');
    const vm = meta.versions?.[tag];
    if (meta.name !== pkg || vm?.name !== pkg || vm.version !== tag) throw new Error('Package metadata does not match the requested release');
    latest = tag;
    vmeta = vm;
  } catch (err) {
    return recordNetworkFailure(layout, state, adapter.name, current, healthy, err, Boolean(opts.dryRun));
  }

  if (isPrerelease(latest)) {
    const action = current.installed && healthy ? 'Reused (skipped prerelease)' : 'Pending (latest is a prerelease)';
    recordToolState(state, adapter.name, { installed: current.installed, version: current.version || null, source: current.source, lastResult: action });
    return { tool: adapter.name, ok: Boolean(current.installed && healthy), action, version: current.version || null, detail: `latest=${latest} is a prerelease` };
  }
  const compat = checkPackageCompatibility(vmeta, { platform: layout.platform });
  if (compat) {
    const action = current.installed && healthy ? 'Reused (incompatible platform)' : 'Pending (incompatible platform)';
    recordToolState(state, adapter.name, { installed: current.installed, version: current.version || null, source: current.source, lastResult: action });
    if (!opts.dryRun) appendLog(layout, `${adapter.name} ${action}: ${compat}`);
    return { tool: adapter.name, ok: Boolean(current.installed && healthy), action, version: current.version || null, detail: compat };
  }
  if (current.installed && healthy && current.version && semverCompare(current.version, latest) >= 0) {
    recordToolState(state, adapter.name, { installed: true, version: current.version, source: current.source, pkg, lastResult: 'Reused', lastError: null });
    if (!opts.dryRun && !opts.scheduled) appendLog(layout, `${adapter.name} reused: ${current.version}`);
    return { tool: adapter.name, ok: true, action: 'Reused', version: current.version, detail: `Current release: ${latest}` };
  }
  if (opts.dryRun) {
    return { tool: adapter.name, ok: true, action: current.installed ? 'Would update' : 'Would install', version: latest, detail: `${current.version || 'not installed'} → ${latest}` };
  }
  if (current.installed) {
    const deferred = checkInUseDeferred(layout, platform, state, adapter.name, [layout.appDir(adapter.name)], current);
    if (deferred) return deferred;
  }

  const staging = path.join(layout.stagingDir, `${adapter.name}-${latest}-${Date.now()}-${process.pid}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const npm = resolveNpmCommand(layout.env, layout.platform);
    if (!npm) throw new Error('Missing npm command');
    fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({ name: `agx-${adapter.name}`, private: true, version: '0.0.0', description: 'Managed by agx' }, null, 2) + '\n');
    const r = spawn.sync(
      npm.cmd,
      [...npm.prefixArgs, 'install', '--global=false', '--prefix', staging, '--no-audit', '--no-fund', '--omit=dev', '--include=optional', '--save-exact', '--loglevel=error', `${pkg}@${latest}`],
      {
        cwd: staging,
        // Keep npm downloads out of the user's shared cache.
        env: { ...buildInstallEnv(layout.env), npm_config_cache: path.join(staging, '.npm-cache') },
        encoding: 'utf8', timeout: 20 * 60 * 1000, maxBuffer: 60 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (r.error) throw new Error(`npm install failed: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`npm install failed: ${shortOutput(`${r.stderr || ''} ${r.stdout || ''}`) || `exit code ${r.status}`}`);
    const stageVer = (JSON.parse(fs.readFileSync(path.join(staging, 'node_modules', ...pkg.split('/'), 'package.json'), 'utf8')) as { version?: string }).version;
    if (stageVer !== latest) throw new Error(`Staged version mismatch. Expected ${latest}, got ${stageVer}`);
    const stageBin = path.join(staging, 'node_modules', '.bin', adapter.binName + (layout.platform === 'win32' ? '.cmd' : ''));
    const stageCheck = runVersionCheck(stageBin, adapter.versionArgs, { timeout: 25_000 });
    if (!stageCheck.ok || !stageCheck.version || semverCompare(stageCheck.version, latest) !== 0) {
      throw new Error(`Staging check failed: ${stageCheck.error || stageCheck.version || 'mismatch'}`);
    }
    // The staging directory becomes the live prefix. Keep the download cache out of it.
    fs.rmSync(path.join(staging, '.npm-cache'), { recursive: true, force: true });
    const finalVer = swapStaging(layout, adapter, staging, latest, current.version);
    const action = !current.installed ? 'Installed' : current.version === latest ? 'Reinstalled' : 'Updated';
    recordToolState(state, adapter.name, { installed: true, version: finalVer, source: current.source, pkg, lastResult: action, lastError: null, installedAt: current.installed ? state.tools?.[adapter.name]?.installedAt : nowIso() });
    appendLog(layout, `${adapter.name} ${action}: ${current.version || 'none'} -> ${finalVer}`);
    return { tool: adapter.name, ok: true, action, version: finalVer, detail: `${current.version || 'not installed'} → ${finalVer}` };
  } catch (err) {
    return recordInstallFailure(layout, state, adapter.name, current, err);
  } finally {
    safeRm(staging);
  }
}
