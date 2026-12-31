import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AppContext,
  AppLayout,
  AppState,
  InstallOptions,
  PathEntry,
  PlatformDriver,
  Progress,
  ProviderProfile,
  SchedulerResult,
  ToolActionResult,
  ToolAdapter,
  ToolStateRecord,
} from './core/contracts.js';
import {
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  UPDATE_INTERVAL_HOURS,
  createLayout,
  type LayoutOptions,
} from './core/paths.js';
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
  cleanSecretEnv,
  execAsync,
  inspectManagedPrefix,
  nowIso,
  pathEntries,
  pathKey,
  pathStatusText,
  sanitizeDetail,
  statPath,
  sweepStages,
} from './core/system.js';
import { withLock } from './core/lock.js';
import { createPlatform } from './platform/index.js';
import { ADAPTERS, adapterByName, inspectCommandPath } from './adapters/index.js';
import { probeLauncher, checkPath, summarize, type Acceptance } from './acceptance.js';
import { createRecovery } from './recovery.js';
import { providerById } from './providers.js';
import { installOrUpdateNpm, uninstallManagedNpmPackage } from './installers/npm.js';

import { migrateCopies, npmPrefixes } from './installers/migrate.js';
import { agyRemovalFiles, installOrReuseNativeVendor } from './installers/native.js';

interface VerifyResult {
  tool: string;
  ok: boolean;
  detail: string;
  model?: string | null;
  effort?: string | null;
}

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
  ctx: AppContext,
  providerId: string,
  key: string,
  validation: NonNullable<AppState['keyValidation']>,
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
  const previousVersion = state.tools[adapter.name]?.version;
  const result = await install(adapter, execCtx, opts);
  if (!opts.dryRun) {
    const record = (state.tools[adapter.name] ??= {});
    const completed = installationCompleted(result);
    const replaced = result.outcome === 'installed';
    if (
      record.verification &&
      (replaced ||
        previousVersion !== record.version ||
        (!completed && !inspectTool(ctx.layout, adapter, record).healthy))
    ) {
      delete record.verification;
    }
    if (completed) record.management = 'managed';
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
  if (layout.platform !== 'darwin') files.push(layout.credentialFile());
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
  const recover = createRecovery(ctx, state, opts);
  const report: Progress | undefined =
    progress && ((message, ...bytes) => progress(`[${results.length + 1}/${adapters.length}] ${message}`, ...bytes));
  for (const adapter of adapters) {
    report?.(`Checking ${adapter.title}`);
    // Publish a verified native version only after the launcher and state are both in place.
    const pending = adapter.kind === 'native' ? structuredClone(state) : state;
    const result = await runInstaller(adapter, ctx, pending, { ...opts, recover, progress: report });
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
      let finalError: unknown = err;
      let retried = false;
      let ownershipOrVersionFailed = false;
      try {
        checkLaunchers(ctx, state, [adapter]);
        const current = inspectTool(ctx.layout, adapter);
        if (!current.healthy || current.version !== result.version) {
          ownershipOrVersionFailed = true;
        } else {
          try {
            write();
            if (inspectTool(ctx.layout, adapter).bound) retried = true;
            else ownershipOrVersionFailed = true;
          } catch (retryErr) {
            finalError = retryErr;
          }
        }
      } catch {
        ownershipOrVersionFailed = true;
      }
      if (retried) continue;
      const finalCode = (finalError as NodeJS.ErrnoException)?.code;
      const finalTransient = typeof finalCode === 'string' && transientCodes.includes(finalCode);
      if (finalTransient && !ownershipOrVersionFailed) await recover?.(adapter, 'launcher-write');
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
        delete record.verification;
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
    r =>
      r.ok &&
      (r.outcome === 'installed' || r.outcome === 'reused' || (opts.dryRun && r.outcome === 'preview')) &&
      adapterByName(r.tool)?.kind === 'npm',
  );
  if (!eligible.length || opts.scheduled) return;
  opts.progress?.('Checking previous installations');
  const prefixes = npmPrefixes(ctx.layout);
  for (const result of eligible) {
    const adapter = adapterByName(result.tool)!;
    const notes = migrateCopies(ctx, adapter, result, prefixes, Boolean(opts.dryRun));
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
  for (const name of targets) {
    const adapter = adapterByName(name);
    const rec = state.tools?.[name];
    if (!adapter || !isToolManaged(rec) || adapter.kind === 'native') {
      const detail =
        rec?.management === 'removing'
          ? `Removal pending. Retry agx remove ${name}`
          : !isToolManaged(rec)
            ? 'Not managed. Use agx install to opt in.'
            : 'Vendor managed';
      if (toolNames.length) skipped.push({ tool: name, outcome: 'skipped', action: 'Skipped', ok: true, detail });
    } else {
      active.push(adapter);
    }
  }
  const results = await runInstallers(ctx, state, active, opts);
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

function modelCheck(name: string, state: Partial<AppState> | null | undefined, provider: ProviderProfile) {
  const model = state?.defaultModel || provider.defaultModel || DEFAULT_MODEL;
  const effort = state?.reasoningEffort || provider.defaultEffort || DEFAULT_EFFORT;
  const saved = state?.tools?.[name]?.verification;
  const verification =
    saved?.provider === provider.id && saved.configuredModel === model && saved.configuredEffort === effort
      ? saved
      : null;
  return { model, effort, verification };
}

export function modelStatusForTool(toolName: string, state?: Partial<AppState> | null, hasKey?: boolean): string {
  if (toolName === 'agy') return 'Uses vendor authentication. Run agy login to sign in.';
  const provider = providerById(state?.provider);
  if (!provider || !provider.requiresCredential) return 'No managed provider configured (pure CLI management mode).';
  const { model, effort, verification: v } = modelCheck(toolName, state, provider);
  if (hasKey === false) return `Unverified (configured: ${model} / ${effort}, ${provider.title} key unavailable)`;
  if (v?.status === 'passed') {
    const describe = (field: string, reported: string | null, configured: string) =>
      reported ? `reported ${field}: ${reported}` : `configured ${field}: ${configured}`;
    const status = hasKey ? 'Connected' : 'Last check passed';
    return `${status} (${describe('model', v.model, model)}, ${describe('effort', v.effort, effort)})`;
  }
  if (v?.status === 'failed')
    return `${hasKey ? 'Failed' : 'Last check failed'}: ${v.detail || 'unknown error'} (configured: ${model} / ${effort})`;
  const reason = hasKey ? 'no model test recorded' : 'credential not checked';
  return `Unverified (configured: ${model} / ${effort}, ${reason})`;
}

export async function verifyOneTool(
  adapter: ToolAdapter,
  ctx: AppContext,
  opts: { args?: string[]; timeout?: number } = {},
): Promise<VerifyResult> {
  if (!adapter.createVerifyPlan || !adapter.parseVerifyOutput)
    return { tool: adapter.name, ok: false, detail: 'No verification command available' };
  const plan = adapter.createVerifyPlan(ctx.layout);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-model-test-'));
  try {
    const r = await execAsync(ctx.layout.managedBin(adapter.name), opts.args || plan.args, {
      cwd,
      env: {
        ...cleanSecretEnv(ctx.layout.env),
        HOME: ctx.layout.home,
        USERPROFILE: ctx.layout.home,
        AGX_VERIFY_NO_TOOLS: '1',
      },
      timeout: opts.timeout ?? 120_000,
    });
    const parsed = adapter.parseVerifyOutput(r.stdout);
    const combined = sanitizeDetail(`${r.stderr || ''}\n${r.stdout || ''}`);
    if (!r.ok || !parsed.ok)
      return {
        tool: adapter.name,
        ok: false,
        detail: (parsed.ok ? r.error : parsed.detail) || combined.slice(0, 300) || 'No valid response',
      };
    return {
      tool: adapter.name,
      ok: true,
      model: parsed.model || null,
      effort: parsed.effort || null,
      detail: `Response: ${sanitizeDetail(parsed.text || 'OK').slice(0, 100)}`,
    };
  } finally {
    try {
      plan.cleanup?.();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export async function verifyInstalledTools(
  ctx: AppContext,
  state: AppState,
  installs: ToolActionResult[],
  progress?: Progress,
): Promise<VerifyResult[]> {
  const results: VerifyResult[] = [];
  const provider = providerById(state.provider);
  if (!provider?.requiresCredential) return results;
  const targets = ADAPTERS.filter(a => {
    if (a.kind === 'native' || !isToolManaged(state.tools[a.name])) return false;
    if (!installs.some(r => r.tool === a.name && installationCompleted(r))) return false;
    if (modelCheck(a.name, state, provider).verification?.status === 'passed') return false;
    const status = inspectTool(ctx.layout, a, state.tools[a.name]);
    return status.healthy && status.bound;
  });
  for (const adapter of targets) {
    progress?.(
      `[${results.length + 1}/${targets.length}] Checking ${provider.title} connectivity with ${adapter.title}`,
    );
    const r: VerifyResult = await verifyOneTool(adapter, ctx).catch(() => ({
      tool: adapter.name,
      ok: false,
      detail: 'CLI connectivity test failed',
    }));
    results.push(r);
    state.tools[adapter.name] = {
      ...(state.tools[adapter.name] || {}),
      verification: {
        provider: state.provider,
        configuredModel: state.defaultModel,
        configuredEffort: state.reasoningEffort,
        status: r.ok ? 'passed' : 'failed',
        model: r.ok ? (r.model ?? null) : null,
        effort: r.ok ? (r.effort ?? null) : null,
        detail: r.ok ? 'Connected' : 'CLI connectivity test failed',
        at: nowIso(),
      },
    };
    saveState(ctx.layout, state);
  }
  return results;
}

export async function acceptInstallation(
  ctx: AppContext,
  state: AppState,
  results: ToolActionResult[],
  progress?: Progress,
  originalPath?: string,
) {
  const eligible = results.filter(r => r.runtime?.runtime === 'OK' && adapterByName(r.tool)?.kind === 'npm');
  const provider = providerById(state.provider);
  let credentials: Acceptance['model'] = 'Not checked';
  if (eligible.length && provider?.requiresCredential) {
    try {
      credentials = ctx.platform.credentials.read(provider.id)?.key ? 'Cached' : 'No key';
    } catch {
      credentials = 'Unavailable';
    }
  }
  const checks = credentials === 'Cached' ? await verifyInstalledTools(ctx, state, eligible, progress) : [];
  const rows = results.map((r): Acceptance => {
    checkPath(ctx.layout, r, originalPath);
    const runtime = r.runtime ?? { tool: r.tool, version: r.version || null, runtime: 'Skipped', path: 'Missing' };
    const check = checks.find(c => c.tool === r.tool);
    const model =
      runtime.runtime !== 'OK'
        ? 'Not checked'
        : adapterByName(r.tool)?.kind === 'native'
          ? 'Login required'
          : check
            ? check.ok
              ? 'Connected'
              : 'Failed'
            : credentials === 'Cached' && modelCheck(r.tool, state, provider!).verification?.status !== 'passed'
              ? 'Unavailable'
              : credentials;
    return { ...runtime, model };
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
        ? `Vendor managed (${adapter.name} update / automatic updates)`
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
    provider: providerById(state?.provider)?.id || null,
    credentials: platform.credentials.status(),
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
    `Capabilities   manage=${r.capabilities.manage}, credentials=${r.capabilities.credentials}, schedule=${r.capabilities.schedule}`,
    `Provider       ${r.provider || 'none'}`,
    `Credentials    ${r.credentials.available ? `available (${r.credentials.backend})` : `unavailable — ${r.credentials.detail}`}`,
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
