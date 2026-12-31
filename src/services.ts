import fs from 'node:fs';
import path from 'node:path';
import type {
  AppContext,
  AppLayout,
  AppState,
  InstallOptions,
  PathEntry,
  PlatformDriver,
  Progress,
  RuntimeCheck,
  SchedulerResult,
  ToolActionResult,
  ToolAdapter,
  ToolStateRecord,
} from './core/contracts.js';
import { UPDATE_INTERVAL_HOURS, createLayout, type LayoutOptions } from './core/paths.js';
import {
  appendLog,
  ensureRootDirs,
  isToolDisabled,
  isToolManaged,
  loadState,
  readLogPath,
  saveState,
} from './core/state.js';
import {
  assertManagedLauncher,
  atomicTempTarget,
  checkLayoutDirectory,
  inspectManagedPrefix,
  nowIso,
  pathEntries,
  pathKey,
  pathStatusText,
  sanitizeDetail,
  statPath,
  sweepStages,
} from './core/system.js';
import { createPlatform } from './platform/index.js';
import { ADAPTERS, adapterByName, inspectCommandPath } from './adapters/index.js';
import { probeLauncher, checkPath, summarize } from './acceptance.js';
import { installOrUpdateNpm, uninstallManagedNpmPackage } from './installers/npm.js';

import { migrateCopies } from './installers/migrate.js';
import { agyRemovalFiles, installOrReuseNativeVendor, updateNativeVendor } from './installers/native.js';

export interface ContextOptions extends Omit<LayoutOptions, 'platform'> {
  platformName?: LayoutOptions['platform'];
  layout?: AppLayout;
  platform?: PlatformDriver;
}

export function createContext(opts: ContextOptions = {}): AppContext {
  const layout = opts.layout || createLayout({ home: opts.home, env: opts.env, platform: opts.platformName });
  return { layout, platform: opts.platform || createPlatform(layout) };
}

function inspectTool(layout: AppLayout, adapter: ToolAdapter, record?: ToolStateRecord) {
  return adapter.inspect(layout, {
    inspectOnly: true,
    boundTarget: adapter.boundTarget?.(layout, record),
    fallbackVersion: record?.version,
  });
}

function checkToolLaunchers(layout: AppLayout, adapter: ToolAdapter, record?: ToolStateRecord): string[] {
  checkLayoutDirectory(layout, layout.binDir);
  const isNative = adapter.kind === 'native' && layout.platform !== 'win32';
  const expectedTarget = isNative ? adapter.boundTarget?.(layout, record) : null;
  return layout
    .managedBinVariants(adapter.name)
    .filter(entry => assertManagedLauncher(entry, { isNative, expectedTarget }));
}

/** A targeted install or update only touches its own launchers and the manager. */
export function checkLaunchers({ layout }: AppContext, state: AppState, targets?: readonly ToolAdapter[]): void {
  checkLayoutDirectory(layout, layout.binDir);
  checkLayoutDirectory(layout, layout.libDir);
  const update = path.join(layout.libDir, layout.platform === 'win32' ? 'run-update.cmd' : 'run-update.sh');
  for (const entry of [...layout.managedBinVariants('agx'), update]) assertManagedLauncher(entry);
  for (const adapter of targets ?? ADAPTERS.filter(a => isToolManaged(state.tools[a.name]))) {
    checkToolLaunchers(layout, adapter, state.tools[adapter.name]);
  }
}

function bindNative(ctx: AppContext, state: AppState, adapter: ToolAdapter, verified?: ToolActionResult) {
  const { layout, platform } = ctx;
  const record = state.tools[adapter.name];
  const previous = adapter.boundTarget?.(layout, record);
  const target = verified?.program ?? adapter.findVendorEntry?.(layout, previous);
  if (!target) {
    appendLog(layout, `${adapter.name} executable missing. Keeping the previous binding.`);
    return;
  }
  const sameTarget = (a?: string, b?: string) =>
    Boolean(a && b && pathKey(a, layout.platform) === pathKey(b, layout.platform));
  platform.shims.bindNative(adapter.name, target, previous, () => {
    if (!verified && sameTarget(record.boundTarget, target)) return;
    const version = verified || sameTarget(previous, target) ? record.version : null;
    const next = { ...record, boundTarget: target, version };
    if (verified?.outcome !== 'installed' && !sameTarget(record.boundTarget, target)) delete next.managedSha256;
    saveState(layout, { ...state, tools: { ...state.tools, [adapter.name]: next } });
    state.tools[adapter.name] = next;
  });
}

function prepareLaunchers(ctx: AppContext, state: AppState, targets: readonly ToolAdapter[]) {
  const active = targets.filter(a => isToolManaged(state.tools[a.name]));
  checkLaunchers(ctx, state, active);
  const { layout, platform } = ctx;
  ensureRootDirs(layout);
  platform.shims.writeCoreLaunchers();
  return active;
}

export function ensureLaunchers(ctx: AppContext, state: AppState, targets: readonly ToolAdapter[] = ADAPTERS): void {
  const { layout, platform } = ctx;
  for (const adapter of prepareLaunchers(ctx, state, targets)) {
    if (adapter.kind === 'native') bindNative(ctx, state, adapter);
    else if (adapter.inspect(layout, { inspectOnly: true }).healthy) platform.shims.writeToolLauncher(adapter);
  }
}

export async function installOrUpdateTool(
  toolName: string,
  ctx: AppContext,
  state: AppState,
  opts: InstallOptions = {},
): Promise<ToolActionResult> {
  const adapter = adapterByName(toolName);
  if (!adapter) throw new Error(`Unknown tool: ${toolName}`);
  checkLaunchers(ctx, state, [adapter]);
  return runInstaller(adapter, ctx, state, opts);
}

export function installationCompleted(result: ToolActionResult) {
  return result.ok && (result.outcome === 'installed' || result.outcome === 'reused' || result.outcome === 'retained');
}

async function runInstaller(adapter: ToolAdapter, ctx: AppContext, state: AppState, opts: InstallOptions) {
  const execCtx = { ...ctx, state: opts.dryRun ? structuredClone(state) : state };
  const install = adapter.kind === 'native' ? installOrReuseNativeVendor : installOrUpdateNpm;
  const result = await install(adapter, execCtx, opts);
  if (!opts.dryRun) {
    const record = (state.tools[adapter.name] ??= {});
    if (installationCompleted(result)) record.management = 'managed';
  }
  return result;
}

export function ensureUpdateTask(
  ctx: AppContext,
  state: AppState,
  { intervalHours = UPDATE_INTERVAL_HOURS } = {},
): SchedulerResult {
  const r = ctx.platform.scheduler.register(intervalHours);
  state.updateTask = {
    type: r.type,
    unit: r.unit || null,
    service: r.service || null,
    action: r.action,
    detail: r.detail,
    updatedAt: r.updatedAt || nowIso(),
  };
  saveState(ctx.layout, state);
  return r;
}

/** Remove orphaned staging entries and stray atomic-write temp files while holding the update lock. */
export function cleanupStaging(layout: AppLayout): number {
  checkLayoutDirectory(layout, layout.stagingDir);
  let removed = sweepStages(layout.stagingDir, /^(claude|codex|pi|opencode|agy)-[a-zA-Z0-9]{6}$/);
  const updateScript = path.join(layout.libDir, layout.platform === 'win32' ? 'run-update.cmd' : 'run-update.sh');
  const files = [
    layout.stateFile,
    updateScript,
    ...['agx', ...ADAPTERS.map(a => a.name)].flatMap(layout.managedBinVariants),
  ];
  for (const dir of new Set(files.map(file => path.dirname(file)))) {
    checkLayoutDirectory(layout, dir);
    if (!fs.existsSync(dir)) continue;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      const target = atomicTempTarget(file);
      if (!target || !files.includes(target)) continue;
      if (!item.isFile() && !(dir === layout.binDir && item.isSymbolicLink())) continue;
      fs.unlinkSync(file);
      removed++;
    }
  }
  return removed;
}

export async function runInstallers(ctx: AppContext, state: AppState, adapters: ToolAdapter[], opts: InstallOptions) {
  checkLaunchers(ctx, state, adapters);
  if (opts.dryRun) return Promise.all(adapters.map(adapter => runInstaller(adapter, ctx, state, opts)));
  ensureRootDirs(ctx.layout);
  cleanupStaging(ctx.layout);
  const results: ToolActionResult[] = [];
  const { progress } = opts;
  const report: Progress | undefined =
    progress && ((message, ...bytes) => progress(`[${results.length + 1}/${adapters.length}] ${message}`, ...bytes));
  for (const adapter of adapters) {
    report?.(`Checking ${adapter.title}`);
    // Publish a verified native version only after the launcher and state are both in place.
    const pending = adapter.kind === 'native' ? structuredClone(state) : state;
    const result = await runInstaller(adapter, ctx, pending, { ...opts, progress: report });
    if (adapter.kind === 'native' && result.ok) bindNative(ctx, pending, adapter, result);
    else saveState(ctx.layout, pending);
    state.tools[adapter.name] = pending.tools[adapter.name];
    results.push(result);
  }
  progress?.('Configuring launchers');
  const targets = prepareLaunchers(
    ctx,
    state,
    adapters.filter(a => a.kind === 'npm'),
  );
  for (const adapter of targets) {
    if (!inspectTool(ctx.layout, adapter).healthy) continue;
    const result = results.find(r => r.tool === adapter.name)!;
    const write = () => ctx.platform.shims.writeToolLauncher(adapter);
    try {
      write();
    } catch (err) {
      const transientCodes = ['EIO', 'EAGAIN', 'ETXTBSY', 'EINTR'];
      const code = (err as NodeJS.ErrnoException)?.code;
      const transient = typeof code === 'string' && transientCodes.includes(code);
      if (!transient || !installationCompleted(result) || result.outcome === 'retained') throw err;
      try {
        checkLaunchers(ctx, state, [adapter]);
        const current = inspectTool(ctx.layout, adapter);
        if (current.healthy && current.version === result.version) {
          write();
          if (inspectTool(ctx.layout, adapter).bound) continue;
        }
      } catch {
        /* retry failed; keep the original error */
      }
      throw err;
    }
  }
  if (opts.operation)
    for (const result of results) {
      if (!installationCompleted(result)) continue;
      const adapter = adapterByName(result.tool)!;
      progress?.(`Checking ${adapter.title} launcher`);
      result.runtime = probeLauncher(ctx.layout, adapter, result.version, state.tools[result.tool]);
      if (result.runtime.runtime !== 'OK') {
        const record = state.tools[result.tool];
        const check = result.runtime;
        const reason = `launcher ${check.runtime}, PATH ${check.path}${check.conflict ? `: ${check.conflict}` : ''}`;
        record.lastResult = 'Launcher check failed';
        Object.assign(result, {
          ok: false,
          outcome: 'failed',
          action: 'Launcher check failed',
          detail: [result.detail, reason].filter(Boolean).join('; '),
        });
        saveState(ctx.layout, state);
      }
    }
  return results;
}

// Only explicit setup can migrate outside installations. Updates never opt in.
export function migrateInstallations(ctx: AppContext, results: ToolActionResult[], opts: InstallOptions) {
  const eligible = results.filter(
    r => r.ok && (r.outcome === 'installed' || r.outcome === 'reused' || (opts.dryRun && r.outcome === 'preview')),
  );
  if (!eligible.length) return;
  opts.progress?.('Checking previous installations');
  for (const result of eligible) {
    const adapter = adapterByName(result.tool)!;
    const notes = migrateCopies(ctx, adapter, result, Boolean(opts.dryRun));
    for (const message of notes) {
      if (!opts.dryRun) appendLog(ctx.layout, `${result.tool}: ${message}`);
      result.detail = [result.detail, message].filter(Boolean).join(', ');
    }
  }
}

export async function deployAll(ctx: AppContext, state: AppState, opts: InstallOptions = {}) {
  const enabled = ADAPTERS.filter(a => !isToolDisabled(state.tools[a.name]));
  const results = await runInstallers(ctx, state, enabled, opts);
  const originalPath = ctx.layout.env.PATH || '';
  let pathChanged = false;
  if (!opts.dryRun) {
    opts.progress?.('Configuring PATH');
    const previous = ctx.layout.env.PATH;
    pathChanged = ctx.platform.profile.ensurePath() || previous !== ctx.layout.env.PATH;
    if (!opts.noSchedule) opts.progress?.('Scheduling automatic updates');
  }
  const task: SchedulerResult =
    opts.noSchedule || opts.dryRun
      ? {
          ok: true,
          type: 'skipped',
          action: 'Skipped',
          detail: opts.dryRun ? 'Dry run — schedule unchanged' : 'Skipped by --no-schedule',
        }
      : ensureUpdateTask(ctx, state, { intervalHours: state.updateIntervalHours || UPDATE_INTERVAL_HOURS });
  if (opts.noSchedule && !opts.dryRun) saveState(ctx.layout, state);
  migrateInstallations(ctx, results, opts);
  return { results, task, state, pathChanged, originalPath };
}

export async function updateTools(ctx: AppContext, toolNames: string[] = [], opts: InstallOptions = {}) {
  const state = loadState(ctx.layout);
  const targets = toolNames.length ? toolNames : ADAPTERS.map(a => a.name);
  const skipped: ToolActionResult[] = [];
  const active: ToolAdapter[] = [];
  const activeNative: ToolAdapter[] = [];
  for (const name of targets) {
    const adapter = adapterByName(name);
    const rec = state.tools?.[name];
    if (!adapter || !isToolManaged(rec)) {
      const detail =
        rec?.management === 'removing'
          ? `Removal pending. Retry agx remove ${name}`
          : 'Not managed. Use agx install to opt in.';
      if (toolNames.length) skipped.push({ tool: name, outcome: 'skipped', action: 'Skipped', ok: true, detail });
    } else if (adapter.kind === 'native') {
      const installed = adapter.inspect(ctx.layout, {
        inspectOnly: true,
        fallbackVersion: rec.version,
        boundTarget: adapter.boundTarget?.(ctx.layout, rec),
      });
      if (installed.installed && installed.healthy) activeNative.push(adapter);
      else if (toolNames.length)
        skipped.push({
          tool: name,
          outcome: 'skipped',
          action: 'Skipped',
          ok: true,
          detail: installed.installed
            ? 'Existing vendor entry failed its version check.'
            : `Not installed. Run agx install ${name}.`,
        });
    } else {
      active.push(adapter);
    }
  }
  const results = await runInstallers(ctx, state, active, opts);
  for (const adapter of activeNative) {
    const result = await updateNativeVendor(adapter, { ...ctx, state }, opts);
    if (!opts.dryRun) {
      if (result.ok && result.outcome !== 'deferred') {
        try {
          checkToolLaunchers(ctx.layout, adapter, state.tools[adapter.name]);
          bindNative(ctx, state, adapter, result);
        } catch (err) {
          result.ok = false;
          result.outcome = 'failed';
          result.action = 'Launcher refresh failed';
          result.detail = sanitizeDetail((err as Error).message);
        }
      } else {
        try {
          saveState(ctx.layout, state);
        } catch (err) {
          result.ok = false;
          result.outcome = 'failed';
          result.action = 'State save failed';
          result.detail = sanitizeDetail((err as Error).message);
        }
      }
    }
    if (opts.operation && result.ok && !opts.dryRun)
      result.runtime = probeLauncher(ctx.layout, adapter, result.version, state.tools[adapter.name]);
    results.push(result);
  }
  if (!opts.dryRun && !toolNames.length) {
    for (const adapter of ADAPTERS) {
      if (adapter.kind === 'native' && isToolManaged(state.tools[adapter.name])) {
        try {
          checkToolLaunchers(ctx.layout, adapter, state.tools[adapter.name]);
          bindNative(ctx, state, adapter);
        } catch (err) {
          results.push({
            tool: adapter.name,
            outcome: 'failed',
            action: 'Launcher refresh failed',
            ok: false,
            detail: sanitizeDetail((err as Error).message),
          });
        }
      }
    }
  }
  const ordered = [...skipped, ...results].sort((a, b) => targets.indexOf(a.tool) - targets.indexOf(b.tool));
  return { results: ordered, state };
}

export function removeTool(ctx: AppContext, toolName: string, { dryRun = false } = {}) {
  const adapter = adapterByName(toolName);
  if (!adapter) throw new Error(`Unknown tool: ${toolName}`);
  const { layout, platform } = ctx;
  const state = loadState(layout);
  const prev = state.tools[toolName];
  const ownedEntries = checkToolLaunchers(layout, adapter, prev);
  const pkg = adapter.pkg;
  const prefix = pkg && inspectManagedPrefix(layout, toolName, pkg);
  const nativePath = adapter.findVendorEntry?.(layout, adapter.boundTarget?.(layout, prev));
  const plan = adapter.kind === 'native' ? agyRemovalFiles(layout, prev || {}) : [];
  const files = plan.map(item => item.file);

  const retained = nativePath && !files.includes(nativePath) ? nativePath : null;
  const vendorKept = Boolean(retained);
  const kept = retained && `external installation retained at ${retained}`;
  if (dryRun) {
    const detail = [
      prefix && prefix.installed && `would uninstall npm package ${pkg}`,
      ...files.map(file => `would remove ${file}`),
      ownedEntries.length && `would remove launcher ${ownedEntries.join(', ')}`,
      retained && `would keep external installation at ${retained}`,
      'would mark tool disabled and preserve user data',
    ]
      .filter(Boolean)
      .join(', ');
    return { tool: toolName, action: 'Would remove', vendorKept, detail };
  }
  if (prev?.management === 'disabled' && !ownedEntries.length && !files.length && !(prefix && prefix.installed)) {
    const detail = [kept, 'user data preserved'].filter(Boolean).join(', ');
    return { tool: toolName, action: 'Not managed', vendorKept, detail };
  }
  // Commit the opt-out first. An interrupted uninstall must never trigger a repair.
  state.tools[toolName] = {
    ...prev,
    management: 'removing',
    lastResult: 'Removal pending',
    lastUpdateAt: nowIso(),
  };
  saveState(layout, state);
  if (files.some(file => platform.processes.findUsingPath(file).length))
    throw new Error(`${adapter.title} is in use. Close it and retry.`);
  const removed = pkg && uninstallManagedNpmPackage(layout, platform, toolName, pkg);
  // Check the whole plan after slow operations. Each removal also rechecks content.
  for (const item of plan) item.unchanged();
  for (const item of plan) item.remove();
  for (const entry of checkToolLaunchers(layout, adapter, prev)) fs.unlinkSync(entry);
  const detail = [
    removed && `npm uninstalled ${pkg}`,
    files.length && 'removed native installation files',

    ownedEntries.length && 'removed the managed launcher',
    kept,
    'user data preserved',
  ]
    .filter(Boolean)
    .join(', ');
  const action = removed || files.length ? 'Uninstalled' : ownedEntries.length ? 'Unbound' : 'Not managed';
  const result = { tool: toolName, action, vendorKept, detail };
  state.tools[toolName] = {
    management: 'disabled',
    ...(adapter.kind === 'native' && retained && prev?.version ? { version: prev.version } : {}),
    lastResult: action,
    lastUpdateAt: nowIso(),
  };
  saveState(layout, state);
  appendLog(layout, `${toolName}: ${result.action} (${result.detail})`);
  return result;
}

export function acceptInstallation(ctx: AppContext, results: ToolActionResult[], originalPath?: string) {
  const rows = results.map((r): RuntimeCheck => {
    checkPath(ctx.layout, r, originalPath);
    return r.runtime ?? { tool: r.tool, version: r.version || null, runtime: 'Skipped', path: 'Missing' };
  });
  return summarize(rows);
}

const annotate = (e: PathEntry) =>
  e.unknown && !e.note
    ? 'unknown'
    : `[${[pathStatusText(e), e.source && `source: ${e.source}`, e.note].filter(Boolean).join('; ')}]`;

export function buildInfo(ctx: AppContext, toolName: string, opts: { state?: Partial<AppState>; cwd?: string } = {}) {
  const adapter = adapterByName(toolName);
  if (!adapter) return null;
  const { layout } = ctx;
  const state = opts.state || { tools: {} };
  const status = inspectTool(layout, adapter, state.tools?.[adapter.name]);
  const managedEntry = layout.managedBin(adapter.name);
  const st = statPath(managedEntry);
  const removalPending = state.tools?.[adapter.name]?.management === 'removing';
  const updater = removalPending
    ? `Removal pending. Retry agx remove ${adapter.name}`
    : isToolDisabled(state.tools?.[adapter.name])
      ? 'Disabled'
      : adapter.kind === 'native'
        ? `Vendor updates via agx update (${adapter.name} update)`
        : !isToolManaged(state.tools?.[adapter.name])
          ? 'Not managed'
          : state.updateTask?.detail || 'No schedule recorded';
  return {
    tool: adapter.name,
    name: adapter.title,
    version: status.version,
    installed: status.installed,
    managed: isToolManaged(state.tools?.[adapter.name]),
    healthy: status.healthy,
    bound: status.bound,
    source: status.source,
    updater,
    managedEntry,
    removalPending,
    managedEntryStatus: st.exists ? (st.symlink ? `link -> ${st.symlink}` : 'file') : 'missing',
    program: status.program || adapter.fallbackProgram?.(layout) || null,
    installDir: adapter.installDir(layout),
    paths: adapter.describePaths(layout, opts.cwd || process.cwd()),
    ...inspectCommandPath(adapter, layout, status.program),
    login: adapter.loginNote || null,
    notes: adapter.notes(layout),
  };
}

export function renderInfo(info: NonNullable<ReturnType<typeof buildInfo>>): string {
  const others = info.conflicts.filter(c => c.path !== info.shadowedBy);
  const lines = [
    info.name,
    `  Version        ${info.version || 'unknown'}`,
    `  Status         ${info.installed ? (info.healthy ? 'Installed' : 'Installed (broken entry)') : 'Not installed'}${info.bound === false && info.installed ? ' (unbound)' : ''}`,
    `  Source         ${info.source}`,
    `  Updater        ${info.updater}`,
    `  Launcher       ${info.managedEntry} ${info.managedEntryStatus === 'missing' ? '(missing)' : `(${info.managedEntryStatus})`}`,
    `  Program        ${info.program || 'unknown'}`,
    ...(info.installDir ? [`  Install dir    ${info.installDir}`] : []),
    ...(info.login ? [`  Login          ${info.login}`] : []),
    ...info.notes.map(n => `  Note           ${n}`),
    ...(info.shadowedBy ? [`  PATH selects   ${info.shadowedBy} (bypasses the agx launcher)`] : []),
    ...(others.length ? [`  Other entries  ${others.map(c => c.path).join(', ')}`] : []),
  ];
  const labelWidth = Math.max(...info.paths.map(e => e.label.length)) + 2;
  const cats = new Set(info.paths.map(e => e.category));
  for (const cat of cats) {
    lines.push(`  ${cat}`);
    for (const e of info.paths.filter(x => x.category === cat))
      lines.push(`    ${e.label.padEnd(labelWidth)}${e.path || 'unknown'}  ${annotate(e)}`);
  }
  return lines.join('\n');
}

export function buildList(ctx: AppContext, opts: { state?: Partial<AppState>; paths?: boolean; cwd?: string } = {}) {
  const { layout } = ctx;
  const state = opts.state || { tools: {} };
  return ADAPTERS.map(adapter => {
    const st = inspectTool(layout, adapter, state.tools?.[adapter.name]);
    const { conflicts, shadowedBy } = inspectCommandPath(adapter, layout, st.program);
    const ts = state.tools?.[adapter.name] || {};
    let status = 'Installed';
    if (!st.installed) status = 'Not installed';
    else if (!st.healthy) status = 'Installed (unhealthy)';
    else if (!st.bound) status = 'Installed (unbound)';
    if (ts.management === 'removing') status = 'Removal pending';
    else if (isToolDisabled(ts)) status = st.installed ? 'Unbound' : 'Removed';
    if (shadowedBy) status += ' (launcher bypassed)';
    const lastResult =
      adapter.kind === 'native' && st.installed && !isToolDisabled(ts)
        ? 'Vendor updates'
        : ts.lastUpdateAt && ts.lastResult
          ? `${ts.lastResult} (${ts.lastUpdateAt})`
          : ts.lastResult || 'Not checked';
    return {
      tool: adapter.name,
      name: adapter.title,
      version: st.installed ? st.version : null,
      status,
      removalPending: ts.management === 'removing',
      managed: isToolManaged(ts),
      installed: st.installed,
      healthy: st.healthy,
      lastResult,
      shadowedBy,
      conflicts: conflicts.map(c => c.path),
      ...(opts.paths
        ? {
            paths: adapter.describePaths(layout, opts.cwd || process.cwd()).map(e => ({
              category: e.category,
              label: e.label,
              path: e.path,
              source: e.source,
              exists: e.exists,
              symlink: e.symlink,
              broken: e.broken,
              unknown: e.unknown,
              note: e.note,
              status: pathStatusText(e),
            })),
          }
        : {}),
    };
  });
}

export function renderList(items: ReturnType<typeof buildList>, { paths = false } = {}): string {
  const versionWidth = Math.max('Version'.length, ...items.map(item => item.version?.length || 0)) + 2;
  const statusWidth = Math.max('Status'.length, ...items.map(item => item.status.length)) + 2;
  const row = (tool: string, version: string, status: string, result: string) =>
    tool.padEnd(10) + version.padEnd(versionWidth) + status.padEnd(statusWidth) + result;
  const lines = [row('Tool', 'Version', 'Status', 'Last update')];
  for (const item of items) {
    lines.push(row(item.tool, item.version || 'unknown', item.status, item.lastResult));
    if (paths && item.paths) {
      for (const p of item.paths) {
        lines.push(
          `    ${p.category} / ${p.label}: ${p.unknown ? 'unknown' : p.path || 'unknown'} [${p.unknown ? 'unknown' : p.status}; source: ${p.source}]${p.symlink ? ` -> ${p.symlink}` : ''}`,
        );
      }
    }
  }
  return lines.join('\n');
}

export function buildDoctor(ctx: AppContext, state?: Partial<AppState> | null) {
  const { layout, platform } = ctx;
  const tools = buildList(ctx, { state: state || { tools: {} } });
  const binKey = pathKey(layout.binDir, layout.platform);
  return {
    runtime: ADAPTERS.filter(a => isToolManaged(state?.tools?.[a.name])).map(a =>
      probeLauncher(layout, a, undefined, state?.tools?.[a.name]),
    ),
    platform: layout.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    managedRoot: layout.managedRoot,
    binDir: layout.binDir,
    binOnPath: pathEntries(layout.env.PATH, layout.platform).some(d => pathKey(d, layout.platform) === binKey),
    capabilities: platform.capabilities,
    scheduler: state?.updateTask || null,
    logFile: readLogPath(layout),
    activeLock: fs.existsSync(path.join(layout.lockDir, 'update.lock.d')),
    stagingCount: fs.existsSync(layout.stagingDir)
      ? fs
          .readdirSync(layout.stagingDir)
          .filter(name => fs.existsSync(path.join(layout.stagingDir, name, '.agx-stage'))).length
      : 0,
    backupCount: fs.existsSync(layout.backupsDir) ? fs.readdirSync(layout.backupsDir).length : 0,
    conflicts: tools
      .filter(t => t.conflicts.length > 0)
      .map(t => ({ tool: t.tool, paths: t.conflicts, shadowedBy: t.shadowedBy })),
  };
}

export function renderDoctor(r: ReturnType<typeof buildDoctor>): string {
  const bypassed = r.conflicts.filter(c => c.shadowedBy);
  return [
    `Platform       ${r.platform} (${r.arch})`,
    `Node.js        v${r.nodeVersion}`,
    `Managed root   ${r.managedRoot}`,
    `Bin on PATH    ${r.binOnPath ? 'yes' : `no (add ${r.binDir})`}`,
    `Capabilities   manage=${r.capabilities.manage}, schedule=${r.capabilities.schedule}`,
    `Scheduler      ${r.scheduler?.detail || 'Not registered'}`,
    `Active lock    ${r.activeLock ? 'yes' : 'no'}`,
    `Staging items  ${r.stagingCount}`,
    `Backups        ${r.backupCount}`,
    `Log file       ${r.logFile}`,
    ...r.runtime.map(c => `${c.tool.padEnd(14)} Runtime ${c.runtime}, PATH ${c.path}`),
    ...(bypassed.length
      ? ['PATH conflicts:', ...bypassed.map(c => `  ${c.tool}: ${c.shadowedBy} bypasses the agx launcher`)]
      : []),
  ].join('\n');
}
