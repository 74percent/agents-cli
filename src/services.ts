import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AppContext, AppLayout, AppState, InstallOptions, PathEntry,
  PlatformDriver, SchedulerResult, ToolActionResult, ToolAdapter, ToolStateRecord,
} from './core/contracts.js';

interface VerifyResult {
  tool: string;
  ok: boolean;
  detail: string;
  model?: string | null;
  effort?: string | null;
}
import { DEFAULT_EFFORT, DEFAULT_MODEL, UPDATE_INTERVAL_HOURS, createLayout, type LayoutOptions } from './core/paths.js';
import { appendLog, ensureRootDirs, isToolDisabled, isToolManaged, loadState, readLogPath, saveState } from './core/state.js';
import {
  assertManagedLauncher, checkLayoutDirectory, checkManagedDirectories, cleanSecretEnv, execAsync,
  inspectManagedPrefix, isOwnedNativeSymlink, nowIso, pathStatusText, sanitizeDetail, statPath,
} from './core/system.js';
import { withLock } from './core/lock.js';
import { createPlatform } from './platform/index.js';
import { ADAPTERS, adapterByName, findConflictEntries } from './adapters/index.js';
import { providerById } from './providers.js';
import { installOrUpdateNpm, uninstallManagedNpmPackage } from './installers/npm.js';
import { installOrUpdateOfficialClaude } from './installers/claude.js';
import { installOrReuseNativeVendor } from './installers/native.js';

export interface ContextOptions extends Omit<LayoutOptions, 'platform'> {
  platformName?: LayoutOptions['platform'];
  layout?: AppLayout;
  platform?: PlatformDriver;
}

export function createContext(opts: ContextOptions = {}): AppContext {
  const layout = opts.layout || createLayout({ home: opts.home, env: opts.env, platform: opts.platformName });
  return { layout, platform: opts.platform || createPlatform(layout) };
}

function clearVerification(state: AppState, providerId?: string): void {
  if (!providerId || !state.keyValidation?.provider || state.keyValidation.provider === providerId) {
    state.keyValidation = null;
  }
  for (const tool of Object.values(state.tools)) {
    if (!providerId || !tool.verification?.provider || tool.verification.provider === providerId) {
      delete tool.verification;
    }
  }
}

export function configureProvider(state: AppState, provider: string, model: string, effort: string): void {
  if (provider !== state.provider || model !== state.defaultModel || effort !== state.reasoningEffort) {
    clearVerification(state);
  }
  state.provider = provider;
  state.defaultModel = model;
  state.reasoningEffort = effort;
}

export async function removeCredential(ctx: AppContext, providerId: string) {
  return withLock(ctx.layout, { waitMs: 60_000 }, () => {
    const result = ctx.platform.credentials.remove(providerId);
    let stateWarning: string | null = null;
    if (fs.existsSync(ctx.layout.stateFile)) {
      try {
        const state = loadState(ctx.layout);
        clearVerification(state, providerId);
        saveState(ctx.layout, state);
      } catch (err) {
        stateWarning = (err as Error).message;
      }
    }
    return { result, stateWarning };
  });
}

/** Call only after the interactive prompt and remote validation have finished. */
export async function saveValidatedCredential(
  ctx: AppContext, providerId: string, key: string, validation: NonNullable<AppState['keyValidation']>,
): Promise<void> {
  await withLock(ctx.layout, { waitMs: 60_000 }, () => {
    const state = loadState(ctx.layout);
    ctx.platform.credentials.save(key, providerId);
    clearVerification(state);
    state.provider = providerId;
    state.keyValidation = { ...validation, provider: providerId };
    saveState(ctx.layout, state);
  });
}

// Older states did not record the link target. Only recognize a known vendor path.
function nativeTarget(layout: AppLayout, adapter: ToolAdapter, record?: ToolStateRecord) {
  if (record?.boundTarget) return record.boundTarget;
  const entry = layout.managedBin(adapter.name);
  if (record?.management && adapter.name === 'agy') {
    const known = layout.vendorAgyCandidates().find(file => isOwnedNativeSymlink(entry, file));
    if (known) return known;
  }
  return adapter.resolveBin(layout) ?? undefined;
}

function checkToolLaunchers(layout: AppLayout, adapter: ToolAdapter, record?: ToolStateRecord): string[] {
  checkLayoutDirectory(layout, layout.binDir);
  const isNative = adapter.kind === 'native' && layout.platform !== 'win32';
  const expectedTarget = isNative ? nativeTarget(layout, adapter, record) : null;
  return layout.managedBinVariants(adapter.name).filter(entry =>
    assertManagedLauncher(entry, { isNative, expectedTarget }));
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

export function ensureLaunchers(ctx: AppContext, state: AppState, targets: readonly ToolAdapter[] = ADAPTERS): void {
  const active = targets.filter(a => isToolManaged(state.tools[a.name]));
  checkLaunchers(ctx, state, active);
  const { layout, platform } = ctx;
  ensureRootDirs(layout);
  platform.shims.writeCoreLaunchers();
  for (const adapter of active) {
    const status = adapter.inspect(layout, { inspectOnly: true });
    if (!status.installed || !status.healthy) continue;
    if (adapter.kind !== 'native') {
      platform.shims.writeToolLauncher(adapter);
    } else if (status.program) {
      const record = state.tools[adapter.name];
      platform.shims.bindNativeSymlink(adapter, status.program, nativeTarget(layout, adapter, record));
      if (layout.platform !== 'win32' && record.boundTarget !== status.program) {
        record.boundTarget = status.program;
        saveState(layout, state);
      }
    }
  }
}

export async function installOrUpdateTool(toolName: string, ctx: AppContext, state: AppState, opts: InstallOptions = {}): Promise<ToolActionResult> {
  const adapter = adapterByName(toolName);
  if (!adapter) throw new Error(`Unknown tool: ${toolName}`);
  checkLaunchers(ctx, state, [adapter]);
  return runInstaller(adapter, ctx, state, opts);
}

async function runInstaller(adapter: ToolAdapter, ctx: AppContext, state: AppState, opts: InstallOptions) {
  const execCtx = { ...ctx, state: opts.dryRun ? structuredClone(state) : state };
  const install = adapter.kind === 'native' ? installOrReuseNativeVendor
    : adapter.kind === 'official' ? installOrUpdateOfficialClaude : installOrUpdateNpm;
  const result = await install(adapter, execCtx, opts);
  if (!opts.dryRun) {
    const record = state.tools[adapter.name] ??= {};
    // Preserve a previous opt-out until an explicit reinstall completes.
    const completed = result.ok && !result.action.startsWith('Deferred');
    if (completed || !isToolDisabled(record)) {
      const unverified = adapter.kind === 'official' && !record.managedVersion && adapter.findVendorEntry?.(ctx.layout);
      if (unverified) delete record.management;
      else record.management = 'managed';
    }
  }
  return result;
}

export function ensureUpdateTask(ctx: AppContext, state: AppState, { intervalHours = UPDATE_INTERVAL_HOURS } = {}): SchedulerResult {
  const r = ctx.platform.scheduler.register(intervalHours);
  state.updateTask = { type: r.type, unit: r.unit || null, service: r.service || null, action: r.action, detail: r.detail, updatedAt: r.updatedAt || nowIso() };
  saveState(ctx.layout, state);
  return r;
}

/** Remove orphaned staging entries and stray atomic-write temp files while holding the update lock. */
export function cleanupStaging(layout: AppLayout): number {
  let removed = 0;
  const updateScript = path.join(layout.libDir, layout.platform === 'win32' ? 'run-update.cmd' : 'run-update.sh');
  const files = [layout.stateFile, updateScript, ...['agx', ...ADAPTERS.map(a => a.name)].flatMap(layout.managedBinVariants)];
  if (layout.platform !== 'darwin') files.push(layout.credentialFile());
  const dirs = new Set([layout.stagingDir, ...files.map(file => path.dirname(file))]);
  for (const dir of dirs) {
    checkLayoutDirectory(layout, dir);
    if (!fs.existsSync(dir)) continue;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (dir === layout.stagingDir) {
        if (!item.isDirectory() || !/^(codex|pi|opencode|agy|deploy)-[a-zA-Z0-9]{6}$/.test(item.name)) continue;
        if (!fs.lstatSync(path.join(file, '.agx-stage'), { throwIfNoEntry: false })?.isFile()) continue;
        if (fs.existsSync(path.join(file, 'previous'))) continue;
        fs.rmSync(file, { recursive: true });
      } else {
        const match = /^(.+)\.tmp-\d+-\d+$/.exec(file);
        if (!match || !files.includes(match[1]) || !(item.isFile() || item.isSymbolicLink())) continue;
        fs.unlinkSync(file);
      }
      removed++;
    }
  }
  for (const cDir of [layout.claudeVersionsDir(), path.dirname(layout.claudeVendorEntry())]) {
    if (!fs.lstatSync(cDir, { throwIfNoEntry: false })?.isDirectory()) continue;
    try { checkManagedDirectories(cDir, layout.home); } catch { continue; }
    for (const item of fs.readdirSync(cDir, { withFileTypes: true })) {
      if (!item.isDirectory() || item.isSymbolicLink()) continue;
      const file = path.join(cDir, item.name);
      if (/^\.agx-(?:download|claude)-[a-zA-Z0-9]{6}$/.test(item.name) &&
          fs.lstatSync(path.join(file, '.agx-stage'), { throwIfNoEntry: false })?.isFile()) {
        fs.rmSync(file, { recursive: true });
        removed++;
      } else if (/^\.agx-previous-[a-zA-Z0-9]{6}$/.test(item.name) && !fs.readdirSync(file).length) {
        fs.rmdirSync(file);
        removed++;
      }
    }
  }
  return removed;
}

export async function runInstallers(ctx: AppContext, state: AppState, adapters: ToolAdapter[], opts: InstallOptions) {
  checkLaunchers(ctx, state, adapters);
  const run = (adapter: ToolAdapter) => runInstaller(adapter, ctx, state, opts);
  if (opts.dryRun) return Promise.all(adapters.map(run));
  ensureRootDirs(ctx.layout);
  cleanupStaging(ctx.layout);
  const results: ToolActionResult[] = [];
  for (const adapter of adapters) {
    results.push(await run(adapter));
    saveState(ctx.layout, state);
  }
  ensureLaunchers(ctx, state, adapters);
  return results;
}

export async function deployAll(ctx: AppContext, state: AppState, opts: InstallOptions = {}) {
  const enabled = ADAPTERS.filter(a => !isToolDisabled(state.tools[a.name]));
  const results = await runInstallers(ctx, state, enabled, opts);
  if (!opts.dryRun) ctx.platform.profile.ensurePath();
  const task: SchedulerResult = (opts.noSchedule || opts.dryRun)
    ? { ok: true, type: 'skipped', action: 'Skipped', detail: opts.dryRun ? 'Dry run — schedule unchanged' : 'Skipped by --no-schedule' }
    : ensureUpdateTask(ctx, state, { intervalHours: state.updateIntervalHours || UPDATE_INTERVAL_HOURS });
  if (!opts.dryRun) saveState(ctx.layout, state);
  return { results, task, state };
}

export async function updateTools(ctx: AppContext, toolNames: string[] = [], opts: InstallOptions = {}) {
  const state = loadState(ctx.layout);
  const targets = toolNames.length ? toolNames : ADAPTERS.map((a) => a.name);
  const skipped: ToolActionResult[] = [];
  const active: ToolAdapter[] = [];
  for (const name of targets) {
    const adapter = adapterByName(name);
    const rec = state.tools?.[name];
    if (!adapter || !isToolManaged(rec) || adapter.kind === 'native') {
      const detail = rec?.management === 'removing' ? `Removal pending. Retry agx remove ${name}`
        : !isToolManaged(rec) ? 'Not managed. Use agx install to opt in.' : 'Vendor managed';
      if (toolNames.length) skipped.push({ tool: name, action: 'Skipped', ok: true, detail });
    } else {
      active.push(adapter);
    }
  }
  const results = await runInstallers(ctx, state, active, opts);
  if (!opts.dryRun && !toolNames.length) {
    for (const adapter of ADAPTERS) {
      if (adapter.kind === 'native' && isToolManaged(state.tools[adapter.name])) {
        try { ensureLaunchers(ctx, state, [adapter]); }
        catch (err) { appendLog(ctx.layout, `${adapter.name} launcher refresh skipped: ${sanitizeDetail((err as Error).message)}`); }
      }
    }
  }
  return { results: [...skipped, ...results], state };
}

export function removeTool(ctx: AppContext, toolName: string, { dryRun = false } = {}) {
  const adapter = adapterByName(toolName);
  if (!adapter) throw new Error(`Unknown tool: ${toolName}`);
  const { layout, platform } = ctx;
  const state = loadState(layout);
  const nativePath = adapter.findVendorEntry?.(layout) || null;
  const prev = state.tools[toolName];
  const ownedEntries = checkToolLaunchers(layout, adapter, prev);
  const pkg = adapter.legacyPkg || adapter.pkg || null;
  const prefix = pkg && inspectManagedPrefix(layout, adapter.name, pkg);
  if (dryRun) {
    const actions = [
      prefix && prefix.installed && `would uninstall npm package ${pkg}`,
      ownedEntries.length && `would remove launcher ${ownedEntries.join(', ')}`,
      nativePath && `would keep native installation at ${nativePath}`,
      'would mark tool disabled and preserve user data',
    ].filter(Boolean).join(', ');
    return { tool: adapter.name, action: 'Would remove', vendorKept: Boolean(nativePath), detail: actions };
  }
  // Commit the opt-out first. An interrupted uninstall must never trigger a repair.
  state.tools[toolName] = {
    ...prev, management: 'removing',
    lastResult: 'Removal pending', lastUpdateAt: nowIso(),
  };
  saveState(layout, state);
  const removed = pkg ? uninstallManagedNpmPackage(layout, platform, adapter.name, pkg) : false;
  for (const entry of checkToolLaunchers(layout, adapter, prev)) fs.unlinkSync(entry);
  const detail = [removed && `npm uninstalled ${pkg}`, ownedEntries.length && 'removed the managed launcher', nativePath && `native installation retained at ${nativePath}`, 'user data preserved'].filter(Boolean).join(', ');
  const result = { tool: adapter.name, action: removed ? 'Uninstalled' : ownedEntries.length ? 'Unbound' : 'Not managed', vendorKept: Boolean(nativePath), detail };
  const keptOwnership = prev?.managedVersion
    ? {
        managedVersion: prev.managedVersion,
        ...(prev.reusedRelease ? { reusedRelease: true } : {}),
        ...(prev.managedSha256 ? { managedSha256: prev.managedSha256 } : {}),
      }
    : {};
  state.tools[toolName] = {
    ...keptOwnership,
    ...(prev?.pendingCleanup?.length ? { pendingCleanup: prev.pendingCleanup } : {}),
    management: 'disabled',
    ...(result.vendorKept && prev?.version ? { version: prev.version } : {}),
    lastResult: result.action,
    lastUpdateAt: nowIso(),
  };
  saveState(layout, state);
  appendLog(layout, `${toolName}: ${result.action} (${result.detail})`);
  return result;
}

export function modelStatusForTool(toolName: string, state?: Partial<AppState> | null, hasKey?: boolean): string {
  if (toolName === 'agy') return 'Uses vendor authentication. Run agy login to sign in.';
  const provider = providerById(state?.provider);
  if (!provider || !provider.requiresCredential) return 'No managed provider configured (pure CLI management mode).';
  const model = state?.defaultModel || provider.defaultModel || DEFAULT_MODEL;
  const effort = state?.reasoningEffort || provider.defaultEffort || DEFAULT_EFFORT;
  if (hasKey === false) return `Unverified (configured: ${model} / ${effort}, ${provider.title} key unavailable)`;
  const saved = state?.tools?.[toolName]?.verification;
  const v = saved?.provider === provider.id && saved.configuredModel === model &&
    saved.configuredEffort === effort ? saved : null;
  if (v?.status === 'passed') {
    const describe = (field: string, reported: string | null, configured: string) =>
      reported ? `reported ${field}: ${reported}` : `configured ${field}: ${configured}`;
    const status = hasKey ? 'Connected' : 'Last check passed';
    return `${status} (${describe('model', v.model, model)}, ${describe('effort', v.effort, effort)})`;
  }
  if (v?.status === 'failed') return `${hasKey ? 'Failed' : 'Last check failed'}: ${v.detail || 'unknown error'} (configured: ${model} / ${effort})`;
  const reason = hasKey ? 'no model test recorded' : 'credential not checked';
  return `Unverified (configured: ${model} / ${effort}, ${reason})`;
}

export async function verifyOneTool(adapter: ToolAdapter, ctx: AppContext, opts: { args?: string[]; timeout?: number } = {}): Promise<VerifyResult> {
  if (!adapter.createVerifyPlan || !adapter.parseVerifyOutput) return { tool: adapter.name, ok: false, detail: 'No verification command available' };
  const plan = adapter.createVerifyPlan(ctx.layout);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-model-test-'));
  try {
    const r = await execAsync(ctx.layout.managedBin(adapter.name), opts.args || plan.args, { cwd, env: { ...cleanSecretEnv(ctx.layout.env), AGX_VERIFY_NO_TOOLS: '1' }, timeout: opts.timeout ?? 120_000 });
    const parsed = adapter.parseVerifyOutput(r.stdout);
    const combined = sanitizeDetail(`${r.stderr || ''}\n${r.stdout || ''}`);
    if (!r.ok || !parsed.ok) return { tool: adapter.name, ok: false, detail: (parsed.ok ? r.error : parsed.detail) || combined.slice(0, 300) || 'No valid response' };
    return { tool: adapter.name, ok: true, model: parsed.model || null, effort: parsed.effort || null, detail: `Response: ${sanitizeDetail(parsed.text || 'OK').slice(0, 100)}` };
  } finally {
    try { plan.cleanup?.(); } catch { /* ignore */ }
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function verifyAllTools(ctx: AppContext, state: AppState): Promise<VerifyResult[]> {
  const results: VerifyResult[] = [];
  for (const adapter of ADAPTERS) {
    if (adapter.kind === 'native' || isToolDisabled(state.tools[adapter.name])) continue;
    const r = await verifyOneTool(adapter, ctx);
    results.push(r);
    state.tools[adapter.name] = {
      ...(state.tools[adapter.name] || {}),
      verification: {
        provider: state.provider, configuredModel: state.defaultModel, configuredEffort: state.reasoningEffort,
        status: r.ok ? 'passed' : 'failed', model: r.ok ? (r.model ?? null) : null,
        effort: r.ok ? (r.effort ?? null) : null, detail: r.ok ? 'Connected' : 'CLI connectivity test failed', at: nowIso(),
      },
    };
    saveState(ctx.layout, state);
  }
  return results;
}

const annotate = (e: PathEntry) =>
  e.unknown && !e.note ? 'unknown' : `[${[pathStatusText(e), e.source && `source: ${e.source}`, e.note].filter(Boolean).join('; ')}]`;

export function buildInfo(ctx: AppContext, toolName: string, opts: { state?: Partial<AppState>; cwd?: string } = {}) {
  const adapter = adapterByName(toolName);
  if (!adapter) return null;
  const { layout } = ctx;
  const state = opts.state || { tools: {} };
  const status = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: state.tools?.[adapter.name]?.version });
  const managedEntry = layout.managedBin(adapter.name);
  const st = statPath(managedEntry);
  const removalPending = state.tools?.[adapter.name]?.management === 'removing';
  const updater = removalPending ? `Removal pending. Retry agx remove ${adapter.name}`
    : isToolDisabled(state.tools?.[adapter.name]) ? 'Disabled'
    : adapter.kind === 'native' ? `Vendor managed (${adapter.name} update / automatic updates)`
    : !isToolManaged(state.tools?.[adapter.name]) ? 'Not managed'
    : state.updateTask?.detail || 'No schedule recorded';
  return {
    tool: adapter.name, name: adapter.title, version: status.version, installed: status.installed,
    managed: isToolManaged(state.tools?.[adapter.name]), healthy: status.healthy, bound: status.bound, source: status.source, updater, managedEntry, removalPending,
    managedEntryStatus: st.exists ? (st.symlink ? `link -> ${st.symlink}` : 'file') : 'missing',
    program: status.program || adapter.fallbackProgram?.(layout) || null,
    installDir: adapter.installDir(layout),
    paths: adapter.describePaths(layout, opts.cwd || process.cwd()),
    conflicts: findConflictEntries(adapter, layout).map((c) => ({ path: c.path, realPath: c.realPath, isSymlink: c.isSymlink })),
    login: adapter.loginNote || null,
    notes: adapter.notes(layout),
  };
}

export function renderInfo(info: NonNullable<ReturnType<typeof buildInfo>>): string {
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
    ...info.notes.map((n) => `  Note           ${n}`),
    ...(info.conflicts.length ? [`  PATH conflict  ${info.conflicts.map((c) => c.path).join(', ')}`] : []),
  ];
  const cats = [...new Set(info.paths.map((e) => e.category))];
  for (const cat of cats) {
    lines.push(`  ${cat}`);
    for (const e of info.paths.filter((x) => x.category === cat)) lines.push(`    ${e.label.padEnd(10)} ${e.path || 'unknown'}  ${annotate(e)}`);
  }
  return lines.join('\n');
}

export function buildList(ctx: AppContext, opts: { state?: Partial<AppState>; paths?: boolean; cwd?: string } = {}) {
  const { layout } = ctx;
  const state = opts.state || { tools: {} };
  return ADAPTERS.map((adapter) => {
    const st = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: state.tools?.[adapter.name]?.version });
    const conflicts = findConflictEntries(adapter, layout);
    const ts = state.tools?.[adapter.name] || {};
    let status = adapter.kind !== 'npm'
      ? (!st.installed ? 'Not installed' : !st.bound ? 'Installed (unbound)' : st.healthy ? 'Installed' : 'Installed (unhealthy)')
      : (!st.installed ? 'Not installed' : st.healthy ? 'Installed' : 'Installed (unhealthy)');
    if (ts.management === 'removing') status = 'Removal pending';
    else if (isToolDisabled(ts)) status = st.installed ? 'Unbound' : 'Removed';
    if (conflicts.length) status += ' (PATH conflict)';
    const lastResult = adapter.kind === 'native' && !isToolDisabled(ts) ? 'Vendor updates'
      : ts.lastUpdateAt && ts.lastResult ? `${ts.lastResult} (${ts.lastUpdateAt})` : ts.lastResult || 'Not checked';
    return {
      tool: adapter.name, name: adapter.title, version: st.installed ? st.version : null, status,
      removalPending: ts.management === 'removing', managed: isToolManaged(ts), installed: st.installed, healthy: st.healthy, lastResult, conflicts: conflicts.map((c) => c.path),
      ...(opts.paths ? {
        paths: adapter.describePaths(layout, opts.cwd || process.cwd()).map((e) => ({
          category: e.category, label: e.label, path: e.path, source: e.source, exists: e.exists,
          symlink: e.symlink, broken: e.broken, unknown: e.unknown, note: e.note, status: pathStatusText(e),
        })),
      } : {}),
    };
  });
}

export function renderList(items: ReturnType<typeof buildList>, { paths = false } = {}): string {
  const lines = ['Tool      Version       Status                   Last update'];
  for (const item of items) {
    lines.push(`${item.tool.padEnd(9)} ${(item.version || 'unknown').padEnd(13)} ${item.status.padEnd(24)} ${item.lastResult}`);
    if (paths && item.paths) {
      for (const p of item.paths) {
        lines.push(`    ${p.category} / ${p.label}: ${p.unknown ? 'unknown' : p.path || 'unknown'} [${p.unknown ? 'unknown' : p.status}; source: ${p.source}]${p.symlink ? ` -> ${p.symlink}` : ''}`);
      }
    }
  }
  return lines.join('\n');
}

export function buildDoctor(ctx: AppContext, state?: Partial<AppState> | null) {
  const { layout, platform } = ctx;
  const tools = buildList(ctx, { state: state || { tools: {} } });
  return {
    platform: layout.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    managedRoot: layout.managedRoot,
    binDir: layout.binDir,
    binOnPath: (layout.env.PATH || '').split(path.delimiter).includes(layout.binDir),
    capabilities: platform.capabilities,
    provider: providerById(state?.provider)?.id || null,
    credentials: platform.credentials.status(),
    scheduler: state?.updateTask || null,
    logFile: readLogPath(layout),
    activeLock: fs.existsSync(path.join(layout.lockDir, 'update.lock.d')) || fs.existsSync(path.join(layout.lockDir, 'update.lock')),
    stagingCount: fs.existsSync(layout.stagingDir) ? fs.readdirSync(layout.stagingDir).length : 0,
    backupCount: fs.existsSync(layout.backupsDir) ? fs.readdirSync(layout.backupsDir).length : 0,
    conflicts: tools.filter((t) => t.conflicts.length > 0).map((t) => ({ tool: t.tool, paths: t.conflicts })),
  };
}

export function renderDoctor(r: ReturnType<typeof buildDoctor>): string {
  return [
    `Platform       ${r.platform} (${r.arch})`,
    `Node.js        v${r.nodeVersion}`,
    `Managed root   ${r.managedRoot}`,
    `Bin on PATH    ${r.binOnPath ? 'yes' : `no (add ${r.binDir})`}`,
    `Capabilities   manage=${r.capabilities.manage}, credentials=${r.capabilities.credentials}, schedule=${r.capabilities.schedule}`,
    `Provider       ${r.provider || 'none'}`,
    `Credentials    ${r.credentials.available ? `available (${r.credentials.backend})` : `unavailable — ${r.credentials.detail}`}`,
    `Scheduler      ${r.scheduler?.detail || 'Not registered'}`,
    `Active lock    ${r.activeLock ? 'yes' : 'no'}`,
    `Staging items  ${r.stagingCount}`,
    `Backups        ${r.backupCount}`,
    `Log file       ${r.logFile}`,
    ...(r.conflicts.length ? ['PATH conflicts:', ...r.conflicts.map((c) => `  ${c.tool}: ${c.paths.join(', ')}`)] : []),
  ].join('\n');
}
