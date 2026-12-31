import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { adapterByName } from '../dist/adapters/index.js';
import { createRecovery } from '../dist/recovery.js';
import { loadState } from '../dist/core/state.js';
import { createContext } from '../dist/services.js';

const codex = adapterByName('codex');
const reply = action => Response.json({ choices: [{ message: { content: JSON.stringify({ action }) } }] });
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'private-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = createContext({ home, env: { HOME: home, USERPROFILE: home, PATH: home } });
  const state = { ...loadState(ctx.layout), aiRecovery: true };
  ctx.platform.credentials.read = () => ({ key: 'synthetic-only' });
  t.mock.method(console, 'error', () => {});
  return { ctx, state, home };
}

test('recovery needs explicit consent, a key and a manual operation', async t => {
  const { ctx, state } = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => reply('doctor'));
  const opts = { operation: 'install' };
  for (const overrides of [{ aiRecovery: undefined }, { aiRecovery: 'true' }, { provider: 'none' }]) {
    assert.equal(createRecovery(ctx, { ...state, ...overrides }, opts), undefined);
  }
  for (const options of [
    {},
    { ...opts, dryRun: true },
    { operation: 'update', scheduled: true },
    { operation: 'doctor' },
  ]) {
    assert.equal(createRecovery(ctx, state, options), undefined);
  }
  ctx.platform.credentials.read = () => null;
  await createRecovery(ctx, state, opts)(codex, 'npm-install');
  assert.equal(fetch.mock.callCount(), 0);
});

test('send only typed facts and make one diagnostic request per command', async t => {
  const { ctx, state, home } = fixture(t);
  state.tools.codex = { lastError: home, source: 'confidential' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => reply('inspect'));
  const recover = createRecovery(ctx, state, { operation: 'init' });
  await recover(codex, 'npm-install');
  await recover(adapterByName('pi'), 'stage-version');
  await recover(adapterByName('claude'), 'launcher-write');
  assert.equal(fetch.mock.callCount(), 1);
  const [url, opts] = fetch.mock.calls[0].arguments;
  assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
  assert.equal(opts.redirect, 'manual');
  assert.equal(opts.headers.Authorization, 'Bearer synthetic-only');
  assert.doesNotMatch(opts.body, /private-home|confidential|synthetic-only/);
  const body = JSON.parse(opts.body);
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.reasoning_effort, 'high');
  assert.deepEqual(JSON.parse(body.messages[1].content), {
    tool: 'codex',
    os: process.platform,
    operation: 'init',
    failure: 'npm-install',
    installed: false,
    healthy: false,
    bound: false,
    allowed: ['inspect', 'doctor', 'stop'],
  });
});

test('stop and read-only guidance close recovery across tools', async t => {
  const { ctx, state } = fixture(t);
  for (const action of ['stop', 'inspect', 'doctor']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => reply(action));
    const recover = createRecovery(ctx, state, { operation: 'init' });
    await recover(codex, 'npm-install');
    await recover(adapterByName('pi'), 'npm-install');
    await recover(adapterByName('claude'), 'launcher-write');
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test('refuse arbitrary instructions, redirects and interrupted diagnostics without retry', async t => {
  const { ctx, state } = fixture(t);
  const cases = [
    () => reply('verify-stage'),
    () => reply('repair-launcher'),
    () => reply('run'),
    () => Response.json({ choices: [{ message: { content: '{"action":"inspect","args":[]}' } }] }),
    () => new Response('{'),
    () => Response.redirect('https://example.invalid'),
    () => {
      throw new TypeError('fetch failed');
    },
  ];
  for (const respond of cases) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => respond());
    const recover = createRecovery(ctx, state, { operation: 'update' });
    await recover(codex, 'npm-install');
    await recover(adapterByName('pi'), 'stage-version');
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test('removal cannot select a different operation or any repair', async t => {
  const { ctx, state } = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => reply('verify-stage'));
  const recover = createRecovery(ctx, state, { operation: 'remove' });
  await recover(codex, 'stage-version');
  assert.equal(fetch.mock.callCount(), 0);
  await recover(codex, 'npm-remove');
  assert.equal(fetch.mock.callCount(), 1);
});

test('CLI discloses charges, saves confirmation and permits noninteractive opt-out', t => {
  const { ctx, home } = fixture(t);
  const boot = path.join(home, 'tty.mjs');
  fs.writeFileSync(
    boot,
    `import {Readable} from 'node:stream';
    const input=Readable.from([process.env.ANSWER+'\\n']);
    input.isTTY=true; input.setRawMode=()=>{};
    Object.defineProperty(process,'stdin',{value:input});
    Object.defineProperty(process.stdout,'isTTY',{value:true});`,
  );
  const run = (mode, answer) =>
    spawnSync(
      process.execPath,
      [
        ...(answer ? ['--import', pathToFileURL(boot).href] : []),
        path.resolve('dist/cli.js'),
        'auth',
        'recovery',
        mode,
      ],
      {
        cwd: home,
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, HOME: home, USERPROFILE: home, ANSWER: answer },
      },
    );
  assert.equal(run('on').status, 2);
  assert.equal(run('on', 'no').status, 0);
  assert.equal(loadState(ctx.layout).aiRecovery, undefined);
  const enabled = run('on', 'yes');
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /DeepSeek[\s\S]*charges/);
  assert.equal(loadState(ctx.layout).aiRecovery, true);
  assert.equal(run('off').status, 0);
  assert.equal(loadState(ctx.layout).aiRecovery, undefined);
});
