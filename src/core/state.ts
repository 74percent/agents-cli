import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, AppState, ToolStateRecord } from './contracts.js';
import { DEFAULT_EFFORT, DEFAULT_MODEL, DEFAULT_PROVIDER, UPDATE_INTERVAL_HOURS } from './paths.js';
import { checkLayoutDirectory, nowIso, safeRm, writeFileAtomic } from './system.js';

export const STATE_SCHEMA_VERSION = 3;
export const MAX_LOG_BYTES = 5 * 1024 * 1024;
export const MAX_LOG_FILES = 3;

export function ensureRootDirs(layout: AppLayout): void {
  const privateDirs = [
    layout.managedRoot,
    layout.credsDir,
    layout.backupsDir,
    layout.logsDir,
    layout.stagingDir,
    layout.lockDir,
  ];
  const publicDirs = [layout.binDir, layout.libDir, layout.assetsDir, layout.appsDir, layout.configDir];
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
    schemaVersion: STATE_SCHEMA_VERSION,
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

type LegacyRecord = ToolStateRecord & {
  managed?: boolean;
  disabled?: boolean;
  removalPending?: boolean;
  installed?: boolean;
  bound?: boolean;
};

export function migrateState(raw: Partial<AppState> & { tools: Record<string, LegacyRecord> }): AppState {
  const tools: AppState['tools'] = {};
  for (const [name, item] of Object.entries(raw.tools)) {
    const { managed, disabled, removalPending, installed, bound: _bound, ...record } = item;
    if (!record.management && (raw.schemaVersion ?? 1) < STATE_SCHEMA_VERSION) {
      if (removalPending) record.management = 'removing';
      else if (disabled) record.management = 'disabled';
      else if (managed ?? Boolean(installed || record.installedAt || record.managedVersion))
        record.management = 'managed';
    }
    tools[name] = record;
  }
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    provider: raw.provider || DEFAULT_PROVIDER,
    defaultModel: raw.defaultModel || DEFAULT_MODEL,
    reasoningEffort: raw.reasoningEffort || DEFAULT_EFFORT,
    updateIntervalHours: raw.updateIntervalHours || UPDATE_INTERVAL_HOURS,
    tools,
    updateTask: raw.updateTask ?? null,
    keyValidation: raw.keyValidation ?? null,
    createdAt: raw.createdAt,
  };
}

export function loadState(layout: AppLayout): AppState {
  try {
    const data = JSON.parse(fs.readFileSync(layout.stateFile, 'utf8')) as unknown;
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !('tools' in data) ||
      !(data as { tools: unknown }).tools ||
      typeof (data as { tools: unknown }).tools !== 'object' ||
      Array.isArray((data as { tools: unknown }).tools)
    ) {
      throw new Error('Expected a tools object');
    }
    return migrateState(data as Partial<AppState> & { tools: Record<string, ToolStateRecord> });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new Error(`Cannot load ${layout.stateFile}. Check or restore the file before retrying.`);
    }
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
