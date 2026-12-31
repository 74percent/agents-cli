import fs from 'node:fs';
import path from 'node:path';
import type {
  AppLayout,
  AppState,
  InstallOptions,
  PlatformDriver,
  ToolActionResult,
  ToolStatus,
} from '../core/contracts.js';
import { appendLog, recordToolState } from '../core/state.js';
import { checkManagedDirectories, safeRm, sanitizeDetail, UnverifiedInstallation } from '../core/system.js';

// Bind each ownership check to a snapshot taken before reading the file.
export function nativeRemoval(layout: AppLayout, file: string, owned: () => boolean) {
  const dir = path.dirname(file);
  const before = fs.lstatSync(file, { bigint: true });
  function unchanged() {
    checkManagedDirectories(dir, layout.home);
    const current = fs.lstatSync(file, { bigint: true });
    if (before.dev !== current.dev || before.ino !== current.ino || before.ctimeNs !== current.ctimeNs)
      throw new Error(`File changed during removal. Left intact: ${file}`);
  }
  function verify() {
    unchanged();
    if (!owned()) throw new UnverifiedInstallation(`Unrecognized or modified native file. Left intact: ${file}`);
    unchanged();
  }
  verify();
  return {
    file,
    unchanged,
    remove() {
      verify();
      fs.unlinkSync(file);
    },
  };
}

export function retryNotice(title: string, opts: InstallOptions, operation = 'request') {
  return (attempt: number, seconds: number) => {
    const message = `${title} ${operation} interrupted. Retrying in ${seconds}s (${attempt}/3)`;
    if (opts.progress) opts.progress(message);
    else process.stderr.write(message + '\n');
  };
}

export function recordNetworkFailure(
  layout: AppLayout,
  state: AppState,
  toolName: string,
  current: ToolStatus,
  currentHealthy: boolean,
  err: unknown,
  dryRun = false,
): ToolActionResult {
  const detail = sanitizeDetail((err as Error).message);
  const action =
    current.installed && currentHealthy
      ? 'Failed (network, kept current installation)'
      : 'Pending (network unavailable)';
  recordToolState(state, toolName, {
    version: current.version || null,

    lastResult: action,
  });
  if (!dryRun) appendLog(layout, `${toolName} ${action}: ${detail}`);
  return { tool: toolName, outcome: 'failed', ok: false, action, version: current.version || null, detail };
}

export function checkInUseDeferred(
  layout: AppLayout,
  platform: PlatformDriver,
  state: AppState,
  toolName: string,
  dirs: string[],
  current: ToolStatus,
): ToolActionResult | null {
  for (const dir of dirs) {
    const inUse = platform.processes.findUsingPath(dir);
    if (!inUse.length) continue;
    const detail = `Process ${inUse.map(x => x.pid).join(', ')} is using the installation`;
    recordToolState(state, toolName, {
      version: current.version || null,

      lastResult: 'Deferred (in use)',
    });
    appendLog(layout, `${toolName} deferred: ${detail}`);
    return {
      tool: toolName,
      outcome: 'deferred',
      ok: true,
      action: 'Deferred (in use)',
      version: current.version || null,
      detail,
    };
  }
  return null;
}

/** A failed restoration must stay visible even if a different file now exists. */
export class RollbackError extends Error {}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows can briefly reject directory renames while antivirus or the indexer scans a freshly written tree.
function renameWithRetry(from: string, to: string): void {
  const delays = [50, 100, 200, 400];
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= delays.length || !code || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw err;
      sleepSync(delays[attempt]);
    }
  }
}

/** Stage and back up on the destination filesystem. Only undo our own rename. */
export function replaceInstallation(staged: string, dest: string, backupPrefix: string, verify: () => void): void {
  const source = fs.lstatSync(staged);
  let backup: string | undefined;
  let placed = false;
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
    const dir = fs.mkdtempSync(backupPrefix);
    backup = path.join(dir, 'previous');
    try {
      renameWithRetry(dest, backup);
    } catch (err) {
      fs.rmdirSync(dir);
      throw err;
    }
  }
  try {
    renameWithRetry(staged, dest);
    placed = true;
    verify();
  } catch (err) {
    try {
      const live = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (live) {
        if (!placed || live.dev !== source.dev || live.ino !== source.ino) {
          throw new Error(`Unexpected installation left intact at ${dest}`);
        }
        renameWithRetry(dest, staged);
      }
      if (backup) renameWithRetry(backup, dest);
    } catch (rollback) {
      const location = backup ? ` Previous installation retained at ${backup}.` : '';
      throw new RollbackError(`Rollback failed.${location} ${(rollback as Error).message}. ${(err as Error).message}`);
    }
    if (backup) fs.rmdirSync(path.dirname(backup));
    throw err;
  }
  if (backup) safeRm(path.dirname(backup));
}

export function recordInstallFailure(
  layout: AppLayout,
  state: AppState,
  toolName: string,
  current: ToolStatus,
  err: unknown,
): ToolActionResult {
  const installed = current.installed;
  const detail = sanitizeDetail((err as Error).message);
  const action =
    err instanceof RollbackError
      ? 'Failed (rollback incomplete)'
      : installed
        ? 'Failed (kept existing installation)'
        : 'Failed';
  recordToolState(state, toolName, {
    version: current.version || null,

    lastResult: action,
  });
  appendLog(layout, `${toolName} ${action}: ${detail}`);
  return { tool: toolName, outcome: 'failed', ok: false, action, version: current.version || null, detail };
}
