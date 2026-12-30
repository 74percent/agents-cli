import type { AppLayout, AppState, PlatformDriver, ToolActionResult, ToolStatus } from '../core/contracts.js';
import { appendLog, recordToolState } from '../core/state.js';
import { sanitizeDetail } from '../core/system.js';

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
  const action = current.installed && currentHealthy
    ? 'Failed (network, kept current installation)'
    : 'Pending (network unavailable)';
  recordToolState(state, toolName, { installed: current.installed, version: current.version || null, source: current.source, lastResult: action, lastError: detail });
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
  installedOverride?: boolean,
): ToolActionResult | null {
  for (const dir of dirs) {
    const inUse = platform.processes.findUsingPath(dir);
    if (!inUse.length) continue;
    const detail = `Process ${inUse.map((x) => x.pid).join(', ')} is using the installation`;
    recordToolState(state, toolName, {
      installed: installedOverride ?? current.installed,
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

export function recordInstallFailure(
  layout: AppLayout,
  state: AppState,
  toolName: string,
  current: ToolStatus,
  err: unknown,
  installedOverride?: boolean,
): ToolActionResult {
  const installed = installedOverride ?? current.installed;
  const detail = sanitizeDetail((err as Error).message);
  const action = installed ? 'Failed (kept existing installation)' : 'Failed';
  recordToolState(state, toolName, { installed, version: current.version || null, source: current.source, lastResult: action, lastError: detail });
  appendLog(layout, `${toolName} ${action}: ${detail}`);
  return { tool: toolName, ok: false, action, version: current.version || null, detail };
}
