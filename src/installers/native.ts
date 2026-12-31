import fs from 'node:fs';
import path from 'node:path';
import type {
  AppContext,
  AppLayout,
  AppState,
  InstallOptions,
  ToolActionResult,
  ToolAdapter,
  ToolStateRecord,
} from '../core/contracts.js';
import { httpRequest } from '../core/http.js';
import { appendLog, recordToolState } from '../core/state.js';
import {
  buildInstallEnv,
  checkManagedDirectories,
  createStage,
  execAsync,
  fileSha256,
  findExecutable,
  isMuslLinux,
  safeRm,
  sanitizeDetail,
  shortOutput,
} from '../core/system.js';
import { checkInUseDeferred, nativeRemoval, retryNotice } from './common.js';
import { brewOwner } from './brew.js';

export function agyRemovalFiles(layout: AppLayout, record: ToolStateRecord) {
  const file = layout.vendorAgyCandidates()[0];
  if (record.boundTarget !== file || !record.managedSha256) return [];
  checkManagedDirectories(path.dirname(file), layout.home);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  return [nativeRemoval(layout, file, () => fs.lstatSync(file).isFile() && fileSha256(file) === record.managedSha256)];
}

export async function installOrReuseNativeVendor(
  adapter: ToolAdapter,
  ctx: AppContext & { state: AppState },
  opts: InstallOptions = {},
): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const isWin = layout.platform === 'win32';
  const url = isWin ? adapter.installerUrlWin32 : adapter.installerUrl;
  const record = state.tools[adapter.name];
  const installed = adapter.inspect(layout, {
    inspectOnly: Boolean(opts.dryRun),
    fallbackVersion: record?.version,
    boundTarget: adapter.boundTarget?.(layout, record),
  });
  if (installed.installed && !installed.healthy)
    return {
      tool: adapter.name,
      ok: false,
      outcome: 'failed',
      action: 'Failed',
      detail: 'Existing vendor entry failed its version check.',
    };
  const brew = installed.installed && installed.program ? brewOwner(layout, installed.program) : null;
  if (installed.installed && !brew) {
    recordToolState(state, adapter.name, {
      version: installed.version || null,

      lastResult: 'Vendor managed (detected)',
    });
    if (!opts.dryRun) appendLog(layout, `${adapter.name} reused, vendor managed: ${installed.version || 'unknown'}`);
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'reused',
      action: 'Reused',
      program: installed.program ?? undefined,
      version: installed.version || null,
      detail: 'Native installation, vendor updates',
    };
  }
  if (!isWin && !opts.scriptPath) {
    if (layout.platform === 'linux' && isMuslLinux()) {
      return {
        tool: adapter.name,
        ok: false,
        outcome: 'failed',
        action: 'Unsupported',
        detail: 'The agy installer requires glibc on Linux. musl is unsupported.',
      };
    }
    const missing = [];
    if (!fs.existsSync('/bin/bash')) missing.push('bash');
    if (!['curl', 'wget'].some(name => findExecutable(name, layout.env.PATH, layout.platform)))
      missing.push('curl or wget');
    if (missing.length)
      return {
        tool: adapter.name,
        ok: false,
        outcome: 'failed',
        action: 'Missing dependencies',
        detail: `Install ${missing.join(' and ')} before running agx install ${adapter.name}.`,
      };
  }
  if (opts.dryRun)
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'preview',
      action: 'Would install',
      version: null,
      detail: `Run vendor installer (${url})`,
    };
  if (!url || !['linux', 'darwin', 'win32'].includes(layout.platform)) {
    return {
      tool: adapter.name,
      ok: false,
      outcome: 'failed',
      action: 'Unsupported',
      version: null,
      detail: `Vendor installer automation is not supported on ${layout.platform}`,
    };
  }
  const target = layout.vendorAgyCandidates()[0];
  const existed = fs.lstatSync(target, { throwIfNoEntry: false });
  const staging = createStage(layout, adapter.name);
  try {
    opts.progress?.(`Installing ${adapter.title} via vendor installer`);
    const response = opts.scriptPath
      ? { status: 200, body: fs.readFileSync(opts.scriptPath) }
      : await httpRequest(url, { maxBytes: 2 * 1024 * 1024, onRetry: retryNotice(adapter.title, opts) });
    if (response.status !== 200) throw new Error(`Vendor installer returned HTTP ${response.status}`);
    const { body } = response;
    if (!body.length) throw new Error('Vendor installer was empty');
    platform.profile.backupShellProfiles();
    const script = path.join(staging, isWin ? 'install.ps1' : 'install.sh');
    fs.writeFileSync(script, body, { mode: isWin ? 0o644 : 0o700 });
    const cmd = isWin
      ? findExecutable('powershell.exe', layout.env.PATH, 'win32') ||
        findExecutable('pwsh.exe', layout.env.PATH, 'win32') ||
        'powershell.exe'
      : '/bin/bash';
    const r = await execAsync(cmd, isWin ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script] : [script], {
      env: buildInstallEnv(layout.env),
      timeout: 25 * 60 * 1000,
      maxBuffer: 40 * 1024 * 1024,
    });
    if (!r.ok)
      throw new Error(
        `Vendor installer failed: ${r.status === null ? r.error : shortOutput(`${r.stderr} ${r.stdout}`) || r.error}`,
      );
    opts.progress?.(`Verifying ${adapter.title}`);
    const check = adapter.inspect(layout, { inspectOnly: false });
    if (!check.installed || !check.healthy) throw new Error(`${adapter.name} installed but version check failed`);
    if (brew && check.program) {
      let current = check.program;
      try {
        current = fs.realpathSync(current);
      } catch {
        /* keep the reported path */
      }
      if (current === brew.path) throw new Error(`${adapter.name} installer did not replace the Homebrew installation`);
    }
    recordToolState(state, adapter.name, {
      version: check.version || null,

      managedSha256: !existed && check.program === target && fs.lstatSync(target).isFile() ? fileSha256(target) : null,
      lastResult: 'Installed (native)',
    });
    appendLog(layout, `${adapter.name} installed: ${check.version || 'unknown'}`);
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'installed',
      action: 'Installed',
      program: check.program ?? undefined,
      version: check.version || null,
      detail: 'Native installation, vendor updates',
    };
  } catch (err) {
    const msg = sanitizeDetail((err as Error).message);
    recordToolState(state, adapter.name, { lastResult: `failed: ${msg}` });
    appendLog(layout, `${adapter.name} installation failed: ${msg}`);
    return { tool: adapter.name, ok: false, outcome: 'failed', action: 'Failed', version: null, detail: msg };
  } finally {
    safeRm(staging);
  }
}

/** Update a native vendor-managed tool by delegating to its own update subcommand. */
export async function updateNativeVendor(
  adapter: ToolAdapter,
  ctx: AppContext & { state: AppState },
  opts: InstallOptions = {},
): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const record = state.tools[adapter.name];
  const installed = adapter.inspect(layout, {
    inspectOnly: Boolean(opts.dryRun),
    fallbackVersion: record?.version,
    boundTarget: adapter.boundTarget?.(layout, record),
  });
  if (!installed.installed || !installed.healthy || !installed.program)
    return {
      tool: adapter.name,
      ok: false,
      outcome: 'failed',
      action: 'Failed',
      version: installed.version || record?.version || null,
      detail: installed.installed
        ? 'Existing vendor entry failed its version check.'
        : `Not installed. Run agx install ${adapter.name}.`,
    };
  if (opts.dryRun)
    return {
      tool: adapter.name,
      ok: true,
      outcome: 'preview',
      action: 'Would update',
      program: installed.program,
      version: installed.version || record?.version || null,
      detail: `Run vendor updater (${adapter.name} update)`,
    };
  const deferred = checkInUseDeferred(layout, platform, state, adapter.name, [installed.program], installed);
  if (deferred) return deferred;
  const oldVersion = installed.version || record?.version || null;
  try {
    opts.progress?.(`Updating ${adapter.title} via vendor updater`);
    const r = await execAsync(installed.program, ['update'], {
      cwd: layout.home,
      env: buildInstallEnv(layout.env),
      timeout: 25 * 60 * 1000,
      maxBuffer: 40 * 1024 * 1024,
    });
    if (!r.ok) {
      const reason =
        r.status === null
          ? r.error || 'timeout'
          : shortOutput(`${r.stderr} ${r.stdout}`) || r.error || `exit ${r.status}`;
      throw new Error(reason);
    }
    opts.progress?.(`Verifying ${adapter.title}`);
    const check = adapter.inspect(layout, {
      inspectOnly: false,
      boundTarget: adapter.boundTarget?.(layout, record),
    });
    if (!check.installed || !check.healthy || !check.program)
      throw new Error(`${adapter.name} updated but version check failed`);
    const newVersion = check.version || null;
    const changed = newVersion !== oldVersion;
    if (record?.managedSha256) {
      try {
        record.managedSha256 = fs.lstatSync(check.program).isFile() ? fileSha256(check.program) : null;
      } catch {
        record.managedSha256 = null;
      }
    }
    recordToolState(state, adapter.name, {
      version: newVersion,
      lastResult: changed ? 'Updated (vendor)' : 'Reused (vendor)',
    });
    appendLog(
      layout,
      `${adapter.name} ${changed ? 'updated' : 'reused'} (vendor): ${oldVersion || 'unknown'} -> ${newVersion || 'unknown'}`,
    );
    return {
      tool: adapter.name,
      ok: true,
      outcome: changed ? 'installed' : 'reused',
      action: changed ? 'Updated' : 'Reused',
      program: check.program,
      version: newVersion,
      detail: changed
        ? `${oldVersion || 'unknown'} → ${newVersion || 'unknown'} (vendor update)`
        : 'Vendor updater reports current version',
    };
  } catch (err) {
    const msg = sanitizeDetail((err as Error).message);
    recordToolState(state, adapter.name, { lastResult: `Failed (vendor update): ${msg}` });
    appendLog(layout, `${adapter.name} update failed: ${msg}`);
    return { tool: adapter.name, ok: false, outcome: 'failed', action: 'Failed', version: oldVersion, detail: msg };
  }
}
