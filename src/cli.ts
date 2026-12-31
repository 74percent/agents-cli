#!/usr/bin/env node
import process from 'node:process';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { checkManager, deployManager, manager } from './deploy.js';
import type { AppContext, ProviderProfile, ToolActionResult } from './core/contracts.js';
import { DEFAULT_EFFORT, DEFAULT_MODEL, DEFAULT_PROVIDER, UPDATE_INTERVAL_HOURS } from './core/paths.js';
import { appendLog, loadState, saveState } from './core/state.js';
import { LockBusyError, withLock } from './core/lock.js';
import { NpmRemovalFailure } from './installers/npm.js';
import { createRecovery } from './recovery.js';
import { createProgress } from './progress.js';
import { nowIso } from './core/system.js';
import { adapterByName, listAdapterNames } from './adapters/index.js';
import { listProviderIds, providerById } from './providers.js';
import {
  buildDoctor,
  buildInfo,
  buildList,
  configureProvider,
  createContext,
  deployAll,
  acceptInstallation,
  migrateInstallations,
  removeCredential,
  removeTool,
  renderDoctor,
  renderInfo,
  renderList,
  runInstallers,
  saveValidatedCredential,
  updateTools,
} from './services.js';

const HELP = `agx — manage local coding CLIs

Inspect
  agx list [--paths] [--json]
  agx info <tool> [--json]
  agx doctor [--json]

Manage
  agx init [--no-key] [--no-schedule] [--provider <id>] [--dry-run]
  agx install <tool> [--dry-run]
  agx update [tool] [--dry-run]
  agx remove <tool> [--dry-run]
  agx auth <status|set|remove> [--provider <id>]
  agx auth recovery <on|off>   Optional DeepSeek diagnostics (off by default)

Tools: ${listAdapterNames().join(', ')}
Providers: ${listProviderIds().join(', ')}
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

function readHiddenLine(promptText: string): Promise<{ value: string; cancelled: boolean }> {
  return new Promise(resolve => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return resolve({ value: '', cancelled: true });
    let buf = '';
    let done = false;
    const wasRaw = Boolean(process.stdin.isRaw);
    const finish = (value: string, cancelled: boolean) => {
      if (done) return;
      done = true;
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      try {
        process.stdin.setRawMode(wasRaw);
      } catch {
        /* ignore */
      }
      try {
        process.stdin.pause();
      } catch {
        /* ignore */
      }
      resolve({ value, cancelled });
    };
    const onEnd = () => finish(buf, true);
    const onData = (chunk: Buffer | string) => {
      const s = String(chunk);
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '\x03') {
          process.stdout.write('\n');
          return finish('', true);
        }
        if (ch === '\r' || ch === '\n') {
          process.stdout.write('\n');
          return finish(buf, false);
        }
        if (ch === '\x7f' || ch === '\b') {
          buf = buf.slice(0, -1);
          continue;
        }
        if (ch === '\x04' && !buf) return finish('', true);
        if (ch === '\x1b' && s[i + 1] === '[') {
          i += 2;
          while (i < s.length && !/[A-Za-z~]/.test(s[i])) i++;
          continue;
        }
        if (ch.charCodeAt(0) >= 0x20) buf += ch;
      }
    };
    process.stdout.write(promptText);
    try {
      process.stdin.setRawMode(true);
    } catch {
      throw new Error('Cannot hide input. Refusing to read a key.');
    }
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
  });
}

async function promptKey(ctx: AppContext, provider: ProviderProfile, hasExisting: boolean) {
  const prompt = hasExisting
    ? `${provider.title} API key (hidden, Enter keeps saved): `
    : `${provider.title} API key (hidden): `;
  while (true) {
    const res = await readHiddenLine(prompt);
    if (res.cancelled) {
      process.stdout.write('\nCancelled. No changes made.\n');
      return { cancelled: true, changed: false, available: hasExisting, saveFailed: false };
    }
    const key = res.value.trim();
    if (!key) {
      if (hasExisting) return { cancelled: false, changed: false, available: true, saveFailed: false };
      process.stdout.write('A key is required. Press Ctrl+C to cancel.\n');
      continue;
    }
    process.stdout.write(`Checking the key and model with ${provider.title}...\n`);
    const v = await provider.validateCredential(key);
    if (!v.ok) {
      process.stdout.write(`${v.message}\nThe stored key is unchanged. Retry or press Ctrl+C.\n`);
      continue;
    }
    // Prompt and validate before taking the same lock used by scheduled updates.
    try {
      await saveValidatedCredential(ctx, provider.id, key, {
        at: nowIso(),
        ok: true,
        provider: provider.id,
        model: v.model || provider.defaultModel,
        effort: provider.defaultEffort,
        reasoning: Boolean(v.reasoning),
        responseModel: v.responseModel || v.model || null,
      });
    } catch (err) {
      process.stdout.write(`Key validated, but setup failed: ${err instanceof Error ? err.message : String(err)}\n`);
      return { cancelled: false, changed: false, available: false, saveFailed: true };
    }
    process.stdout.write(
      `Key saved securely (model: ${v.model || provider.defaultModel}, effort: ${provider.defaultEffort}).\n`,
    );
    return { cancelled: false, changed: true, available: true, saveFailed: false };
  }
}

// A single npm install can take up to 20 minutes. Scheduled runs still skip a busy lock.
const INSTALL_WAIT_MS = 25 * 60_000;

async function runLocked<T>(ctx: AppContext, waitMs: number, dryRun: boolean, fn: () => Promise<T>, onBusy?: () => T) {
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
    fail(
      `Installation and updates are not supported on ${ctx.platform.name}. Use list, info, doctor, or auth status.`,
      2,
    );
  }

  if (cmd === 'init') {
    const { values, positionals } = parse(rest, {
      'no-key': { type: 'boolean' },
      'no-schedule': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      provider: { type: 'string' },
    });
    if (positionals.length) fail('Usage: agx init [--no-key] [--no-schedule] [--provider <id>] [--dry-run]', 2);
    const provider = providerById((values.provider as string | undefined) || DEFAULT_PROVIDER);
    if (!provider) fail(`Unknown provider: ${values.provider} (available: ${listProviderIds().join(', ')})`, 2);
    const dryRun = Boolean(values['dry-run']);
    if (!dryRun) checkManager(ctx);
    console.log(`agx ${manager.version}`);
    const summary = provider.requiresCredential
      ? `Default provider: ${provider.id} (${provider.defaultModel}, effort: ${provider.defaultEffort})`
      : 'Provider: none (managing CLI installations only)';
    console.log(summary);
    if (dryRun) console.log('Preview only. No changes will be made.');
    const checkKey = provider.requiresCredential && !values['no-key'] && !dryRun;
    const storage = checkKey ? ctx.platform.credentials.status() : null;
    let keyRes = { cancelled: false, changed: false, available: false, saveFailed: false };
    if (storage) {
      if (!storage.available) {
        console.error(`Skipping key setup. ${storage.detail}`);
        keyRes.saveFailed = true;
      } else {
        try {
          keyRes.available = Boolean(ctx.platform.credentials.read(provider.id));
        } catch (e) {
          console.error(`Credential lookup failed: ${(e as Error).message}`);
          keyRes.saveFailed = true;
        }
        if (!keyRes.saveFailed && process.stdin.isTTY && process.stdout.isTTY) {
          keyRes = await promptKey(ctx, provider, keyRes.available);
          if (keyRes.cancelled) process.exit(130);
        } else if (!keyRes.saveFailed) {
          console.log(
            keyRes.available ? 'Using the saved key.' : 'Skipping key setup. Run agx init in an interactive terminal.',
          );
        }
      }
    }
    const progress = dryRun ? undefined : createProgress();
    progress?.update('Acquiring update lock');
    const { deploy, checks } = await runLocked(ctx, INSTALL_WAIT_MS, dryRun, async () => {
      const state = loadState(ctx.layout);
      if (!dryRun) {
        progress?.update('Setting up agx');
        deployManager(ctx, state);
      }
      configureProvider(
        state,
        provider.id,
        provider.defaultModel || DEFAULT_MODEL,
        provider.defaultEffort || DEFAULT_EFFORT,
      );
      state.updateIntervalHours = UPDATE_INTERVAL_HOURS;
      const deploy = await deployAll(ctx, state, {
        operation: cmd,
        dryRun,
        progress: progress?.update,
        noSchedule: Boolean(values['no-schedule']),
      });
      const checks = dryRun
        ? undefined
        : await acceptInstallation(ctx, state, deploy.results, progress?.update, deploy.originalPath);
      return { deploy, checks };
    }).finally(() => progress?.stop());
    console.log('\nDeployment');
    for (const r of deploy.results) console.log('  ' + formatAction(r));
    if (checks) console.log('\n' + checks.text);
    console.log(`\nAutomatic updates: ${deploy.task.detail}`);
    if (storage) console.log(`Credential storage: ${storage.detail}`);
    const failed = deploy.results.filter(r => !r.ok);
    const setupError = !deploy.task.ok || keyRes.saveFailed || checks?.failed;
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
        if (!dryRun) checks = await acceptInstallation(ctx, state, results, progress?.update);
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
    const { values, positionals } = parse(rest, { scheduled: { type: 'boolean' }, 'dry-run': { type: 'boolean' } });
    if (positionals.length > 1) fail('Usage: agx update [tool] [--dry-run]', 2);
    if (positionals.length === 1) mustAdapter(positionals[0]);
    const scheduled = Boolean(values.scheduled);
    await runLocked(
      ctx,
      scheduled ? 0 : INSTALL_WAIT_MS,
      Boolean(values['dry-run']),
      async () => {
        const { results } = await updateTools(ctx, positionals, {
          operation: cmd,
          scheduled,
          dryRun: Boolean(values['dry-run']),
        });
        if (!results.length && !scheduled)
          console.log('No managed packages to update. Run agx list to see tool status.');
        for (const r of results) {
          const line = formatAction(r) + (r.runtime ? ` [Runtime: ${r.runtime.runtime}, PATH: ${r.runtime.path}]` : '');
          if (scheduled && !values['dry-run']) appendLog(ctx.layout, line);
          else process.stdout.write(`${line}\n`);
        }
        if (!results.every(r => r.ok)) process.exitCode = 1;
      },
      scheduled ? () => appendLog(ctx.layout, 'Scheduled update deferred because another task is running') : undefined,
    );
    return;
  }

  if (cmd === 'remove') {
    const { values, positionals } = parse(rest, { 'dry-run': { type: 'boolean' } });
    if (positionals.length !== 1) fail('Usage: agx remove <tool> [--dry-run]', 2);
    const adapter = mustAdapter(positionals[0]);
    await runLocked(ctx, 0, Boolean(values['dry-run']), async () => {
      const dryRun = Boolean(values['dry-run']);
      try {
        const r = removeTool(ctx, adapter.name, { dryRun });
        process.stdout.write(`${adapter.title}: ${r.action} (${r.detail})\n`);
      } catch (err) {
        if (err instanceof NpmRemovalFailure && !dryRun) {
          const recover = createRecovery(ctx, loadState(ctx.layout), { operation: 'remove' });
          await recover?.(adapter, 'npm-remove');
        }
        throw err;
      }
    });
    return;
  }

  if (cmd === 'auth') {
    const { values, positionals } = parse(rest, { provider: { type: 'string' } });
    const sub = positionals[0] || 'status';
    if (sub === 'recovery') {
      const mode = positionals[1];
      if (positionals.length !== 2 || !['on', 'off'].includes(mode) || values.provider !== undefined)
        fail('Usage: agx auth recovery <on|off>', 2);
      if (mode === 'on') {
        if (!ctx.platform.capabilities.manage || !ctx.platform.capabilities.credentials)
          fail('AI recovery is unsupported on this platform.', 2);
        if (!process.stdin.isTTY || !process.stdout.isTTY)
          fail('Interactive confirmation required for AI recovery.', 2);
        console.log(
          'On unresolved failures, share the tool, OS, operation, failure category and boolean checks with DeepSeek.',
        );
        console.log(
          'One diagnostic request per command may incur API charges. No logs, paths or file contents are sent.',
        );
        console.log('AI recovery only returns read-only diagnostics and a next step.');
        const answer = await readHiddenLine('Enable AI recovery? Type yes to confirm (hidden): ');
        if (answer.cancelled || answer.value.trim().toLowerCase() !== 'yes') {
          console.log('AI recovery setting unchanged.');
          if (answer.cancelled) process.exitCode = 130;
          return;
        }
      }
      await runLocked(ctx, 60_000, false, async () => {
        const state = loadState(ctx.layout);
        if (mode === 'on') state.aiRecovery = true;
        else delete state.aiRecovery;
        saveState(ctx.layout, state);
      });
      console.log(`AI recovery: ${mode}`);
      return;
    }
    if (positionals.length > 1 || !['status', 'set', 'remove'].includes(sub))
      fail('Usage: agx auth <status|set|remove> [--provider <id>]', 2);
    const pid = (values.provider as string | undefined) || DEFAULT_PROVIDER;
    const provider = providerById(pid);
    if (!provider || !provider.requiresCredential) fail(`Provider does not use stored credentials: ${pid}`, 2);
    if (sub === 'status') {
      console.log(`AI recovery: ${loadState(ctx.layout).aiRecovery ? 'on' : 'off'}`);
      const store = ctx.platform.credentials.status();
      if (!store.available) {
        process.stdout.write(`Provider: ${provider.id}\nStore: ${store.detail}\nStatus: unavailable\n`);
        process.exitCode = 1;
        return;
      }
      try {
        const stored = ctx.platform.credentials.read(provider.id);
        process.stdout.write(
          `Provider: ${provider.id}\nStore: ${store.detail}\nLocation: ${ctx.platform.credentials.displayLocation(provider.id)}\nKey: ${stored?.key ? `present (${stored.backend})` : 'not set'}\n`,
        );
      } catch (e) {
        process.stdout.write(
          `Provider: ${provider.id}\nStore: ${store.detail}\nStatus: unreadable (${(e as Error).message})\n`,
        );
        process.exitCode = 1;
      }
      return;
    }
    if (!ctx.platform.capabilities.credentials)
      fail(`Credential management is not supported on ${ctx.platform.name}.`, 2);
    if (sub === 'remove') {
      const { result, stateWarning } = await removeCredential(ctx, provider.id);
      process.stdout.write(
        result ? `Removed stored ${provider.title} credential.\n` : `No stored ${provider.title} credential found.\n`,
      );
      if (stateWarning) process.stderr.write(`Warning: credential metadata not cleared (${stateWarning})\n`);
      return;
    }
    const storage = ctx.platform.credentials.status();
    if (!storage.available) fail(storage.detail);
    if (!process.stdin.isTTY || !process.stdout.isTTY) fail('Interactive terminal required to enter an API key.', 2);
    const res = await promptKey(ctx, provider, Boolean(ctx.platform.credentials.read(provider.id)));
    if (res.cancelled) process.exit(130);
    if (res.saveFailed) process.exitCode = 1;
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
