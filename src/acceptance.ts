import spawn from 'cross-spawn';
import type { AppLayout, ToolAdapter, RuntimeCheck, ToolStateRecord, ToolActionResult } from './core/contracts.js';
import { cleanSecretEnv, parseVersion, checkLayoutDirectory, isolatedEnv, safeRm } from './core/system.js';
import { adapterByName, inspectCommandPath } from './adapters/index.js';

// Resolve PATH for reporting only. Always execute the exact managed entry.
export function probeLauncher(
  layout: AppLayout,
  adapter: ToolAdapter,
  expected?: string | null,
  record?: ToolStateRecord,
): RuntimeCheck {
  const { name: tool } = adapter;
  const result: RuntimeCheck = { tool, version: null, runtime: 'Missing', path: 'Missing' };
  try {
    checkLayoutDirectory(layout, layout.binDir);
    checkLayoutDirectory(layout, layout.libDir);
    if (adapter.kind === 'npm') checkLayoutDirectory(layout, layout.appDir(tool));
    const local = adapter.inspect(layout, { inspectOnly: true, boundTarget: adapter.boundTarget?.(layout, record) });
    const { selected, shadowedBy } = inspectCommandPath(adapter, layout, local.program);
    result.path = selected ? 'OK' : shadowedBy ? 'Conflict' : 'Missing';
    result.conflict = shadowedBy;
    if (!local.healthy || !local.bound || (adapter.kind === 'native' && !record?.boundTarget)) return result;
    const baseEnv: NodeJS.ProcessEnv = {
      ...cleanSecretEnv(layout.env),
      HOME: layout.home,
      USERPROFILE: layout.home,
      DISABLE_AUTOUPDATER: '1',
    };
    adapter.applyAntiAutoUpdateEnv(baseEnv);
    const isolated = adapter.kind === 'native' ? isolatedEnv(baseEnv) : undefined;
    let check;
    try {
      check = spawn.sync(layout.managedBin(tool), adapter.versionArgs, {
        cwd: layout.managedRoot,
        env: isolated?.env ?? baseEnv,
        encoding: 'utf8',
        timeout: 25000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } finally {
      safeRm(isolated?.home);
    }
    const version = parseVersion(check.stdout + '\n' + check.stderr);
    result.version = version;
    result.runtime =
      check.error || check.status !== 0 || !version
        ? 'Failed'
        : (expected && expected !== version) || (adapter.kind === 'npm' && local.version !== version)
          ? 'Mismatch'
          : 'OK';
  } catch {
    result.runtime = 'Failed';
  }
  return result;
}

export function checkPath(layout: AppLayout, result: ToolActionResult, original?: string) {
  const check = result.runtime;
  if (!check) return;
  const adapter = adapterByName(result.tool)!;
  const current = inspectCommandPath(adapter, layout, result.program);
  const originalPath =
    original === undefined
      ? current
      : inspectCommandPath(adapter, { ...layout, env: { ...layout.env, PATH: original } }, result.program);
  if (originalPath.selected) {
    check.path = 'OK';
    check.conflict = null;
  } else if (current.selected) {
    check.path = 'Restart required';
    check.conflict = originalPath.shadowedBy;
  } else if (current.shadowedBy) {
    check.path = 'Conflict';
    check.conflict = current.shadowedBy;
  } else {
    check.path = 'Missing';
    check.conflict = null;
  }
}

type Model = 'Connected' | 'Cached' | 'Failed' | 'Login required' | 'No key' | 'Unavailable' | 'Not checked';
export type Acceptance = RuntimeCheck & { model: Model };

export function summarize(rows: Acceptance[]) {
  if (!rows.length) return { failed: false, restart: false, text: 'No enabled tools to check.' };
  const runnable = rows.filter(r => r.runtime === 'OK').length;
  const connected = rows.filter(r => r.model === 'Connected').length;
  const cached = rows.filter(r => r.model === 'Cached').length;
  const failures = rows.filter(r => r.model === 'Failed').length;
  const unavailable = rows.filter(r => r.model === 'Unavailable').length;
  const noKey = rows.filter(r => r.model === 'No key').length;
  const restart = rows.some(r => r.path === 'Restart required');
  const failed = rows.some(
    r =>
      r.runtime !== 'OK' ||
      r.path === 'Conflict' ||
      r.path === 'Missing' ||
      r.model === 'Failed' ||
      r.model === 'Unavailable',
  );
  const lines = [
    ['Agent', 'Version', 'Runtime', 'PATH', 'Model'],
    ...rows.map(r => [adapterByName(r.tool)!.title, r.version || '-', r.runtime, r.path, r.model]),
  ];
  const widths = lines[0].map((_, i) => Math.max(...lines.map(l => l[i].length)) + 2);
  const output = lines.map(l =>
    l
      .map((s, i) => s.padEnd(widths[i]))
      .join('')
      .trimEnd(),
  );
  output.push('', `${runnable}/${rows.length} managed launchers runnable.`);
  output.push(
    `PATH: ${rows.filter(r => r.path === 'OK').length}/${rows.length} managed commands selected in this terminal.`,
  );
  const modelParts = [
    connected && `${connected} connected`,
    cached && `${cached} cached`,
    failures && `${failures} failed`,
    unavailable && `${unavailable} unavailable`,
    noKey && `${noKey} no key`,
  ].filter(Boolean);
  if (modelParts.length) output.push(`Model checks: ${modelParts.join(', ')}.`);
  if (restart) output.push('Open a new terminal to use the updated PATH.');
  if (rows.some(r => r.model === 'Login required')) output.push('Run agy login to sign in if needed.');
  for (const r of rows) {
    if (r.path === 'Restart required' && r.conflict)
      output.push(`${r.tool}: this terminal still selects ${r.conflict}.`);
    if (r.path === 'Conflict') output.push(`${r.tool}: ${r.conflict} bypasses the agx launcher. Run agx doctor.`);
    if (r.path === 'Missing' && r.runtime === 'OK')
      output.push(`${r.tool}: managed entry missing from PATH. Run agx init.`);
    if (r.model === 'Failed' || r.model === 'Unavailable')
      output.push(`${r.tool}: check agx auth status and retry agx install ${r.tool}.`);
  }
  return { failed, restart, text: output.join('\n') };
}
