import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, AppState, ToolStateRecord } from './contracts.js';
import { DEFAULT_EFFORT, DEFAULT_MODEL, DEFAULT_PROVIDER, UPDATE_INTERVAL_HOURS } from './paths.js';
import { checkLayoutDirectory, nowIso, safeRm, writeFileAtomic } from './system.js';

export const MAX_LOG_BYTES = 5 * 1024 * 1024;
export const MAX_LOG_FILES = 3;

export function ensureRootDirs(layout: AppLayout): void {
  const privateDirs = [layout.managedRoot, layout.stagingDir, layout.logsDir];
  const publicDirs = [layout.binDir, layout.libDir, layout.appsDir];
  checkLayoutDirectory(layout, layout.backupsDir);
  checkLayoutDirectory(layout, layout.credsDir);
  const dirs = [...privateDirs, ...publicDirs];
  for (const dir of dirs) checkLayoutDirectory(layout, dir);
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  for (const dir of privateDirs) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* ignore */
    }
  }
  try {
    fs.chmodSync(layout.appsDir, 0o755);
  } catch {
    /* ignore */
  }
}

export function createInitialState(): AppState {
  return {
    provider: DEFAULT_PROVIDER,
    defaultModel: DEFAULT_MODEL,
    reasoningEffort: DEFAULT_EFFORT,
    updateIntervalHours: UPDATE_INTERVAL_HOURS,
    tools: {},
    updateTask: null,
    keyValidation: null,
    createdAt: nowIso(),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
const oneOf = (value: unknown, allowed: readonly string[]) => typeof value === 'string' && allowed.includes(value);

function validVerification(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isObject(value)) return false;
  if (value.status !== undefined && !oneOf(value.status, ['passed', 'failed'])) return false;
  return (
    optionalString(value.provider) &&
    optionalString(value.configuredModel) &&
    optionalString(value.configuredEffort) &&
    optionalString(value.detail) &&
    optionalString(value.at) &&
    (value.model === undefined || value.model === null || typeof value.model === 'string') &&
    (value.effort === undefined || value.effort === null || typeof value.effort === 'string')
  );
}

function validToolRecord(value: unknown): value is ToolStateRecord {
  if (!isObject(value)) return false;
  if (value.management !== undefined && !oneOf(value.management, ['managed', 'disabled', 'removing'])) return false;
  return (
    (value.boundTarget === undefined || typeof value.boundTarget === 'string') &&
    (value.version === undefined || value.version === null || typeof value.version === 'string') &&
    (value.managedSha256 === undefined || value.managedSha256 === null || typeof value.managedSha256 === 'string') &&
    optionalString(value.lastResult) &&
    optionalString(value.lastUpdateAt) &&
    validVerification(value.verification)
  );
}

function validState(value: unknown): value is AppState {
  if (!isObject(value)) return false;
  return (
    oneOf(value.provider, ['deepseek', 'none']) &&
    typeof value.defaultModel === 'string' &&
    Boolean(value.defaultModel.trim()) &&
    typeof value.reasoningEffort === 'string' &&
    Boolean(value.reasoningEffort.trim()) &&
    typeof value.updateIntervalHours === 'number' &&
    Number.isFinite(value.updateIntervalHours) &&
    value.updateIntervalHours >= 1 &&
    (value.aiRecovery === undefined || typeof value.aiRecovery === 'boolean') &&
    (value.updateTask === null || value.updateTask === undefined || isObject(value.updateTask)) &&
    (value.keyValidation === null || value.keyValidation === undefined || isObject(value.keyValidation)) &&
    isObject(value.tools) &&
    Object.values(value.tools).every(validToolRecord)
  );
}

export function loadState(layout: AppLayout): AppState {
  try {
    const state = JSON.parse(fs.readFileSync(layout.stateFile, 'utf8')) as unknown;
    if (!validState(state)) throw new Error('Invalid enrollment');
    return state;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT')
      throw new Error(`Cannot load ${layout.stateFile}. Check or restore the file before retrying.`);
    return createInitialState();
  }
}

export function saveState(layout: AppLayout, state: AppState): void {
  ensureRootDirs(layout);
  writeFileAtomic(layout.stateFile, JSON.stringify(state, null, 2) + '\n', 0o600);
}

export function isToolDisabled(record?: ToolStateRecord): boolean {
  return record?.management === 'disabled' || record?.management === 'removing';
}

export function isToolManaged(record?: ToolStateRecord): boolean {
  return record?.management === 'managed';
}

export function recordToolState(state: AppState, toolName: string, fields: ToolStateRecord): void {
  state.tools = state.tools || {};
  state.tools[toolName] = {
    ...(state.tools[toolName] || {}),
    ...fields,
    lastUpdateAt: fields.lastUpdateAt || nowIso(),
  };
}

export function readLogPath(layout: AppLayout): string {
  return path.join(layout.logsDir, 'update.log');
}

export function appendLog(layout: AppLayout, message: string): void {
  try {
    ensureRootDirs(layout);
    const logFile = readLogPath(layout);
    const st = fs.statSync(logFile, { throwIfNoEntry: false });
    if (st && st.size >= MAX_LOG_BYTES) {
      for (let i = MAX_LOG_FILES - 1; i >= 1; i--) {
        if (fs.existsSync(`${logFile}.${i}`)) {
          try {
            fs.renameSync(`${logFile}.${i}`, `${logFile}.${i + 1}`);
          } catch {
            /* ignore */
          }
        }
      }
      try {
        fs.renameSync(logFile, `${logFile}.1`);
      } catch {
        /* ignore */
      }
      safeRm(`${logFile}.${MAX_LOG_FILES + 1}`);
    }
    fs.appendFileSync(logFile, `[${nowIso()}] ${String(message).replace(/[\r\n]+/g, ' ')}\n`, { mode: 0o600 });
  } catch {
    /* ignore */
  }
}
