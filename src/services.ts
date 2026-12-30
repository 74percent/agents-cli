import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AppContext, AppLayout, AppState, InstallOptions, PathEntry,
  PlatformDriver, SchedulerResult, ToolActionResult, ToolAdapter,
} from './core/contracts.js';

interface VerifyResult {
  tool: string;
  ok: boolean;
  detail: string;
  model?: string | null;
  effort?: string | null;
}
import { DEFAULT_EFFORT, DEFAULT_MODEL, UPDATE_INTERVAL_HOURS, createLayout, type LayoutOptions } from './core/paths.js';
import { appendLog, ensureRootDirs, loadState, readLogPath, saveState } from './core/state.js';
import {
  assertManagedLauncher, checkLayoutDirectory, cleanSecretEnv, execAsync, inspectManagedPrefix,
  nowIso, pathStatusText, sanitizeDetail, statPath,
} from './core/system.js';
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

export function ensureLaunchers(ctx: AppContext, state: AppState): void {
  const { layout, platform } = ctx;
  ensureRootDirs(layout);
  platform.shims.writeCoreLaunchers();
  for (const adapter of ADAPTERS) {
    const rec = state.tools?.[adapter.name];
    if (!rec?.installed || rec.disabled) continue;
    const status = adapter.inspect(layout, { inspectOnly: true });
    if (adapter.kind === 'native') {
      const target = status.installed ? adapter.resolveBin(layout) : null;
      if (target) platform.shims.bindNativeSymlink(adapter, target);
    } else if (status.installed && status.healthy) {
      platform.shims.writeToolLauncher(adapter);
    }
  }
}

export async function installOrUpdateTool(toolName: string, ctx: AppContext, state: AppState, opts: InstallOptions = {}): Promise<ToolActionResult> {
  const adapter = adapterByName(toolName);
  if (!adapter) throw new Error(`Unknown tool: ${toolName}`);
  const execCtx = { ...ctx, state };
  if (adapter.kind === 'native') return installOrReuseNativeVendor(adapter, execCtx, opts);
  if (adapter.kind === 'official') return installOrUpdateOfficialClaude(adapter, execCtx, opts);
  return installOrUpdateNpm(adapter, execCtx, opts);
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
  // Deployment owns deploy-* and deploy.* directories, including rollback copies.
  const dirs = [layout.stagingDir, layout.managedRoot, layout.binDir, layout.credsDir];
  for (const dir of dirs) checkLayoutDirectory(layout, dir);
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = item.name;
      const file = path.join(dir, name);
      if (dir === layout.stagingDir) {
        if (!item.isDirectory() || item.isSymbolicLink()) continue;
        if (!/^(?:(?:codex|pi|opencode|claude)-v?\d+\.\d+\.\d+(?:\+[\w.-]+)?-\d{13}-\d+|agy-install-\d{13})$/.test(name)) continue;
        fs.rmSync(file, { recursive: true });
      } else {
        if (!item.isFile() && !item.isSymbolicLink()) continue;
        const match = /^(.+)\.(?:tmp|rollback)-\d+-\d+$/.exec(name);
        if (!match) continue;
        const target = path.join(dir, match[1]);
        if (target !== layout.stateFile && target !== layout.credentialFile() &&
            target !== path.join(layout.credsDir, 'deepseek.cred') &&
            !['agx', ...ADAPTERS.map(a => a.name)].some(tool => layout.managedBinVariants(tool).includes(target)) &&
            !(dir === layout.binDir && adapterByName(match[1]))) continue;
        fs.unlinkSync(file);
      }
      removed++;
    }
  }
  return removed;
}

export async function deployAll(ctx: AppContext, state: AppState, opts: InstallOptions = {}) {
  const enabled = ADAPTERS.filter((a) => !state.tools?.[a.name]?.disabled);
  let results: ToolActionResult[];
  if (opts.dryRun) {
    // Metadata-only probes are read-only, so fan them out concurrently.
    results = await Promise.all(enabled.map((a) => installOrUpdateTool(a.name, ctx, state, opts)));
  } else {
    ensureRootDirs(ctx.layout);
    cleanupStaging(ctx.layout);
    results = [];
    for (const adapter of enabled) {
      results.push(await installOrUpdateTool(adapter.name, ctx, state, opts));
      saveState(ctx.layout, state);
    }
    ensureLaunchers(ctx, state);
    ctx.platform.profile.ensurePath();
  }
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
  const active: string[] = [];
  for (const name of targets) {
    const adapter = adapterByName(name);
    const rec = state.tools?.[name];
    if (!adapter || rec?.disabled || !rec?.installed || adapter.kind === 'native') {
      if (toolNames.length) skipped.push({ tool: name, action: 'Skipped', ok: true, detail: rec?.disabled || !rec?.installed ? 'Not managed. Use agx install to opt in.' : 'Vendor managed' });
    } else {
      active.push(name);
    }
  }
  let results: ToolActionResult[];
  if (opts.dryRun) {
    results = [...skipped, ...(await Promise.all(active.map((name) => installOrUpdateTool(name, ctx, state, opts))))];
  } else {
    ensureRootDirs(ctx.layout);
    cleanupStaging(ctx.layout);
    results = [...skipped];
    for (const name of active) {
      results.push(await installOrUpdateTool(name, ctx, state, opts));
      saveState(ctx.layout, state);
    }
    ensureLaunchers(ctx, state);
    saveState(ctx.layout, state);
  }
  return { results, state };
}

export function removeTool(ctx: AppContext, toolName: string, { dryRun = false } = {}) {
  const adapter = adapterByName(toolName);
  if (!adapter) throw new Error(`Unknown tool: ${toolName}`);
  const { layout, platform } = ctx;
  const state = loadState(layout);
  checkLayoutDirectory(layout, layout.binDir);
  const nativePath = (adapter.kind === 'native' || adapter.kind === 'official') ? adapter.findVendorEntry?.(layout) || null : null;
  const ownedEntries = layout.managedBinVariants(adapter.name).filter((entry) =>
    Boolean(assertManagedLauncher(entry, { isNative: adapter.kind === 'native' && layout.platform !== 'win32', expectedTarget: nativePath })),
  );
  const pkg = adapter.legacyPkg || adapter.pkg || null;
  if (dryRun) {
    const prefix = pkg && inspectManagedPrefix(layout, adapter.name, pkg);
    const actions = [
      prefix && prefix.installed && `would uninstall npm package ${pkg}`,
      ownedEntries.length && `would remove launcher ${ownedEntries.join(', ')}`,
      nativePath && `would keep native installation at ${nativePath}`,
      'would mark tool disabled and preserve user data',
    ].filter(Boolean).join(', ');
    return { tool: adapter.name, action: 'Would remove', vendorKept: Boolean(nativePath), detail: actions };
  }
  const removed = pkg ? uninstallManagedNpmPackage(layout, platform, adapter.name, pkg) : false;
  for (const entry of ownedEntries) fs.unlinkSync(entry);
  const detail = [removed && `npm uninstalled ${pkg}`, ownedEntries.length && 'removed the managed launcher', nativePath && `native installation retained at ${nativePath}`, 'user data preserved'].filter(Boolean).join(', ');
  const result = { tool: adapter.name, action: removed ? 'Uninstalled' : ownedEntries.length ? 'Unbound' : 'Not managed', vendorKept: Boolean(nativePath), detail };
  state.tools[toolName] = { disabled: true, installed: result.vendorKept, bound: false, lastResult: result.action, lastUpdateAt: nowIso() };
  saveState(layout, state);
  appendLog(layout, `${toolName}: ${result.action} (${result.detail})`);
  return result;
}

export function modelStatusForTool(toolName: string, state?: Partial<AppState> | null, ctx: AppContext | null = null): string {
  if (toolName === 'agy') return 'Uses vendor authentication. Run agy login to sign in.';
  const provider = providerById(state?.provider);
  if (!provider || !provider.requiresCredential) return 'No managed provider configured (pure CLI management mode).';
  const model = state?.defaultModel || provider.defaultModel || DEFAULT_MODEL;
  const effort = state?.reasoningEffort || provider.defaultEffort || DEFAULT_EFFORT;
  const v = state?.tools?.[toolName]?.verification;
  if (v?.status === 'passed') return `Connected (reported model: ${v.model || 'unknown'}, reported effort: ${v.effort || 'unknown'})`;
  if (v?.status === 'failed') return `Failed: ${v.detail || 'unknown error'} (configured: ${model} / ${effort})`;
  if (!ctx) return `Unverified (configured: ${model} / ${effort}, credential not checked)`;
  let hasKey = false;
  try { hasKey = Boolean(ctx.platform.credentials.read(provider.id)); } catch { /* ignore */ }
  return `Unverified (configured: ${model} / ${effort}, reason: ${hasKey ? 'no model test recorded' : `${provider.title} key not configured`})`;
}

export async function verifyOneTool(adapter: ToolAdapter, ctx: AppContext, opts: { args?: string[]; timeout?: number } = {}): Promise<VerifyResult> {
  if (!adapter.createVerifyPlan || !adapter.parseVerifyOutput) return { tool: adapter.name, ok: false, detail: 'No verification command available' };
  const plan = adapter.createVerifyPlan(ctx.layout);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-model-test-'));
  try {
    const r = await execAsync(ctx.layout.managedBin(adapter.name), opts.args || plan.args, { cwd, env: { ...cleanSecretEnv(ctx.layout.env), AGX_VERIFY_NO_TOOLS: '1' }, timeout: opts.timeout ?? 120_000 });
    const parsed = adapter.parseVerifyOutput(r.stdout);
    const combined = sanitizeDetail(`${r.stderr || ''}\n${r.stdout || ''}`);
    if (!r.ok || !parsed.ok) return { tool: adapter.name, ok: false, detail: (parsed.ok ? r.error : parsed.detail) || combined.slice(0, 300) || 'No valid response', model: DEFAULT_MODEL, effort: r.ok ? null : DEFAULT_EFFORT };
    return { tool: adapter.name, ok: true, model: parsed.model || null, effort: parsed.effort || null, detail: `Response: ${sanitizeDetail(parsed.text || 'OK').slice(0, 100)}` };
  } finally {
    try { plan.cleanup?.(); } catch { /* ignore */ }
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function verifyAllTools(ctx: AppContext, state: AppState): Promise<VerifyResult[]> {
  const results: VerifyResult[] = [];
  for (const adapter of ADAPTERS) {
    if (adapter.kind === 'native' || state.tools?.[adapter.name]?.disabled) continue;
    const r = await verifyOneTool(adapter, ctx);
    results.push(r);
    state.tools[adapter.name] = {
      ...(state.tools[adapter.name] || {}),
      verification: { status: r.ok ? 'passed' : 'failed', model: r.ok ? (r.model ?? null) : null, effort: r.ok ? (r.effort ?? null) : null, detail: r.ok ? 'Connected' : 'CLI connectivity test failed', at: nowIso() },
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
  const updater = state.tools?.[adapter.name]?.disabled ? 'Disabled'
    : adapter.kind === 'native' ? `Vendor managed (${adapter.name} update / automatic updates)`
    : !state.tools?.[adapter.name]?.installed ? 'Not managed'
    : state.updateTask?.detail || 'No schedule recorded';
  return {
    tool: adapter.name, name: adapter.title, version: status.version, installed: status.installed,
    healthy: status.healthy, bound: status.bound, source: status.source, updater, managedEntry,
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
    if (ts.disabled) status = st.installed ? 'Unbound' : 'Removed';
    if (conflicts.length) status += ' (PATH conflict)';
    const lastResult = adapter.kind === 'native' && !ts.disabled ? 'Vendor updates'
      : ts.lastUpdateAt && ts.lastResult ? `${ts.lastResult} (${ts.lastUpdateAt})` : ts.lastResult || 'Not checked';
    return {
      tool: adapter.name, name: adapter.title, version: st.installed ? st.version : null, status,
      installed: st.installed, healthy: st.healthy, lastResult, conflicts: conflicts.map((c) => c.path),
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
