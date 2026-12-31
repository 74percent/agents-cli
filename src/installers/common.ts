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
import { checkManagedDirectories, createStage, safeRm, sanitizeDetail } from '../core/system.js';

// Bind each ownership check to a snapshot taken before reading the file.
export function nativeRemoval(layout: AppLayout, file: string, owned: () => boolean, restore?: string) {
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
    if (!owned()) throw new Error(`Unrecognized or modified native file. Left intact: ${file}`);
    unchanged();
  }
  verify();
  return {
    file,
    restore,
    unchanged,
    remove() {
      if (!restore) {
        verify();
        fs.unlinkSync(file);
        return;
      }
      // Replace the shared entry in one rename, keeping either command runnable.
      const work = createStage(layout, '.agx-claude', dir);
      try {
        const link = path.join(work, path.basename(file));
        fs.symlinkSync(restore, link);
        verify();
        fs.renameSync(link, file);
      } finally {
        safeRm(work);
      }
    },
  };
}

export function retryNotice(title: string, opts: InstallOptions, operation = 'request') {
  return (attempt: number, seconds: number) => {
    if (opts.scheduled) return;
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
    source: current.source,
    lastResult: action,
    lastError: detail,
  });
  if (!dryRun) appendLog(layout, `${toolName} ${action}: ${detail}`);
  return { tool: toolName, ok: false, action, version: current.version || null, detail };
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
      source: current.source,
      lastResult: 'Deferred (in use)',
      lastError: detail,
    });
    appendLog(layout, `${toolName} deferred: ${detail}`);
    return { tool: toolName, ok: true, action: 'Deferred (in use)', version: current.version || null, detail };
  }
  return null;
}

/** A failed restoration must stay visible even if a different file now exists. */
export class RollbackError extends Error {}

/** Stage and back up on the destination filesystem. Only undo our own rename. */
export function replaceInstallation(staged: string, dest: string, backupPrefix: string, verify: () => void): void {
  const source = fs.lstatSync(staged);
  let backup: string | undefined;
  let placed = false;
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) {
    const dir = fs.mkdtempSync(backupPrefix);
    backup = path.join(dir, 'previous');
    try {
      fs.renameSync(dest, backup);
    } catch (err) {
      fs.rmdirSync(dir);
      throw err;
    }
  }
  try {
    fs.renameSync(staged, dest);
    placed = true;
    verify();
  } catch (err) {
    try {
      const live = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (live) {
        if (!placed || live.dev !== source.dev || live.ino !== source.ino) {
          throw new Error(`Unexpected installation left intact at ${dest}`);
        }
        fs.renameSync(dest, staged);
      }
      if (backup) fs.renameSync(backup, dest);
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
    source: current.source,
    lastResult: action,
    lastError: detail,
  });
  appendLog(layout, `${toolName} ${action}: ${detail}`);
  return { tool: toolName, ok: false, action, version: current.version || null, detail };
}
