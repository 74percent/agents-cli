import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import spawn from 'cross-spawn';
import { adapterByName } from '../dist/adapters/index.js';
import { acquireLock, LockBusyError } from '../dist/core/lock.js';
import { loadState, saveState } from '../dist/core/state.js';
import { prependWindowsPath } from '../dist/platform/win32.js';
import { pathEntries, pathKey } from '../dist/core/system.js';
import {
  buildDoctor,
  buildInfo,
  buildList,
  configureProvider,
  createContext,
  deployAll,
  ensureLaunchers,
  installOrUpdateTool,
  modelStatusForTool,
  removeCredential,
  removeTool,
  renderDoctor,
  renderInfo,
  renderList,
  runInstallers,
  saveValidatedCredential,
  updateTools,
  verifyInstalledTools,
} from '../dist/services.js';

function fixture(t, platformName = process.platform, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agx managed '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, PATH: home, ...extra };
  return createContext({ home, env, platformName });
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o700 });
}

test('directory-only fallback never evicts a stale directory or legacy file', async t => {
  const { layout } = fixture(t);
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'no-kernel-lock' });
  try {
    const release = await acquireLock(layout, { waitMs: 0 });
    await assert.rejects(acquireLock(layout, { waitMs: 0 }), LockBusyError);
    await release();
    for (const name of ['update.lock.d/owner.json', 'update.lock']) {
      const owner = path.join(layout.lockDir, name);
      write(owner, '{"pid":0,"nonce":"stale"}');
      const attempts = await Promise.allSettled([0, 1].map(() => acquireLock(layout, { waitMs: 0 })));
      for (const result of attempts) {
        assert.equal(result.status, 'rejected');
        assert.ok(result.reason instanceof LockBusyError);
      }
      assert.equal(JSON.parse(fs.readFileSync(owner, 'utf8')).nonce, 'stale');
      fs.unlinkSync(owner);
      if (name.includes('/')) fs.rmdirSync(path.dirname(owner));
    }
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
});

test('credential writes wait for updates and merge into the latest state', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const state = loadState(layout);
  state.provider = 'none';
  saveState(layout, state);
  let saved = false;
  ctx.platform.credentials.save = () => {
    saved = true;
    return { backend: 'fixture' };
  };
  const release = await acquireLock(layout);
  const validation = { at: new Date().toISOString(), ok: true, provider: 'deepseek' };
  const change = saveValidatedCredential(ctx, 'deepseek', 'fixture', validation);
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(saved, false);
    state.tools.codex = { management: 'managed', version: '1.2.3' };
    saveState(layout, state);
  } finally {
    await release();
  }
  await change;
  const after = loadState(layout);
  assert.equal(saved, true);
  assert.equal(after.provider, 'deepseek');
  assert.deepEqual(after.keyValidation, validation);
  assert.equal(after.tools.codex.version, '1.2.3');
});

test('Windows scheduled launcher is relocatable and handles Unicode paths', t => {
  const { home } = fixture(t).layout;
  for (const label of ['ASCII', '\u4e2d\u6587\u76ee\u5f55', 'R\u00e9sum\u00e9']) {
    const ctx = createContext({ home: path.join(home, label), env: {}, platformName: 'win32' });
    const { layout } = ctx;
    ensureLaunchers(ctx, loadState(layout));
    const script = path.join(layout.libDir, 'run-update.cmd');
    const content = fs.readFileSync(script, 'utf8');
    assert.doesNotMatch(content, /[^\x00-\x7f]/);
    assert.ok(!content.includes(layout.managedRoot));
    assert.doesNotMatch(content, /AGX_HOME/);
    assert.ok(content.includes('%~dp0..\\bin'));
    if (process.platform !== 'win32') continue;
    write(path.join(layout.libDir, 'cli.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const r = spawnSync(process.env.ComSpec, ['/d', '/c', '"' + script + '"'], {
      cwd: home,
      windowsVerbatimArguments: true,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, PATH: path.dirname(process.execPath) + ';' + process.env.SystemRoot + '\\System32' },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ['update', '--scheduled']);
  }
});

test('Linux credential removal distinguishes missing items from errors', { skip: process.platform !== 'linux' }, t => {
  const ctx = fixture(t, 'linux');
  const { layout, platform } = ctx;
  const secret = path.join(layout.home, 'secret-tool');
  write(
    path.join(layout.home, 'busctl'),
    `#!/bin/sh
case "$2" in
  call) echo 'o "/org/freedesktop/secrets/collection/login"' ;;
  get-property) echo 'b false' ;;
esac
`,
  );
  write(secret, '#!/bin/sh\nexit 1\n');
  assert.equal(platform.credentials.remove(), false);
  write(secret, '#!/bin/sh\necho "clear failed" >&2\nexit 1\n');
  assert.throws(() => platform.credentials.remove(), /clear failed/);
  write(secret, '#!/bin/sh\nexit 0\n');
  assert.equal(platform.credentials.remove(), true);

  fs.mkdirSync(layout.credentialFile(), { recursive: true });
  assert.throws(() => platform.credentials.remove());
  assert.ok(fs.statSync(layout.credentialFile()).isDirectory());
});

test('launcher writes refuse unknown files before changing the companion shim', async t => {
  for (const platform of ['win32', 'linux']) {
    const ctx = fixture(t, platform);
    const { layout } = ctx;
    const entry = layout.managedBinVariants('agx').at(-1);
    write(entry, 'custom command\n');
    await assert.rejects(updateTools(ctx, [], { scheduled: true }), /Unrecognized launcher/);
    assert.equal(fs.readFileSync(entry, 'utf8'), 'custom command\n');
    if (platform === 'win32') assert.equal(fs.existsSync(layout.managedBin('agx')), false);
    const tool = layout.managedBinVariants('codex').at(-1);
    write(tool, 'custom tool\n');
    assert.throws(() => ctx.platform.shims.writeToolLauncher({ name: 'codex' }), /Unrecognized launcher/);
    assert.equal(fs.readFileSync(tool, 'utf8'), 'custom tool\n');
    assert.throws(() => removeTool(ctx, 'codex'), /Unrecognized launcher/);
    if (platform === 'win32') {
      const [agyCmd, agyPs1] = layout.managedBinVariants('agy');
      write(agyCmd, '@ECHO off\nREM managed by agx\n"C:\\old\\agy.exe" %*\nEXIT /B %ERRORLEVEL%\n');
      write(agyPs1, 'custom ps1\n');
      assert.throws(
        () => ctx.platform.shims.bindNative('agy', 'C:\\new\\agy.exe', 'C:\\old\\agy.exe', () => {}),
        /Unrecognized launcher/,
      );
      assert.match(fs.readFileSync(agyCmd, 'utf8'), /C:\\old\\agy\.exe/);
      assert.equal(fs.existsSync(layout.backupsDir), false);
    }
  }
});

test('list aligns long versions and conflict messages with the heading', () => {
  const items = [
    { tool: 'codex', version: '100.12.0-beta.11', status: 'Installed (unbound) (PATH conflict)', lastResult: 'Reused' },
    { tool: 'pi', version: null, status: 'Not installed', lastResult: 'Not checked' },
  ];
  const [heading, first, second] = renderList(items).split('\n');
  assert.equal(first.indexOf('Installed'), heading.indexOf('Status'));
  assert.equal(first.indexOf('Reused'), heading.indexOf('Last update'));
  assert.equal(second.indexOf('Not checked'), heading.indexOf('Last update'));
});

test('prepending the Windows bin preserves the original PATH verbatim', () => {
  const bin = 'C:\\Users\\Example\\.agx\\bin';
  const current = '"C:\\Tools;Beta\\bin";C:\\Other Apps\\bin;;';
  const next = prependWindowsPath(current, bin);
  assert.equal(next, bin + ';' + current);
  assert.equal(prependWindowsPath(next, bin.toUpperCase()), next);
  assert.deepEqual(pathEntries(next, 'win32'), [bin, 'C:\\Tools;Beta\\bin', 'C:\\Other Apps\\bin']);
  assert.equal(prependWindowsPath('', bin), bin);
  const misplaced = current + '"' + bin.toUpperCase() + '\\";' + bin;
  assert.equal(prependWindowsPath(misplaced, bin), bin + ';' + current.slice(0, -1));
  assert.equal(prependWindowsPath('', 'D:\\User;Name'), '"D:\\User;Name"');
});

test('PATH checks normalize quotes, trailing slashes, casing, and same-dir .exe/.cmd conflicts', t => {
  assert.equal(pathKey('C:\\Users\\EXAMPLE\\.agx\\bin\\', 'win32'), 'c:\\users\\example\\.agx\\bin');
  assert.equal(pathKey('"c:/users/example/.agx/bin"', 'win32'), 'c:\\users\\example\\.agx\\bin');
  assert.deepEqual(pathEntries(' ; "C:\\Program Files\\agy\\bin" ; C:\\Tools\\ ; "" ', 'win32'), [
    'C:\\Program Files\\agy\\bin',
    'C:\\Tools\\',
  ]);

  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const vendorDir = path.join(layout.home, 'Program Files', 'agy', 'bin');
  const vendorExe = path.join(vendorDir, 'agy.exe');
  write(vendorExe, 'vendor');
  write(layout.managedBin('codex'), '@ECHO off\nREM managed by agx\n');
  write(
    layout.managedBin('agy'),
    `@ECHO off\nREM managed by agx\n"${vendorExe.toUpperCase()}" %*\nEXIT /B %ERRORLEVEL%\n`,
  );
  const ps1 = layout.managedBinVariants('agy')[1];
  write(ps1, `# managed by agx\n$t='${vendorExe.replaceAll("'", "''")}'\n`);
  layout.env.PATH = `"${layout.binDir.toUpperCase()}${path.sep}";"${vendorDir}${path.sep}"`;

  const state = loadState(layout);
  assert.equal(buildDoctor(ctx, state).binOnPath, true);
  assert.deepEqual(buildInfo(ctx, 'codex', { state }).conflicts, []);

  // Case-only difference in Windows launcher target still reports bound: true.
  const agyBefore = buildInfo(ctx, 'agy', { state });
  assert.equal(agyBefore.installed, true);
  assert.equal(agyBefore.bound, true);
  assert.deepEqual(agyBefore.conflicts, []);
  fs.unlinkSync(ps1);
  assert.equal(buildInfo(ctx, 'agy', { state }).bound, false);

  // Same directory containing both agy.cmd and a rogue agy.exe reports agy.exe as a conflict.
  const rogueInBin = path.join(layout.binDir, 'agy.exe');
  write(rogueInBin, 'rogue');
  assert.deepEqual(
    buildInfo(ctx, 'agy', { state }).conflicts.map(c => c.path),
    [rogueInBin],
  );
});

test('a replaced companion launcher stops the switch and restores the first launcher', t => {
  const { layout, platform } = fixture(t, 'win32');
  const [cmd, ps1] = layout.managedBinVariants('agy');
  const bind = target => platform.shims.bindNative('agy', target, undefined, () => {});
  bind('C:\\old\\agy.exe');
  const before = fs.readFileSync(cmd, 'utf8');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === cmd && !fs.readFileSync(cmd, 'utf8').includes('old')) write(ps1, 'custom');
  });
  assert.throws(() => bind('C:\\new\\agy.exe'), /Unrecognized launcher/);
  assert.equal(fs.readFileSync(cmd, 'utf8'), before);
  assert.equal(fs.readFileSync(ps1, 'utf8'), 'custom');
});

test('Windows bindNative attempts all rollbacks even when one restore fails', t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const [agyCmd, agyPs1] = layout.managedBinVariants('agy');
  write(agyCmd, '@ECHO off\nREM managed by agx\n"C:\\old\\agy.exe" %*\nEXIT /B %ERRORLEVEL%\n');
  write(
    agyPs1,
    "# managed by agx\n$t='C:\\old\\agy.exe'\nif ($MyInvocation.ExpectingInput) { $input | & $t @args } else { & $t @args }\nexit $LASTEXITCODE\n",
  );
  const origRename = fs.renameSync;
  let commitRan = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (commitRan && to === agyPs1) throw new Error('ps1 restore locked');
    return origRename(from, to);
  });
  assert.throws(
    () =>
      ctx.platform.shims.bindNative('agy', 'C:\\new\\agy.exe', 'C:\\old\\agy.exe', () => {
        commitRan = true;
        throw new Error('state write failed');
      }),
    /state write failed \(rollback failed: ps1 restore locked\)/,
  );
  // Even though .ps1 rollback threw, .cmd rollback still completed back to C:\old\agy.exe.
  assert.match(fs.readFileSync(agyCmd, 'utf8'), /C:\\old\\agy\.exe/);
});

test('a missing program stays enrolled after a failed scheduled repair until removal', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const state = loadState(layout);
  state.tools.codex = { management: 'managed', version: '1.0.0', verification: { status: 'passed' } };
  state.tools.pi = { management: 'disabled' };
  saveState(layout, state);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const failed = await updateTools(ctx, [], { scheduled: true });
  assert.equal(failed.results[0].ok, false);
  assert.equal(buildInfo(ctx, 'codex', { state: failed.state }).installed, false);
  assert.equal(failed.state.tools.codex.management, 'managed');
  assert.equal(failed.state.tools.codex.verification, undefined);
  const again = await updateTools(ctx, [], { scheduled: true });
  assert.deepEqual(
    again.results.map(r => r.tool),
    ['codex'],
  );
  assert.equal(fetch.mock.callCount(), 2);
  removeTool(ctx, 'codex');
  assert.deepEqual((await updateTools(ctx, [], { scheduled: true })).results, []);
  assert.equal(loadState(layout).tools.codex.management, 'disabled');
  assert.equal(fetch.mock.callCount(), 2);
});

test('model checks only run for successful, bound tools without a matching pass', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const state = loadState(layout);
  const claude = { tool: 'claude', ok: true, action: 'Reused' };
  const other = { management: 'managed', verification: { status: 'failed' } };
  state.tools.codex = other;
  state.tools.claude = { management: 'managed' };
  write(layout.claudeVendorEntry(), 'vendor');
  const check = result => verifyInstalledTools(ctx, state, [result]);
  assert.deepEqual(await check(claude), []);
  if (process.platform === 'win32') {
    const [cmd, ps1] = layout.managedBinVariants('claude');
    write(cmd, '@echo off\r\nREM managed by agx\r\necho {"result":"OK"}\r\n');
    write(ps1, '# managed by agx\n');
  } else write(layout.managedBin('claude'), '#!/bin/sh\n# managed by agx\necho \'{"result":"OK"}\'\n');
  for (const action of ['Failed', 'Deferred (in use)', 'Skipped']) {
    assert.deepEqual(await check({ ...claude, ok: action !== 'Failed', action }), []);
  }
  assert.equal(state.tools.claude.verification, undefined);
  assert.equal((await check(claude))[0]?.ok, true);
  const saved = loadState(layout).tools;
  assert.equal(saved.claude.verification.status, 'passed');
  assert.deepEqual(saved.codex, other);
  assert.deepEqual(await check(claude), []);
  state.tools.claude.verification.status = 'failed';
  assert.equal((await check(claude))[0]?.ok, true);
});

test('Claude removal finishes an old unbind and retries interrupted cleanup without deleting user files', async t => {
  const ctx = fixture(t);
  const { layout, platform } = ctx;
  const entry = layout.claudeVendorEntry();
  const version = '1.2.3';
  const dir = layout.claudeVersionsDir();
  const file = path.join(dir, version);
  const other = path.join(dir, '0.1.0');
  const old = path.join(dir, '1.2.2');
  const settings = path.join(layout.claudeHome(), 'settings.json');
  const hash = value => createHash('sha256').update(value).digest('hex');
  write(file, version);
  write(old, 'old');
  write(other, 'keep');
  write(settings, 'keep');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  if (layout.platform === 'win32') write(entry, version);
  else fs.symlinkSync(file, entry);
  const state = loadState(layout);
  state.tools.claude = {
    management: 'disabled',
    managedVersion: version,
    managedSha256: hash(version),
    pendingCleanup: [
      { version: '1.2.2', sha256: hash('old') },
      { version: '../settings.json', sha256: hash('keep') },
    ],
  };
  saveState(layout, state);
  const remove = dryRun => removeTool(ctx, 'claude', { dryRun });
  const preview = remove(true);
  assert.ok(preview.detail.includes(file) && preview.detail.includes(entry));
  assert.deepEqual(loadState(layout), state);
  platform.processes.findUsingPath = target => (target === old ? [{ pid: 123 }] : []);
  assert.throws(() => remove(), /in use/);
  assert.equal(loadState(layout).tools.claude.management, 'removing');
  assert.ok(fs.existsSync(entry) && fs.existsSync(old));
  platform.processes.findUsingPath = () => [];
  const unlink = fs.unlinkSync;
  const failure = t.mock.method(fs, 'unlinkSync', candidate => {
    if (candidate === file) throw new Error('interrupted');
    unlink(candidate);
  });
  assert.throws(() => remove(), /interrupted/);
  failure.mock.restore();
  assert.equal(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined);
  assert.deepEqual((await updateTools(ctx, [], { scheduled: true })).results, []);
  assert.equal(remove().action, 'Uninstalled');
  assert.ok(!fs.existsSync(file) && !fs.existsSync(old));
  const disabled = loadState(layout);
  assert.equal(remove().action, 'Not managed');
  assert.deepEqual(loadState(layout), disabled);
  assert.equal(disabled.tools.claude.management, 'disabled');
  for (const kept of [other, settings]) assert.equal(fs.readFileSync(kept, 'utf8'), 'keep');
});

test('Claude separates ownership of its entry from a reused version file', t => {
  const ctx = fixture(t);
  const { layout, platform } = ctx;
  const state = loadState(layout);
  const entry = layout.claudeVendorEntry();
  const file = path.join(layout.claudeVersionsDir(), '1.2.3');
  write(file, 'existing');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  if (layout.platform === 'win32') write(entry, 'existing');
  else fs.symlinkSync(file, entry);
  platform.processes.findUsingPath = () => [];
  for (const createdEntry of [undefined, false, true]) {
    state.tools.claude = {
      management: 'managed',
      managedVersion: '1.2.3',
      managedSha256: createHash('sha256').update('existing').digest('hex'),
      reusedRelease: true,
      createdEntry,
    };
    saveState(layout, state);
    platform.shims.writeToolLauncher(adapterByName('claude'));
    const removed = removeTool(ctx, 'claude');
    assert.equal(removed.action, createdEntry ? 'Uninstalled' : 'Unbound');
    assert.equal(fs.existsSync(entry), !createdEntry);
    assert.equal(fs.readFileSync(file, 'utf8'), 'existing');
  }
});

test('native removal refuses changed files even when the path is unchanged', t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const state = loadState(layout);
  const hash = createHash('sha256').update('owned').digest('hex');
  const agy = layout.vendorAgyCandidates()[0];
  const entry = layout.claudeVendorEntry();
  const version = path.join(layout.claudeVersionsDir(), '1.2.3');
  write(agy, 'changed');
  write(entry, 'owned');
  write(version, 'changed');
  state.tools.agy = { management: 'managed', boundTarget: agy, managedSha256: hash };
  state.tools.claude = { management: 'managed', managedVersion: '1.2.3', managedSha256: hash };
  saveState(layout, state);
  for (const tool of ['agy', 'claude']) {
    for (const dryRun of [true, false]) assert.throws(() => removeTool(ctx, tool, { dryRun }), /modified/);
  }
  assert.equal(fs.readFileSync(entry, 'utf8'), 'owned');
  assert.equal(fs.readFileSync(version, 'utf8'), 'changed');
  assert.equal(fs.readFileSync(agy, 'utf8'), 'changed');
  assert.deepEqual(loadState(layout), state);
});

test(
  'the vendor installer records agy ownership across reuse',
  { skip: process.platform !== 'linux' || !fs.existsSync('/bin/bash') },
  async t => {
    const ctx = fixture(t, 'linux', { PATH: '/usr/bin:/bin' });
    const { layout } = ctx;
    const scriptPath = path.join(layout.home, 'install.sh');
    write(
      scriptPath,
      `mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho 1.2.3\\n' > "$HOME/.local/bin/agy"
chmod +x "$HOME/.local/bin/agy"
`,
    );
    const install = () => runInstallers(ctx, loadState(layout), [adapterByName('agy')], { scriptPath });
    assert.equal((await install())[0].action, 'Installed');
    assert.equal((await install())[0].action, 'Reused');
    assert.equal(removeTool(ctx, 'agy').action, 'Uninstalled');
    assert.equal(fs.existsSync(layout.vendorAgyCandidates()[0]), false);
  },
);

test('managed agy removal drops the verified executable and launchers, leaving other copies alone', t => {
  const ctx = fixture(t);
  const { layout, platform } = ctx;
  const entry = layout.vendorAgyCandidates()[0];
  const alternative = path.join(layout.home, path.basename(entry));
  const data = path.join(layout.agyHome(), 'conversations', 'session');
  write(entry, 'owned');
  write(alternative, 'keep');
  write(data, 'keep');
  const state = loadState(layout);
  state.tools.agy = {
    management: 'managed',
    boundTarget: entry,
    managedSha256: createHash('sha256').update('owned').digest('hex'),
  };
  saveState(layout, state);
  platform.shims.bindNative('agy', entry, undefined, () => {});
  platform.processes.findUsingPath = () => [];
  assert.ok(removeTool(ctx, 'agy', { dryRun: true }).detail.includes(entry));
  assert.ok(fs.existsSync(entry));
  assert.equal(removeTool(ctx, 'agy').action, 'Uninstalled');
  for (const file of [...layout.managedBinVariants('agy'), entry]) {
    assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
  }
  assert.equal(removeTool(ctx, 'agy').action, 'Not managed');
  assert.equal(loadState(layout).tools.agy.lastResult, 'Uninstalled');
  for (const file of [alternative, data]) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

test('Claude retries busy releases on reuse and leaves changed or unrelated files intact', async t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  let state = loadState(layout);
  let version = '1.0.0';
  const hash = value => createHash('sha256').update(value).digest('hex');
  const dir = layout.claudeVersionsDir();
  const old = path.join(dir, version);
  ctx.platform.processes.findUsingPath = () => [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/latest')) return new Response(version);
    if (url.pathname.endsWith('/manifest.json')) {
      return Response.json({
        platforms: { ['win32-' + process.arch]: { checksum: hash(version), size: version.length } },
      });
    }
    return new Response(version);
  });
  t.mock.method(spawn, 'sync', file => ({ status: 0, stdout: fs.readFileSync(file, 'utf8'), stderr: '' }));
  assert.equal((await installOrUpdateTool('claude', ctx, state)).ok, true);
  write(path.join(dir, '0.9.0'), 'unrelated');
  const unlink = fs.unlinkSync;
  const busy = t.mock.method(fs, 'unlinkSync', file => {
    if (file === old) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlink(file);
  });
  version = '1.0.1';
  const upgraded = await installOrUpdateTool('claude', ctx, state);
  assert.equal(upgraded.ok, true, upgraded.detail);
  assert.match(upgraded.detail, /cleanup pending/);
  assert.deepEqual(state.tools.claude.pendingCleanup, [{ version: '1.0.0', sha256: hash('1.0.0') }]);
  busy.mock.restore();
  saveState(layout, state);
  state = loadState(layout);
  await installOrUpdateTool('claude', ctx, state, { dryRun: true });
  assert.ok(fs.existsSync(old));
  assert.equal((await installOrUpdateTool('claude', ctx, state)).action, 'Reused');
  assert.equal(fs.existsSync(old), false);
  assert.deepEqual(state.tools.claude.pendingCleanup, []);
  write(path.join(dir, '1.0.1'), 'replaced');
  version = '1.0.2';
  assert.equal((await installOrUpdateTool('claude', ctx, state)).ok, true);
  assert.equal(fs.readFileSync(path.join(dir, '1.0.1'), 'utf8'), 'replaced');
  assert.equal(fs.readFileSync(path.join(dir, '0.9.0'), 'utf8'), 'unrelated');
});

test('new profiles and stale PATH blocks preserve user content and are idempotent', t => {
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
  });
  for (const [shell, name] of [
    ['bash', '.bashrc'],
    ['zsh', '.zshrc'],
    ['fish', '.config/fish/config.fish'],
    ['sh', '.profile'],
  ]) {
    const ctx = fixture(t, 'linux', { SHELL: '/bin/' + shell });
    const { layout } = ctx;
    const file = path.join(layout.home, name);
    assert.equal(ctx.platform.profile.ensurePath(), true);
    const block = fs.readFileSync(file, 'utf8');
    write(file, '# before\n' + block.replaceAll('.agx', '.obsolete') + '# after\n');
    assert.equal(ctx.platform.profile.ensurePath(), true);
    assert.equal(ctx.platform.profile.ensurePath(), false);
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(content.startsWith('# before\n') && content.endsWith('# after\n'));
    assert.ok(content.includes('.agx'));
    assert.ok(!content.includes('.obsolete'));
    assert.equal(content.match(/>>> agx PATH >>>/g).length, 1);
    const damaged = '# >>> agx PATH >>>\nkeep this\n';
    write(file, damaged);
    assert.throws(() => ctx.platform.profile.ensurePath(), /Ambiguous/);
    assert.equal(fs.readFileSync(file, 'utf8'), damaged);
  }
});

test('sourcing a profile twice preserves literal PATH entries', { skip: process.platform === 'win32' }, t => {
  const ctx = fixture(t, 'linux', { SHELL: '/bin/sh' });
  const before = process.env.PATH;
  t.after(() => {
    process.env.PATH = before;
  });
  ctx.platform.profile.ensurePath();
  const { home, binDir } = ctx.layout;
  const original = home + '/*:/usr/bin:/bin';
  const check = spawnSync('/bin/sh', ['-c', '. ./.profile; . ./.profile; printf %s "$PATH"'], {
    cwd: home,
    env: { PATH: original },
    encoding: 'utf8',
  });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout, binDir + ':' + original);
});

test(
  'profile setup moves the launcher ahead of vendor exports and inherited duplicates',
  { skip: process.platform === 'win32' },
  t => {
    const ctx = fixture(t, 'linux', { SHELL: '/bin/sh' });
    const { layout, platform } = ctx;
    const { home, binDir, env } = layout;
    const vendor = layout.claudeVendorEntry();
    const local = path.dirname(vendor);
    write(vendor, '#!/bin/sh\necho vendor\n');
    platform.shims.writeToolLauncher(adapterByName('claude'));
    const initial = `${local}:${binDir}::${home}/*:${binDir}/:/bin:`;
    env.PATH = initial;
    const profile = path.join(home, '.profile');
    const login = path.join(home, '.bash_profile');
    const extra = 'export PATH="$HOME/.local/bin:$PATH"';
    write(login, extra + '\n');
    platform.profile.ensurePath();
    fs.appendFileSync(profile, extra + '\n');
    env.PATH = initial;
    assert.equal(platform.profile.ensurePath(), true);
    assert.equal(platform.profile.ensurePath(), false);
    assert.equal(env.PATH, `${binDir}:${local}::${home}/*:/bin:`);
    for (const file of [profile, login]) {
      const check = spawnSync('/bin/sh', ['-c', '. "$1"; . "$1"; command -v claude; printf %s "$PATH"', 'sh', file], {
        env: { HOME: home, PATH: initial },
        encoding: 'utf8',
      });
      assert.equal(check.status, 0, check.stderr);
      assert.equal(
        check.stdout,
        `${layout.managedBin('claude')}\n${binDir}:${local}:${local}:${local}::${home}/*:/bin:`,
      );
    }
  },
);

test('command lookup flags a vendor program only when it wins over the launcher', t => {
  const ctx = fixture(t);
  const { layout, platform } = ctx;
  const state = loadState(layout);
  const vendor = layout.claudeVendorEntry();
  write(vendor, 'vendor');
  platform.shims.writeToolLauncher(adapterByName('claude'));
  state.tools.claude = { management: 'managed' };
  layout.env.PATH = [path.dirname(vendor), layout.binDir].join(path.delimiter);
  const info = buildInfo(ctx, 'claude', { state });
  assert.equal(info.shadowedBy, vendor);
  assert.deepEqual(
    info.conflicts.map(c => c.path),
    [vendor],
  );
  assert.match(renderInfo(info), /PATH selects/);
  const report = buildDoctor(ctx, state);
  assert.equal(report.binOnPath, true);
  assert.match(renderDoctor(report), /claude.*bypasses/);
  assert.match(buildList(ctx, { state }).find(row => row.tool === 'claude').status, /launcher bypassed/);
  layout.env.PATH = [layout.binDir, path.dirname(vendor)].join(path.delimiter);
  assert.equal(buildInfo(ctx, 'claude', { state }).shadowedBy, null);
  assert.deepEqual(buildDoctor(ctx, state).conflicts, []);

  const other = path.join(layout.home, 'other', path.basename(vendor));
  write(other, 'another installation');
  layout.env.PATH += path.delimiter + path.dirname(other);
  assert.match(renderInfo(buildInfo(ctx, 'claude', { state })), /Other entries.*other/);
  assert.doesNotMatch(renderList(buildList(ctx, { state })), /PATH conflict|launcher bypassed/);
  const details = buildDoctor(ctx, state);
  assert.deepEqual(details.conflicts[0].paths, [other]);
  assert.doesNotMatch(renderDoctor(details), /PATH conflicts|bypasses/);
});

test(
  'PATH inspection distinguishes a competing command from a symlink to the launcher',
  { skip: process.platform === 'win32' },
  t => {
    const ctx = fixture(t);
    const { layout, platform } = ctx;
    const first = path.join(layout.home, 'external', 'codex');
    const launcher = layout.managedBin('codex');
    platform.shims.writeToolLauncher(adapterByName('codex'));
    write(first, '#!/bin/sh\nexit 1');
    layout.env.PATH = [path.dirname(first), layout.binDir].join(':');
    assert.equal(buildInfo(ctx, 'codex').shadowedBy, first);
    fs.unlinkSync(first);
    fs.symlinkSync(launcher, first);
    assert.equal(buildInfo(ctx, 'codex').shadowedBy, null);
    assert.deepEqual(buildInfo(ctx, 'codex').conflicts, []);
  },
);

test('auth remove still clears the credential when state.json is corrupt', async t => {
  const ctx = fixture(t);
  write(ctx.layout.stateFile, '{corrupt');
  const remove = t.mock.method(ctx.platform.credentials, 'remove', () => true);
  const { result, stateWarning } = await removeCredential(ctx, 'deepseek');
  assert.equal(result, true);
  assert.deepEqual(remove.mock.calls[0].arguments, ['deepseek']);
  assert.equal(fs.readFileSync(ctx.layout.stateFile, 'utf8'), '{corrupt');
  assert.match(stateWarning, /Cannot load/);
});

test('deferred reinstall keeps a previously disabled tool opted out until it completes', async t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const state = loadState(layout);
  state.tools.claude = { management: 'disabled', version: '1.0.0' };
  saveState(layout, state);
  write(layout.claudeVendorEntry(), 'binary');
  ctx.platform.processes.findUsingPath = () => [{ pid: 4242, exe: 'claude.exe' }];
  t.mock.method(globalThis, 'fetch', async () => new Response('1.0.1'));
  t.mock.method(spawn, 'sync', () => ({ status: 0, stdout: '1.0.0', stderr: '' }));
  const res = await installOrUpdateTool('claude', ctx, state);
  assert.equal(res.action, 'Deferred (in use)');
  assert.equal(state.tools.claude.management, 'disabled');
});

test('ensurePath reports dangling profile symlinks clearly', { skip: process.platform === 'win32' }, t => {
  const ctx = fixture(t, 'linux', { SHELL: '/bin/bash' });
  const { layout } = ctx;
  const rc = path.join(layout.home, '.bashrc');
  fs.symlinkSync(path.join(layout.home, 'missing-target'), rc);
  assert.throws(() => ctx.platform.profile.ensurePath(), /Broken profile symlink/);
});

test('verification follows provider settings and is cleared even while a provider is inactive', async t => {
  const ctx = fixture(t);
  const state = loadState(ctx.layout);
  const verification = {
    provider: 'deepseek',
    configuredModel: state.defaultModel,
    configuredEffort: state.reasoningEffort,
    status: 'passed',
    model: 'reported',
  };
  state.tools.pi = { verification };
  state.keyValidation = { provider: 'deepseek', ok: true };
  assert.match(modelStatusForTool('pi', state), /^Last check passed/);
  assert.match(modelStatusForTool('pi', state, true), /^Connected/);
  for (const patch of [{ defaultModel: 'other' }, { reasoningEffort: 'low' }]) {
    assert.match(modelStatusForTool('pi', { ...state, ...patch }), /^Unverified/);
  }
  const changed = structuredClone(state);
  configureProvider(changed, 'none', state.defaultModel, state.reasoningEffort);
  assert.equal(changed.keyValidation, null);
  assert.equal(changed.tools.pi.verification, undefined);
  state.provider = 'none';
  state.tools.codex = { verification: { status: 'passed' } };
  saveState(ctx.layout, state);
  t.mock.method(ctx.platform.credentials, 'remove', () => false);
  const result = await removeCredential(ctx, 'deepseek');
  assert.equal(result.stateWarning, null);
  const after = loadState(ctx.layout);
  assert.equal(after.keyValidation, null);
  assert.equal(after.tools.pi.verification, undefined);
  assert.equal(after.tools.codex.verification, undefined);
  assert.equal(after.provider, 'none');
});

test('an interrupted removal stays opted out across init and automatic repair until retried', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const state = loadState(layout);
  state.tools.codex = { management: 'managed' };
  for (const name of ['pi', 'opencode', 'claude', 'agy']) state.tools[name] = { management: 'disabled' };
  saveState(layout, state);
  ctx.platform.shims.writeToolLauncher({ name: 'codex' });
  const entry = layout.managedBin('codex');
  const unlink = fs.unlinkSync;
  const failure = t.mock.method(fs, 'unlinkSync', file => {
    if (file === entry) throw new Error('interrupted');
    return unlink(file);
  });
  assert.throws(() => removeTool(ctx, 'codex'), /interrupted/);
  failure.mock.restore();
  const pending = loadState(layout);
  const info = buildInfo(ctx, 'codex', { state: pending });
  assert.equal(info.managed, false);
  assert.equal(info.removalPending, true);
  assert.match(info.updater, /Retry agx remove codex/);
  assert.equal(buildList(ctx, { state: pending }).find(row => row.tool === 'codex').status, 'Removal pending');
  const network = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  t.mock.method(ctx.platform.profile, 'ensurePath', () => false);
  assert.deepEqual((await updateTools(ctx, [], { scheduled: true })).results, []);
  assert.deepEqual((await deployAll(ctx, pending, { noSchedule: true })).results, []);
  assert.equal((await updateTools(ctx, ['codex'])).results[0].action, 'Skipped');
  assert.equal(network.mock.callCount(), 0);
  assert.equal((await installOrUpdateTool('codex', ctx, pending)).ok, false);
  assert.equal(pending.tools.codex.management, 'removing');
  assert.equal(removeTool(ctx, 'codex').action, 'Unbound');
  const after = loadState(layout);
  assert.equal(after.tools.codex.management, 'disabled');
  assert.equal(fs.existsSync(entry), false);
});

test('preview and execution reject launcher conflicts before the first download', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  for (const platform of ['win32', 'linux']) {
    const ctx = fixture(t, platform);
    const { layout } = ctx;
    const state = loadState(layout);
    state.tools.codex = { management: 'managed' };
    saveState(layout, state);
    for (const entry of [
      layout.managedBinVariants('codex').at(-1),
      path.join(layout.libDir, platform === 'win32' ? 'run-update.cmd' : 'run-update.sh'),
    ]) {
      write(entry, 'unrelated');
      for (const dryRun of [true, false]) {
        await assert.rejects(installOrUpdateTool('codex', ctx, state, { dryRun }), /Unrecognized launcher/);
        await assert.rejects(updateTools(ctx, [], { dryRun }), /Unrecognized launcher/);
        await assert.rejects(deployAll(ctx, state, { dryRun, noSchedule: true }), /Unrecognized launcher/);
      }
      assert.equal(fs.readFileSync(entry, 'utf8'), 'unrelated');
      fs.unlinkSync(entry);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('an older state can unbind a missing default vendor executable', { skip: process.platform === 'win32' }, t => {
  const ctx = fixture(t, 'linux');
  const { layout } = ctx;
  write(layout.stateFile, JSON.stringify({ schemaVersion: 2, tools: { agy: { installed: true } } }));
  fs.mkdirSync(layout.binDir);
  fs.symlinkSync(layout.vendorAgyCandidates()[0], layout.managedBin('agy'));
  assert.equal(removeTool(ctx, 'agy').action, 'Unbound');
  assert.equal(fs.lstatSync(layout.managedBin('agy'), { throwIfNoEntry: false }), undefined);
});

test('native symlinks pointing elsewhere are preserved', { skip: process.platform === 'win32' }, async t => {
  const ctx = fixture(t, 'linux');
  const { layout } = ctx;
  const state = loadState(layout);
  saveState(layout, state);
  const other = path.join(layout.home, 'custom', 'agy');
  layout.env.PATH = path.dirname(other);
  write(other, 'keep');
  write(layout.vendorAgyCandidates()[0], 'vendor');
  fs.symlinkSync(other, layout.managedBin('agy'));
  await assert.rejects(installOrUpdateTool('agy', ctx, state, { dryRun: true }), /Unrecognized launcher/);
  assert.throws(() => removeTool(ctx, 'agy'), /Unrecognized launcher/);
  fs.unlinkSync(layout.vendorAgyCandidates()[0]);
  assert.throws(() => removeTool(ctx, 'agy'), /Unrecognized launcher/);
  assert.equal(fs.readlinkSync(layout.managedBin('agy')), other);
  assert.equal(loadState(layout).tools.agy, undefined);
});

test(
  'a missing native target can be rebound or removed without blocking other updates',
  { skip: process.platform === 'win32' },
  async t => {
    const ctx = fixture(t, 'linux');
    const { layout } = ctx;
    const state = loadState(layout);
    const vendor = path.join(layout.home, 'agy');
    const entry = layout.managedBin('agy');
    const install = () => runInstallers(ctx, state, [adapterByName('agy')], {});
    write(vendor, '#!/bin/sh\necho 1.0.0\n');
    assert.equal((await install())[0].ok, true);
    assert.equal(loadState(layout).tools.agy.boundTarget, vendor);
    fs.unlinkSync(vendor);
    state.tools.codex = { management: 'managed' };
    saveState(layout, state);
    t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
    for (const names of [[], ['codex']]) {
      const result = await updateTools(ctx, names, { scheduled: true });
      assert.deepEqual(
        result.results.map(r => r.tool),
        ['codex'],
      );
      assert.equal(fs.readlinkSync(entry), vendor);
    }
    const next = layout.vendorAgyCandidates()[0];
    write(next, '#!/bin/sh\necho 1.0.1\n');
    await updateTools(ctx, [], { scheduled: true });
    assert.equal(fs.readlinkSync(entry), next);
    assert.equal(loadState(layout).tools.agy.boundTarget, next);
    assert.equal(loadState(layout).tools.agy.version, null);
    assert.equal(buildInfo(ctx, 'agy', { state: loadState(layout) }).version, null);
    fs.unlinkSync(next);
    assert.equal(removeTool(ctx, 'agy').action, 'Unbound');
    assert.equal(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined);
  },
);

test('native discovery ignores aliases of the managed launcher', { skip: process.platform === 'win32' }, async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const vendor = path.join(layout.home, 'agy');
  const alias = layout.vendorAgyCandidates()[0];
  write(vendor, '#!/bin/sh\necho 1.0.0\n');
  await runInstallers(ctx, loadState(layout), [adapterByName('agy')], {});
  const entry = layout.managedBin('agy');
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(entry, alias);
  layout.env.PATH = path.dirname(alias);
  assert.equal(adapterByName('agy').resolveBin(layout), null);
  const { state } = await updateTools(ctx, [], { scheduled: true });
  assert.equal(fs.realpathSync(entry), fs.realpathSync(vendor));
  assert.equal(buildInfo(ctx, 'agy', { state }).program, vendor);
});

test('native bindings survive PATH changes and a failed refresh can still be removed', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const name = process.platform === 'win32' ? 'agy.cmd' : 'agy';
  const old = path.join(layout.home, name);
  const next = path.join(layout.home, 'other', name);
  const entries = layout.managedBinVariants('agy');
  const read = () =>
    entries.map(file => (process.platform === 'win32' ? fs.readFileSync(file, 'utf8') : fs.readlinkSync(file)));
  const check = t.mock.method(spawn, 'sync', () => ({ status: 0, stdout: '1.0.0' }));
  write(old, 'old');
  const install = () => runInstallers(ctx, loadState(layout), [adapterByName('agy')], {});
  await install();
  const original = read();
  write(next, 'next');
  layout.env.PATH = path.dirname(next);
  const refresh = () => updateTools(ctx, [], { scheduled: true });
  const { state } = await refresh();
  const info = buildInfo(ctx, 'agy', { state });
  assert.equal(info.program, old);
  assert.equal(info.bound, true);
  assert.equal(info.version, '1.0.0');
  assert.deepEqual(
    info.conflicts.map(c => c.path),
    [next],
  );
  assert.equal(buildList(ctx, { state }).find(r => r.tool === 'agy').version, '1.0.0');
  assert.deepEqual(read(), original);
  assert.equal(check.mock.callCount(), 1);
  await install();
  assert.equal(check.mock.calls.at(-1).arguments[0], old);

  fs.unlinkSync(old);
  assert.equal(buildInfo(ctx, 'agy', { state }).version, null);
  const before = loadState(layout).tools.agy;
  const rename = fs.renameSync;
  for (const blocked of [layout.stateFile, entries.at(-1)]) {
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === blocked) throw new Error('write failed');
      return rename(from, to);
    });
    const failed = await refresh();
    fault.mock.restore();
    assert.equal(failed.results[0].ok, false);
    assert.match(failed.results[0].detail, /write failed/);
    assert.deepEqual(read(), original);
    assert.deepEqual(failed.state.tools.agy, before);
    assert.deepEqual(loadState(layout).tools.agy, before);
  }
  const replacement = await refresh();
  assert.equal(replacement.state.tools.agy.boundTarget, next);
  assert.equal(replacement.state.tools.agy.version, null);
  assert.ok(read().every(text => text.includes(next)));
  assert.equal(removeTool(ctx, 'agy').action, 'Unbound');
  for (const file of entries) assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(next, 'utf8'), 'next');
});

test('a failed first binding leaves no orphaned launchers', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  write(layout.vendorAgyCandidates()[0], 'vendor');
  const state = loadState(layout);
  state.tools.agy = { management: 'managed' };
  saveState(layout, state);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === layout.stateFile) throw new Error('write failed');
    return rename(from, to);
  });
  const { results } = await updateTools(ctx, [], { scheduled: true });
  assert.equal(results[0].ok, false);
  t.mock.method(spawn, 'sync', () => ({ status: 0, stdout: '1.0.0' }));
  await assert.rejects(runInstallers(ctx, state, [adapterByName('agy')], {}), /write failed/);
  assert.deepEqual(state.tools.agy, { management: 'managed' });
  assert.deepEqual(loadState(layout).tools.agy, state.tools.agy);
  for (const file of layout.managedBinVariants('agy')) {
    assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
  }
});

function npmFixture(t) {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const dir = layout.appDir('codex');
  const state = loadState(layout);
  const name = '@openai/codex';
  const version = '1.2.3';
  const bin = prefix => path.join(prefix, 'node_modules', '.bin', 'codex.cmd');
  const install = (prefix, version) => {
    write(path.join(prefix, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
    write(bin(prefix), version);
  };
  write(path.join(layout.home, 'npm.cmd'), 'mock');
  const log = path.join(layout.home, 'installs');
  install(path.join(layout.home, 'release'), version);
  write(
    path.join(layout.home, 'node_modules/npm/bin/npm-cli.js'),
    `
    const fs = require('node:fs');
    if (process.argv[2] !== 'install') process.exit(1);
    fs.appendFileSync(${JSON.stringify(log)}, 'x');
    fs.cpSync(${JSON.stringify(path.join(layout.home, 'release'))}, process.cwd(), { recursive: true });
  `,
  );
  write(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'agx-codex',
      private: true,
      description: 'Managed by agx',
      dependencies: { [name]: '1.0.0' },
    }),
  );
  install(dir, '1.0.0');
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      name,
      'dist-tags': { latest: version },
      versions: { [version]: { name, version } },
    }),
  );
  ctx.platform.processes.findUsingPath = () => [];
  t.mock.method(spawn, 'sync', file => ({ status: 0, stdout: fs.readFileSync(file, 'utf8') }));
  return { ctx, state, dir, entry: bin(dir), log };
}

test('setup reports enabled tools in order and skips installation when current', async t => {
  const { ctx, state } = npmFixture(t);
  ctx.platform.profile.ensurePath = () => {};
  for (const name of ['pi', 'opencode', 'claude', 'agy']) state.tools[name] = { management: 'disabled' };
  const steps = [];
  const setup = () => deployAll(ctx, state, { noSchedule: true, progress: message => steps.push(message) });
  const { results } = await setup();
  assert.equal(results[0].ok, true, results[0].detail);
  assert.deepEqual(steps, [
    '[1/1] Checking Codex',
    '[1/1] Installing Codex 1.2.3 via npm',
    '[1/1] Verifying Codex',
    'Configuring launchers',
    'Configuring PATH',
    'Checking previous installations',
  ]);
  steps.length = 0;
  assert.equal((await setup()).results[0].action, 'Reused');
  assert.deepEqual(steps, [
    '[1/1] Checking Codex',
    'Configuring launchers',
    'Configuring PATH',
    'Checking previous installations',
  ]);
});

test('repair checks a damaged prefix for busy processes before and after staging', async t => {
  const { ctx, state, entry, log } = npmFixture(t);
  fs.unlinkSync(entry);
  const info = buildInfo(ctx, 'codex', { state });
  assert.equal(info.installed, true);
  assert.equal(info.healthy, false);
  for (const busyAt of [1, 2]) {
    let calls = 0;
    ctx.platform.processes.findUsingPath = () => (++calls === busyAt ? [{ pid: 515 }] : []);
    const result = await installOrUpdateTool('codex', ctx, state);
    assert.equal(result.action, 'Deferred (in use)');
    assert.equal(calls, busyAt);
    assert.equal(fs.existsSync(entry), false);
    assert.equal(fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0, busyAt - 1);
  }
  state.tools.codex = { management: 'removing' };
  ctx.platform.processes.findUsingPath = () => [];
  const result = await installOrUpdateTool('codex', ctx, state);
  assert.equal(result.ok, true, result.detail);
  assert.equal(state.tools.codex.management, 'managed');
});

test('failed npm replacement reports the actual installation and preserves an unrestored backup', async t => {
  const { ctx, state, dir, entry } = npmFixture(t);
  const rename = fs.renameSync;
  let blockRestore = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === dir && from.startsWith(ctx.layout.stagingDir)) throw new Error('placement failed');
    if (blockRestore && to === dir && from.startsWith(ctx.layout.backupsDir)) throw new Error('restore failed');
    return rename(from, to);
  });
  const restored = await installOrUpdateTool('codex', ctx, state);
  assert.match(restored.action, /kept existing/);
  assert.equal(fs.readFileSync(entry, 'utf8'), '1.0.0');
  blockRestore = true;
  const failed = await installOrUpdateTool('codex', ctx, state);
  assert.match(failed.action, /rollback incomplete/);
  assert.equal(buildInfo(ctx, 'codex', { state }).installed, false);
  assert.equal(state.tools.codex.version, null);
  const [backup] = fs.readdirSync(ctx.layout.backupsDir);
  const previous = path.join(ctx.layout.backupsDir, backup, 'previous');
  assert.ok(failed.detail.includes(previous));
  assert.equal(fs.readFileSync(path.join(previous, path.relative(dir, entry)), 'utf8'), '1.0.0');
});

test('rollback never removes an unexpected destination', async t => {
  const { ctx, state, dir } = npmFixture(t);
  const rename = fs.renameSync;
  const note = path.join(dir, 'keep');
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === dir && from.startsWith(ctx.layout.stagingDir)) {
      write(note, 'unrelated');
      throw new Error('occupied');
    }
    return rename(from, to);
  });
  const failed = await installOrUpdateTool('codex', ctx, state);
  assert.match(failed.action, /rollback incomplete/);
  assert.equal(fs.readFileSync(note, 'utf8'), 'unrelated');
});

test('Claude preserves unrelated releases and entries and rolls back a failed switch', async t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const state = loadState(layout);
  let latest = '1.0.0';
  const entry = layout.claudeVendorEntry();
  const target = path.join(layout.claudeVersionsDir(), latest);
  ctx.platform.processes.findUsingPath = () => [];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/latest')) return new Response(latest);
    if (url.pathname.endsWith('/manifest.json')) {
      const checksum = createHash('sha256').update(latest).digest('hex');
      return Response.json({ platforms: { ['win32-' + process.arch]: { checksum } } });
    }
    return new Response(latest);
  });
  let failSwitch = false;
  t.mock.method(spawn, 'sync', file => {
    const stdout = fs.readFileSync(file, 'utf8');
    return { status: failSwitch && file === entry && stdout === latest ? 1 : 0, stdout };
  });
  const install = () => installOrUpdateTool('claude', ctx, state);
  write(entry, 'custom');
  assert.match((await install()).detail, /modified Claude entry/);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'custom');
  fs.unlinkSync(entry);
  write(target, 'keep');
  assert.match((await install()).detail, /modified Claude release/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  assert.equal(fs.existsSync(entry), false);
  write(target, latest);
  const before = fs.statSync(target);
  assert.equal((await install()).ok, true);
  assert.equal(fs.statSync(target).ino, before.ino);
  latest = '1.0.1';
  failSwitch = true;
  assert.equal((await install()).ok, false);
  assert.equal(fs.readFileSync(entry, 'utf8'), '1.0.0');
  assert.equal(fs.readFileSync(target, 'utf8'), '1.0.0');
  assert.deepEqual(fs.readdirSync(layout.claudeVersionsDir()), ['1.0.0']);
  assert.deepEqual(fs.readdirSync(path.dirname(entry)), ['claude.exe']);
  failSwitch = false;
  assert.equal((await install()).ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), '1.0.0');
  // A failed historical lookup never authorizes replacement, even if both local copies agree.
  delete state.tools.claude.managedSha256;
  delete state.tools.claude.reusedRelease;
  const origFetch = globalThis.fetch;
  latest = '1.0.3';
  for (const status of [404, 503]) {
    globalThis.fetch = async input =>
      new URL(input).pathname.endsWith('/1.0.1/manifest.json') ? new Response('', { status }) : origFetch(input);
    const blocked = await install();
    assert.equal(blocked.ok, false);
    assert.match(blocked.detail, /official manifest/);
    assert.equal(fs.readFileSync(entry, 'utf8'), '1.0.1');
    assert.equal(fs.readFileSync(path.join(layout.claudeVersionsDir(), '1.0.1'), 'utf8'), '1.0.1');
  }
  globalThis.fetch = origFetch;
  latest = '1.0.4';
  state.tools.claude.managedSha256 = createHash('sha256').update('1.0.1').digest('hex');
  write(entry, 'modified');
  assert.match((await install()).detail, /modified Claude entry/);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'modified');
});

test('Claude adopts verified entries and retains pre-existing releases across updates', async t => {
  let latest = '1.2.3';
  const hash = value => createHash('sha256').update(value).digest('hex');
  const platforms = ['win32', ...(process.platform === 'win32' ? [] : ['linux'])];
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/latest')) return new Response(latest);
    if (!url.pathname.endsWith('/manifest.json')) return new Response(latest);
    const version = url.pathname.split('/').at(-2);
    const keys = ['win32-' + process.arch, 'linux-' + process.arch, 'linux-' + process.arch + '-musl'];
    return Response.json({ platforms: Object.fromEntries(keys.map(key => [key, { checksum: hash(version) }])) });
  });
  t.mock.method(spawn, 'sync', file => ({ status: 0, stdout: fs.readFileSync(file, 'utf8'), stderr: '' }));
  for (const platform of platforms) {
    latest = '1.2.3';
    const ctx = fixture(t, platform);
    const { layout } = ctx;
    const state = loadState(layout);
    const entry = layout.claudeVendorEntry();
    const old = path.join(layout.claudeVersionsDir(), latest);
    const install = dryRun => installOrUpdateTool('claude', ctx, state, { dryRun });
    ctx.platform.processes.findUsingPath = () => [];
    write(old, latest);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    if (platform === 'win32') write(entry, latest);
    else fs.symlinkSync(old, entry);
    assert.equal((await install(false)).action, 'Reused');
    assert.equal(state.tools.claude.managedSha256, hash(latest));
    assert.equal(state.tools.claude.reusedRelease, true);
    saveState(layout, state);
    latest = '1.2.4';
    assert.equal((await install(true)).action, 'Would update');
    const result = await updateTools(ctx, ['claude'], { scheduled: true });
    assert.equal(result.results[0].action, 'Updated');
    assert.equal(fs.readFileSync(entry, 'utf8'), latest);
    assert.equal(fs.readFileSync(old, 'utf8'), '1.2.3');
    assert.equal(result.state.tools.claude.reusedRelease, false);
    write(entry, '1.2.4 modified');
    const preview = await installOrUpdateTool('claude', ctx, result.state, { dryRun: true });
    assert.equal(preview.ok, false);
    assert.equal(preview.action, 'Blocked');
  }
});

test('unverified external Claude installations stay outside scheduled updates', async t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const state = loadState(layout);
  write(layout.claudeVendorEntry(), 'locally modified');
  t.mock.method(spawn, 'sync', () => ({ status: 0, stdout: '1.0.0' }));
  const fetch = t.mock.method(globalThis, 'fetch', async input =>
    String(input).endsWith('/latest')
      ? new Response('1.0.0')
      : Response.json({ platforms: { ['win32-' + process.arch]: { checksum: '0'.repeat(64) } } }),
  );
  const [attempt] = await runInstallers(ctx, state, [adapterByName('claude')], {});
  assert.equal(attempt.ok, false);
  assert.equal(buildInfo(ctx, 'claude', { state: loadState(layout) }).managed, false);
  assert.deepEqual((await updateTools(ctx, [], { scheduled: true })).results, []);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(fs.readFileSync(layout.claudeVendorEntry(), 'utf8'), 'locally modified');
  assert.equal(fs.existsSync(layout.managedBin('claude')), false);
});

test('Claude defers when a process starts during download', async t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  let downloading = false;
  ctx.platform.processes.findUsingPath = () => (downloading ? [{ pid: 123 }] : []);
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/latest')) return new Response('1.2.3');
    if (url.pathname.endsWith('/manifest.json')) {
      const checksum = createHash('sha256').update('1.2.3').digest('hex');
      return Response.json({ platforms: { ['win32-' + process.arch]: { checksum } } });
    }
    downloading = true;
    return new Response('1.2.3');
  });
  const result = await installOrUpdateTool('claude', ctx, loadState(layout));
  assert.equal(result.action, 'Deferred (in use)');
  assert.deepEqual(fs.readdirSync(layout.claudeVersionsDir()), []);
  assert.equal(fs.existsSync(layout.claudeVendorEntry()), false);
});

test('verified tools keep reported and configured settings distinct', t => {
  const state = loadState(fixture(t).layout);
  const cases = [
    [
      'pi',
      [
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            model: 'actual',
            thinkingLevel: 'medium',
            content: [{ type: 'text', text: 'OK' }],
          },
        },
      ],
    ],
    [
      'codex',
      [
        { type: 'turn_context', payload: { model: 'actual', effort: 'medium' } },
        { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } },
        { type: 'turn.completed' },
      ],
    ],
    [
      'opencode',
      [
        { type: 'message.updated', properties: { info: { role: 'assistant', modelID: 'actual', variant: 'medium' } } },
        { type: 'text', part: { text: 'OK' } },
      ],
    ],
    ['claude', [{ result: 'OK', modelUsage: { 'actual[1m]': {} }, effort: 'medium' }]],
  ];
  for (const [name, events] of cases) {
    const result = adapterByName(name).parseVerifyOutput(events.map(event => JSON.stringify(event)).join('\n'));
    assert.equal(result.ok, true);
    const verification = {
      provider: state.provider,
      configuredModel: state.defaultModel,
      configuredEffort: state.reasoningEffort,
      status: 'passed',
      model: result.model,
      effort: result.effort,
    };
    state.tools[name] = { verification };
    assert.equal(modelStatusForTool(name, state, true), 'Connected (reported model: actual, reported effort: medium)');
    verification.effort = null;
    assert.match(modelStatusForTool(name, state, true), /reported model: actual, configured effort: high/);
    verification.model = null;
    assert.match(modelStatusForTool(name, state, true), /configured model: deepseek-flash, configured effort: high/);
    assert.match(modelStatusForTool(name, state, false), /^Unverified.*key unavailable/);
  }
});

test('a locked keyring blocks saves, reads and removal until unlocked', { skip: process.platform !== 'linux' }, t => {
  const { layout, platform } = fixture(t);
  const { credentials } = platform;
  const flag = path.join(layout.home, 'locked');
  const called = path.join(layout.home, 'called');
  write(flag, 'yes');
  write(
    path.join(layout.home, 'secret-tool'),
    `#!/bin/sh
echo "$1" >> "${called}"
exit 1
`,
  );
  write(
    path.join(layout.home, 'busctl'),
    `#!/bin/sh
if [ "$2" = call ]; then echo 'o "/org/freedesktop/secrets/collection/login"'
elif [ -f "${flag}" ]; then echo 'b true'
else echo 'b false'; fi
`,
  );
  assert.equal(credentials.status().available, false);
  assert.throws(() => credentials.read(), /locked/);
  assert.throws(() => credentials.save('fixture'), /locked/);
  assert.throws(() => credentials.remove(), /locked/);
  assert.equal(fs.existsSync(called), false);
  fs.unlinkSync(flag);
  assert.equal(credentials.status().backend, 'secret-tool');
  assert.equal(credentials.read(), null);
  assert.equal(fs.readFileSync(called, 'utf8').trim(), 'lookup');
  write(flag, 'yes');
  assert.equal(credentials.status().available, false);
});

test(
  'Linux distinguishes unavailable or temporary keyrings from persistent storage',
  { skip: process.platform !== 'linux' },
  t => {
    const { layout, platform } = fixture(t);
    const store = platform.credentials;
    write(path.join(layout.home, 'systemd-creds'), '#!/bin/sh\necho "unrecognized option --user" >&2\nexit 1\n');
    assert.match(store.status().detail, /systemd-creds --user/);
    write(path.join(layout.home, 'secret-tool'), '#!/bin/sh\nexit 1\n');
    const gdbus = path.join(layout.home, 'gdbus');
    write(gdbus, '#!/bin/sh\nexit 1\n');
    assert.equal(store.status().available, false);
    write(
      gdbus,
      `#!/bin/sh
echo "(objectpath '/org/freedesktop/secrets/collection/session',)"
`,
    );
    assert.match(store.status().detail, /temporary/);
    assert.throws(() => store.save('fixture'), /temporary/);
    assert.throws(() => store.remove(), /temporary/);
    write(
      gdbus,
      `#!/bin/sh
case "$*" in
  *ReadAlias*) echo "(objectpath '/org/freedesktop/secrets/collection/login',)" ;;
  *) echo '(<false>,)' ;;
esac
`,
    );
    assert.equal(store.status().backend, 'secret-tool');
    assert.equal(fs.existsSync(layout.credsDir), false);
  },
);

test(
  'a D-Bus outage preserves the keyring selection and verification state',
  { skip: process.platform !== 'linux' },
  async t => {
    const ctx = fixture(t);
    const {
      layout,
      platform: { credentials },
    } = ctx;
    const bus = path.join(layout.home, 'busctl');
    const marker = path.join(layout.credsDir, 'deepseek.keyring');
    const probe = `#!/bin/sh
if [ "$2" = call ]; then echo 'o "/org/freedesktop/secrets/collection/login"'
else echo 'b false'; fi
`;
    write(bus, probe);
    write(path.join(layout.home, 'secret-tool'), '#!/bin/sh\nexit 1\n');
    assert.throws(() => credentials.save('fixture'), /save failed/);
    assert.equal(fs.existsSync(marker), false);
    write(
      path.join(layout.home, 'secret-tool'),
      `#!/bin/sh
if [ "$1" = store ]; then
  read -r input
  [ "$input" = fixture ] || exit 1
fi
exit 0
`,
    );
    const validation = { ok: true, at: new Date().toISOString(), provider: 'deepseek' };
    await saveValidatedCredential(ctx, 'deepseek', 'fixture', validation);
    assert.equal(fs.statSync(marker).size, 0);
    write(bus, '#!/bin/sh\nexit 1\n');
    write(path.join(layout.home, 'systemd-creds'), '#!/bin/sh\necho probe\n');
    const offline = createContext({ layout });
    assert.equal(offline.platform.credentials.status().available, false);
    assert.throws(() => offline.platform.credentials.read(), /D-Bus/);
    assert.throws(() => offline.platform.credentials.save('replacement'), /D-Bus/);
    await assert.rejects(removeCredential(offline, 'deepseek'), /D-Bus/);
    assert.deepEqual(loadState(layout).keyValidation, validation);
    assert.equal(fs.existsSync(layout.credentialFile()), false);
    write(bus, probe);
    assert.equal(offline.platform.credentials.status().backend, 'secret-tool');
    assert.equal((await removeCredential(offline, 'deepseek')).result, true);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(loadState(layout).keyValidation, null);
  },
);

test('a known keyring with an unreadable lock state blocks fallback', { skip: process.platform !== 'linux' }, t => {
  const {
    layout,
    platform: { credentials },
  } = fixture(t);
  write(path.join(layout.home, 'secret-tool'), '#!/bin/sh\nexit 1\n');
  write(path.join(layout.home, 'systemd-creds'), '#!/bin/sh\necho probe\n');
  write(
    path.join(layout.home, 'busctl'),
    `#!/bin/sh
if [ "$2" = call ]; then echo 'o "/org/freedesktop/secrets/collection/login"'
else exit 1; fi
`,
  );
  assert.equal(credentials.status().available, false);
  assert.throws(() => credentials.save('fixture'), /Cannot determine/);
  assert.throws(() => credentials.remove(), /Cannot determine/);
  assert.equal(fs.existsSync(layout.credsDir), false);
});

test('native removal rechecks the recorded file after process checks', t => {
  const ctx = fixture(t);
  const { layout, platform } = ctx;
  const target = layout.vendorAgyCandidates()[0];
  const state = loadState(layout);
  write(target, 'owned');
  state.tools.agy = {
    management: 'managed',
    boundTarget: target,
    managedSha256: createHash('sha256').update('owned').digest('hex'),
  };
  saveState(layout, state);
  platform.processes.findUsingPath = () => {
    write(target, 'updated');
    return [];
  };
  assert.throws(() => removeTool(ctx, 'agy'), /changed|modified/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'updated');
  assert.equal(loadState(layout).tools.agy.management, 'removing');
});
