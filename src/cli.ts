#!/usr/bin/env node
import process from 'node:process';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { checkManager, deployManager, manager } from './deploy.js';
import type { AppContext, ToolActionResult } from './core/contracts.js';
import { UPDATE_INTERVAL_HOURS } from './core/paths.js';
import { appendLog, loadState } from './core/state.js';
import { LockBusyError, withLock } from './core/lock.js';
import { createProgress } from './progress.js';
import { adapterByName, listAdapterNames } from './adapters/index.js';
import {
  buildDoctor,
  buildInfo,
  buildList,
  createContext,
  deployAll,
  acceptInstallation,
  migrateInstallations,
  removeTool,
  renderDoctor,
  renderInfo,
  renderList,
  runInstallers,
  updateTools,
} from './services.js';

const HELP = `agx — manage local coding CLIs

Inspect
  agx list [--paths] [--json]
  agx info <tool> [--json]
  agx doctor [--json]

Manage
  agx init [--no-schedule] [--dry-run]
  agx install <tool> [--dry-run]
  agx update [tool] [--dry-run]
  agx remove <tool> [--dry-run]

Tools: ${listAdapterNames().join(', ')}
Run init to set up agx and enabled tools under your user account.
Init and install prefer maintained npm packages and migrate verified copies.
Use remove to uninstall managed programs and keep settings and sessions.
Use --dry-run to preview changes. Use --version to print the agx version.
`;

function fail(message: string, code = 1): never {
  process.stderr.write(`agx: ${message}\n`);
  process.exit(code);
}

function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (err) {
    fail((err as Error).message.replace(/^Option '([^']+)'.*/, 'Unsupported option: $1'), 2);
  }
}

// A single npm install can take up to 20 minutes.
const INSTALL_WAIT_MS = 25 * 60_000;

async function runLocked<T>(
  ctx: AppContext,
  waitMs: number,
  dryRun: boolean,
  fn: () => Promise<T>,
  onBusy?: () => T,
): Promise<T> {
  if (dryRun) return fn();
  try {
    return await withLock(ctx.layout, { waitMs }, fn);
  } catch (err) {
    if (err instanceof LockBusyError) {
      if (onBusy) return onBusy();
      throw new Error('Another update is running. Try again later.');
    }
    throw err;
  }
}

function mustAdapter(name: string) {
  const a = adapterByName(name);
  if (!a) fail(`Unknown tool: ${name} (available: ${listAdapterNames().join(', ')})`, 2);
  return a;
}

function formatAction(result: ToolActionResult): string {
  const title = adapterByName(result.tool)?.title || result.tool;
  const version = result.version ? ' ' + result.version : '';
  const detail = result.detail ? ` (${result.detail})` : '';
  return `${title}: ${result.action}${version}${detail}`;
}

async function runCli(argv = process.argv.slice(2)) {
  if (!argv.length || ['help', '--help', '-h'].includes(argv[0])) {
    process.stdout.write(HELP);
    return;
  }
  const [cmd, ...rest] = argv;
  if (cmd === '--version' || cmd === '-v') {
    process.stdout.write(`agx ${manager.version}\n`);
    return;
  }

  const ctx = createContext();
  if (!ctx.platform.capabilities.manage && ['init', 'install', 'update', 'remove'].includes(cmd)) {
    fail(`Installation and updates are not supported on ${ctx.platform.name}. Use list, info, or doctor.`, 2);
  }

  if (cmd === 'init') {
    const { values, positionals } = parse(rest, {
      'no-schedule': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
    });
    if (positionals.length) fail('Usage: agx init [--no-schedule] [--dry-run]', 2);
    const dryRun = Boolean(values['dry-run']);
    if (!dryRun) checkManager(ctx);
    console.log(`agx ${manager.version}`);
    if (dryRun) console.log('Preview only. No changes will be made.');
    const progress = dryRun ? undefined : createProgress();
    progress?.update('Acquiring update lock');
    const { deploy, checks } = await runLocked(ctx, INSTALL_WAIT_MS, dryRun, async () => {
      const state = loadState(ctx.layout);
      if (!dryRun) {
        progress?.update('Setting up agx');
        deployManager(ctx, state);
      }
      state.updateIntervalHours = UPDATE_INTERVAL_HOURS;
      const deploy = await deployAll(ctx, state, {
        operation: cmd,
        dryRun,
        progress: progress?.update,
        noSchedule: Boolean(values['no-schedule']),
      });
      const checks = dryRun ? undefined : acceptInstallation(ctx, deploy.results, deploy.originalPath);
      return { deploy, checks };
    }).finally(() => progress?.stop());
    console.log('\nDeployment');
    for (const r of deploy.results) console.log('  ' + formatAction(r));
    if (checks) console.log('\n' + checks.text);
    console.log(`\nAutomatic updates: ${deploy.task.detail}`);
    const failed = deploy.results.filter(r => !r.ok);
    const setupError = !deploy.task.ok || checks?.failed;
    const pending = deploy.results.filter(r => r.migrationPending);
    process.exitCode = failed.length || pending.length || setupError ? 1 : 0;
    if (!dryRun) {
      if (failed.length) {
        console.log('\nSetup incomplete. Retry with:');
        for (const r of failed) console.log(`  agx install ${r.tool}`);
      }
      for (const r of pending) console.log(`Check the previous installation, then retry agx install ${r.tool}.`);
      if (setupError) console.log('Run agx doctor for details.');
      if (!process.exitCode && !checks?.restart) console.log('Setup complete. Run agx list to see your tools.');
    }
    return;
  }

  if (cmd === 'install') {
    const { values, positionals } = parse(rest, { 'dry-run': { type: 'boolean' } });
    if (positionals.length !== 1) fail('Usage: agx install <tool> [--dry-run]', 2);
    const adapter = mustAdapter(positionals[0]);
    const dryRun = Boolean(values['dry-run']);
    await runLocked(ctx, INSTALL_WAIT_MS, dryRun, async () => {
      const state = loadState(ctx.layout);
      const originalPath = ctx.layout.env.PATH || '';
      const progress = dryRun ? undefined : createProgress();
      const opts = { operation: 'install' as const, dryRun, progress: progress?.update };
      let r: ToolActionResult;
      let checks;
      try {
        if (!dryRun) {
          checkManager(ctx);
          deployManager(ctx, state);
        }
        const results = await runInstallers(ctx, state, [adapter], opts);
        [r] = results;
        migrateInstallations(ctx, results, opts);
        if (!dryRun) {
          if (r.ok) ctx.platform.profile.ensurePath();
          checks = acceptInstallation(ctx, results, originalPath);
        }
      } finally {
        progress?.stop();
      }
      console.log(formatAction(r));
      if (checks) console.log('\n' + checks.text);
      if (!r.ok || r.migrationPending || checks?.failed) process.exitCode = 1;
      if (r.migrationPending && !dryRun)
        console.log(`Check the previous installation, then retry agx install ${r.tool}.`);
    });
    return;
  }

  if (cmd === 'update') {
    const { values, positionals } = parse(rest, { 'dry-run': { type: 'boolean' } });
    if (positionals.length > 1) fail('Usage: agx update [tool] [--dry-run]', 2);
    if (positionals.length === 1) mustAdapter(positionals[0]);
    const dryRun = Boolean(values['dry-run']);
    const scheduled = process.env.AGX_SCHEDULED === '1';
    await runLocked(
      ctx,
      scheduled ? 0 : INSTALL_WAIT_MS,
      dryRun,
      async () => {
        const { results } = await updateTools(ctx, positionals, { operation: cmd, dryRun });
        if (!results.length && !scheduled)
          console.log('No managed packages to update. Run agx list to see tool status.');
        for (const r of results) {
          const line = formatAction(r) + (r.runtime ? ` [Runtime: ${r.runtime.runtime}, PATH: ${r.runtime.path}]` : '');
          if (scheduled && !dryRun) appendLog(ctx.layout, line);
          else process.stdout.write(`${line}\n`);
        }
        if (!results.every(r => r.ok)) process.exitCode = 1;
        return results;
      },
      scheduled
        ? () => {
            appendLog(ctx.layout, 'Scheduled update deferred because another task is running');
            return [] as ToolActionResult[];
          }
        : undefined,
    );
    return;
  }

  if (cmd === 'remove') {
    const { values, positionals } = parse(rest, { 'dry-run': { type: 'boolean' } });
    if (positionals.length !== 1) fail('Usage: agx remove <tool> [--dry-run]', 2);
    const adapter = mustAdapter(positionals[0]);
    await runLocked(ctx, 0, Boolean(values['dry-run']), async () => {
      const dryRun = Boolean(values['dry-run']);
      const r = removeTool(ctx, adapter.name, { dryRun });
      process.stdout.write(`${adapter.title}: ${r.action} (${r.detail})\n`);
    });
    return;
  }

  if (cmd === 'list') {
    const { values, positionals } = parse(rest, { paths: { type: 'boolean' }, json: { type: 'boolean' } });
    if (positionals.length) fail('Use agx info <tool> to inspect one tool.', 2);
    const items = buildList(ctx, { state: loadState(ctx.layout), paths: Boolean(values.paths), cwd: process.cwd() });
    process.stdout.write(
      (values.json ? JSON.stringify(items, null, 2) : renderList(items, { paths: Boolean(values.paths) })) + '\n',
    );
    return;
  }

  if (cmd === 'info') {
    const { values, positionals } = parse(rest, { json: { type: 'boolean' } });
    if (positionals.length !== 1) fail('Usage: agx info <tool> [--json]', 2);
    const adapter = mustAdapter(positionals[0]);
    const info = buildInfo(ctx, adapter.name, { state: loadState(ctx.layout), cwd: process.cwd() })!;
    process.stdout.write((values.json ? JSON.stringify(info, null, 2) : renderInfo(info)) + '\n');
    return;
  }

  if (cmd === 'doctor') {
    const { values, positionals } = parse(rest, { json: { type: 'boolean' } });
    if (positionals.length) fail('Usage: agx doctor [--json]', 2);
    const report = buildDoctor(ctx, loadState(ctx.layout));
    if (report.runtime.some(r => r.runtime !== 'OK' || r.path !== 'OK')) process.exitCode = 1;
    process.stdout.write((values.json ? JSON.stringify(report, null, 2) : renderDoctor(report)) + '\n');
    return;
  }

  process.stderr.write(`agx: Unknown command: ${cmd}\n\n`);
  process.stdout.write(HELP);
  process.exitCode = 2;
}

runCli().catch((err: unknown) => {
  process.stderr.write(`agx: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
