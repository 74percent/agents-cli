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
import { replaceInstallation } from '../dist/installers/common.js';
import { onWindows, skipOnWindows, skipUnlessLinuxWithBash } from './support.mjs';
import { loadState, saveState } from '../dist/core/state.js';
import { prependWindowsPath } from '../dist/platform/win32.js';
import { pathEntries, pathKey } from '../dist/core/system.js';
import {
  buildDoctor,
  buildInfo,
  buildList,
  createContext,
  deployAll,
  ensureLaunchers,
  installOrUpdateTool,
  acceptInstallation,
  removeTool,
  renderDoctor,
  renderInfo,
  renderList,
  runInstallers,
  updateTools,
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

test('directory-only fallback never evicts a stale directory', async t => {
  const { layout } = fixture(t);
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'no-kernel-lock' });
  try {
    const release = await acquireLock(layout, { waitMs: 0 });
    await assert.rejects(acquireLock(layout, { waitMs: 0 }), LockBusyError);
    await release();
    for (const name of ['update.lock.d/owner.json']) {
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

test('transient Windows rename failures during replacement are retried', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx replace '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staged = path.join(dir, 'next');
  const dest = path.join(dir, 'dest');
  fs.mkdirSync(staged);
  fs.writeFileSync(path.join(staged, 'v'), '2');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'v'), '1');
  const rename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injected && from === staged && to === dest) {
      injected = true;
      const err = new Error('EPERM: operation not permitted');
      err.code = 'EPERM';
      throw err;
    }
    return rename(from, to);
  });
  replaceInstallation(staged, dest, path.join(dir, 'bak-'), () => {});
  assert.equal(fs.readFileSync(path.join(dest, 'v'), 'utf8'), '2');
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
    assert.match(content, /SET "AGX_SCHEDULED=1"/);
    if (!onWindows) continue;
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
    assert.deepEqual(JSON.parse(r.stdout), ['update']);
  }
});

test('launcher writes refuse unknown files before changing the companion shim', async t => {
  for (const platform of ['win32', 'linux']) {
    const ctx = fixture(t, platform);
    const { layout } = ctx;
    const entry = layout.managedBinVariants('agx').at(-1);
    write(entry, 'custom command\n');
    await assert.rejects(updateTools(ctx, [], {}), /Unrecognized launcher/);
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

test('a missing program stays enrolled after a failed repair until removal', async t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const state = loadState(layout);
  state.tools.codex = { management: 'managed', version: '1.0.0' };
  state.tools.pi = { management: 'disabled' };
  saveState(layout, state);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const failed = await updateTools(ctx, [], {});
  assert.equal(failed.results[0].ok, false);
  assert.equal(buildInfo(ctx, 'codex', { state: failed.state }).installed, false);
  assert.equal(failed.state.tools.codex.management, 'managed');
  const again = await updateTools(ctx, [], {});
  assert.deepEqual(
    again.results.map(r => r.tool),
    ['codex'],
  );
  assert.equal(fetch.mock.callCount(), 2);
  removeTool(ctx, 'codex');
  assert.deepEqual((await updateTools(ctx, [], {})).results, []);
  assert.equal(loadState(layout).tools.codex.management, 'disabled');
  assert.equal(fetch.mock.callCount(), 2);
});

test('native removal refuses changed files even when the path is unchanged', t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const state = loadState(layout);
  const hash = createHash('sha256').update('owned').digest('hex');
  const agy = layout.vendorAgyCandidates()[0];
  write(agy, 'changed');
  state.tools.agy = { management: 'managed', boundTarget: agy, managedSha256: hash };
  saveState(layout, state);
  for (const dryRun of [true, false]) assert.throws(() => removeTool(ctx, 'agy', { dryRun }), /modified/);
  assert.equal(fs.readFileSync(agy, 'utf8'), 'changed');
  assert.deepEqual(loadState(layout), state);
});

test('the vendor installer records agy ownership across reuse', skipUnlessLinuxWithBash, async t => {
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
});

test('agx update delegates agy updates to the vendor updater and verifies the result', skipOnWindows, async t => {
  const ctx = fixture(t, 'linux', { PATH: '/usr/bin:/bin' });
  const { layout, platform } = ctx;
  const entry = layout.vendorAgyCandidates()[0];
  const next = path.join(layout.home, 'next-agy');
  write(
    entry,
    `#!/bin/sh
if [ "$1" = "update" ]; then
  cp "${next}" "$0.tmp" && chmod +x "$0.tmp" && mv "$0.tmp" "$0"
  exit 0
fi
echo 1.0.0
`,
  );
  write(next, '#!/bin/sh\necho 1.1.0\n');
  const state = loadState(layout);
  assert.equal((await runInstallers(ctx, state, [adapterByName('agy')], {}))[0].action, 'Reused');
  state.tools.agy.managedSha256 = createHash('sha256').update(fs.readFileSync(entry)).digest('hex');
  saveState(layout, state);

  const dry = await updateTools(ctx, ['agy'], { dryRun: true });
  assert.equal(dry.results[0].outcome, 'preview');
  assert.match(dry.results[0].detail, /vendor updater|agy update/i);
  assert.match(fs.readFileSync(entry, 'utf8'), /echo 1\.0\.0/);

  platform.processes.findUsingPath = dir => (dir === entry ? [{ pid: 1, exe: 'agy' }] : []);
  const busy = await updateTools(ctx, ['agy'], {});
  assert.equal(busy.results[0].outcome, 'deferred');
  assert.equal(loadState(layout).tools.agy.version, '1.0.0');
  platform.processes.findUsingPath = () => [];

  const updated = await updateTools(ctx, ['agy'], {});
  assert.equal(updated.results[0].ok, true);
  assert.equal(updated.results[0].action, 'Updated');
  assert.equal(updated.results[0].version, '1.1.0');
  assert.equal(updated.results[0].detail, 'vendor update: 1.0.0 → 1.1.0');
  const after = loadState(layout);
  assert.equal(after.tools.agy.version, '1.1.0');
  assert.equal(after.tools.agy.managedSha256, createHash('sha256').update(fs.readFileSync(entry)).digest('hex'));
  assert.match(fs.readFileSync(entry, 'utf8'), /echo 1\.1\.0/);

  const current = await updateTools(ctx, ['agy'], {});
  assert.equal(current.results[0].action, 'Reused');

  write(entry, '#!/bin/sh\nif [ "$1" = "update" ]; then echo "vendor update failed" >&2; exit 1; fi\necho 1.1.0\n');
  const failed = await updateTools(ctx, ['agy'], {});
  assert.equal(failed.results[0].ok, false);
  assert.equal(failed.results[0].outcome, 'failed');
  assert.match(failed.results[0].detail, /vendor update failed/);
  assert.equal(loadState(layout).tools.agy.version, '1.1.0');
});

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

test('sourcing a profile twice preserves literal PATH entries', skipOnWindows, t => {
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

test('profile setup moves the launcher ahead of vendor exports and inherited duplicates', skipOnWindows, t => {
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
    assert.equal(check.stdout, `${layout.managedBin('claude')}\n${binDir}:${local}:${local}:${local}::${home}/*:/bin:`);
  }
});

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
  assert.equal(
    buildDoctor(ctx, state).conflicts.some(c => c.shadowedBy),
    false,
  );

  const other = path.join(layout.home, 'other', path.basename(vendor));
  write(other, 'another installation');
  layout.env.PATH += path.delimiter + path.dirname(other);
  assert.match(renderInfo(buildInfo(ctx, 'claude', { state })), /Other entries.*other/);
  assert.doesNotMatch(renderList(buildList(ctx, { state })), /PATH conflict|launcher bypassed/);
  const details = buildDoctor(ctx, state);
  assert.deepEqual(details.conflicts[0].paths, [vendor, other]);
  assert.doesNotMatch(renderDoctor(details), /PATH conflicts|bypasses/);
});

test('PATH inspection distinguishes a competing command from a symlink to the launcher', skipOnWindows, t => {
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
});

test('deferred npm reinstall keeps Claude opted out until it completes', async t => {
  const { ctx, state } = npmFixture(t, 'claude');
  state.tools.claude = { management: 'disabled', version: '1.0.0' };
  ctx.platform.processes.findUsingPath = () => [{ pid: 123 }];
  const result = await installOrUpdateTool('claude', ctx, state);
  assert.equal(result.action, 'Deferred (in use)');
  assert.equal(state.tools.claude.management, 'disabled');
});

test('ensurePath reports dangling profile symlinks clearly', skipOnWindows, t => {
  const ctx = fixture(t, 'linux', { SHELL: '/bin/bash' });
  const { layout } = ctx;
  const rc = path.join(layout.home, '.bashrc');
  fs.symlinkSync(path.join(layout.home, 'missing-target'), rc);
  assert.throws(() => ctx.platform.profile.ensurePath(), /Broken profile symlink/);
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
  assert.deepEqual((await updateTools(ctx, [], {})).results, []);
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

test('missing recorded vendor targets can be unbound without touching other files', skipOnWindows, t => {
  const ctx = fixture(t);
  const { layout } = ctx;
  const target = layout.vendorAgyCandidates()[0];
  const state = loadState(layout);
  state.tools.agy = { management: 'managed', boundTarget: target };
  saveState(layout, state);
  fs.symlinkSync(target, layout.managedBin('agy'));
  assert.equal(removeTool(ctx, 'agy').action, 'Unbound');
});

test('native symlinks pointing elsewhere are preserved', skipOnWindows, async t => {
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

test('a missing native target can be rebound or removed without blocking other updates', skipOnWindows, async t => {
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
    const result = await updateTools(ctx, names, {});
    assert.deepEqual(
      result.results.map(r => r.tool),
      ['codex'],
    );
    assert.equal(fs.readlinkSync(entry), vendor);
  }
  const next = layout.vendorAgyCandidates()[0];
  write(next, '#!/bin/sh\necho 1.0.1\n');
  await updateTools(ctx, [], {});
  assert.equal(fs.readlinkSync(entry), next);
  assert.equal(loadState(layout).tools.agy.boundTarget, next);
  assert.equal(loadState(layout).tools.agy.version, '1.0.1');
  assert.equal(buildInfo(ctx, 'agy', { state: loadState(layout) }).version, '1.0.1');
  fs.unlinkSync(next);
  assert.equal(removeTool(ctx, 'agy').action, 'Unbound');
  assert.equal(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined);
});

test('native discovery ignores aliases of the managed launcher', skipOnWindows, async t => {
  const ctx = fixture(t, 'linux');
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
  const { state } = await updateTools(ctx, [], {});
  assert.equal(fs.realpathSync(entry), fs.realpathSync(vendor));
  assert.equal(buildInfo(ctx, 'agy', { state }).program, vendor);
});

test('native bindings survive PATH changes and a failed refresh can still be removed', skipOnWindows, async t => {
  const ctx = fixture(t, 'linux');
  const { layout } = ctx;
  const name = 'agy';
  const old = path.join(layout.home, name);
  const next = path.join(layout.home, 'other', name);
  const entries = layout.managedBinVariants('agy');
  const read = () => entries.map(file => fs.readlinkSync(file));
  const check = t.mock.method(spawn, 'sync', () => ({ status: 0, stdout: '1.0.0' }));
  write(old, '#!/bin/sh\nif [ "$1" = "update" ]; then exit 0; fi\necho 1.0.0\n');
  const install = () => runInstallers(ctx, loadState(layout), [adapterByName('agy')], {});
  await install();
  const original = read();
  write(next, '#!/bin/sh\nif [ "$1" = "update" ]; then exit 0; fi\necho 1.0.1\n');
  layout.env.PATH = path.dirname(next);
  const refresh = () => updateTools(ctx, [], {});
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
  assert.equal(check.mock.callCount(), 3);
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
    assert.deepEqual(loadState(layout).tools.agy, before);
  }
  const replacement = await refresh();
  assert.equal(replacement.state.tools.agy.boundTarget, next);
  assert.equal(replacement.state.tools.agy.version, '1.0.0');
  assert.ok(read().every(text => text.includes(next)));
  assert.equal(removeTool(ctx, 'agy').action, 'Unbound');
  for (const file of entries) assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
  assert.match(fs.readFileSync(next, 'utf8'), /echo 1\.0\.1/);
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
  const { results } = await updateTools(ctx, [], {});
  assert.equal(results[0].ok, false);
  t.mock.method(spawn, 'sync', () => ({ status: 0, stdout: '1.0.0' }));
  await assert.rejects(runInstallers(ctx, state, [adapterByName('agy')], {}), /write failed/);
  assert.deepEqual(state.tools.agy, { management: 'managed' });
  assert.deepEqual(loadState(layout).tools.agy, state.tools.agy);
  for (const file of layout.managedBinVariants('agy')) {
    assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined);
  }
});

function npmFixture(t, tool = 'codex') {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const dir = layout.appDir(tool);
  const state = loadState(layout);
  const name = adapterByName(tool).pkg;
  const version = '1.2.3';
  const bin = prefix => path.join(prefix, 'node_modules', '.bin', tool + '.cmd');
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
      name: 'agx-' + tool,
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

test('a staged command retries once deterministically without repeating npm', async t => {
  const { ctx, state, log } = npmFixture(t);
  let checks = 0;
  const mock = spawn.sync;
  t.mock.method(spawn, 'sync', file => {
    if (file === ctx.layout.managedBin('codex')) return { status: 0, stdout: '1.2.3', stderr: '' };
    if (!file.startsWith(ctx.layout.stagingDir)) return mock(file);
    checks++;
    if (checks % 2 === 1) return { status: 1, stdout: '' };
    return checks === 2 ? { status: 0, stdout: '0.9.0' } : mock(file);
  });
  const install = async () => (await runInstallers(ctx, state, [adapterByName('codex')], { operation: 'install' }))[0];
  const failed = await install();
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /Staging check failed: 0\.9\.0/);
  assert.equal(failed.version, '1.0.0');
  assert.equal((await install()).outcome, 'installed');
  assert.equal(checks, 4);
  assert.equal(fs.readFileSync(log, 'utf8'), 'xx');
});

test('a transient launcher write retries once and rechecks ownership', async t => {
  const { ctx, state } = npmFixture(t);
  const write = ctx.platform.shims.writeToolLauncher;
  const entry = ctx.layout.managedBinVariants('codex')[0];
  let attempts = 0;
  ctx.platform.shims.writeToolLauncher = adapter => {
    if (++attempts === 1) throw Object.assign(new Error('original IO failure'), { code: 'EIO' });
    return write(adapter);
  };
  await runInstallers(ctx, state, [adapterByName('codex')], {});
  assert.equal(attempts, 2);
  fs.writeFileSync(entry, 'foreign');
  await assert.rejects(runInstallers(ctx, state, [adapterByName('codex')], {}), /Unrecognized launcher/);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'foreign');
});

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
    if (to === dir && from.startsWith(ctx.layout.stagingDir) && !from.startsWith(ctx.layout.backupsDir))
      throw new Error('placement failed');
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
    if (to === dir && from.startsWith(ctx.layout.stagingDir) && !from.startsWith(ctx.layout.backupsDir)) {
      write(note, 'unrelated');
      throw new Error('occupied');
    }
    return rename(from, to);
  });
  const failed = await installOrUpdateTool('codex', ctx, state);
  assert.match(failed.action, /rollback incomplete/);
  assert.equal(fs.readFileSync(note, 'utf8'), 'unrelated');
});

test('every maintained npm tool uses the same installation channel', () => {
  for (const [tool, pkg] of Object.entries({
    claude: '@anthropic-ai/claude-code',
    codex: '@openai/codex',
    opencode: '@opencode/cli',
    pi: '@earendil-works/pi-coding-agent',
  })) {
    const adapter = adapterByName(tool);
    assert.equal(adapter.kind, 'npm');
    assert.equal(adapter.pkg, pkg);
  }
  assert.equal(adapterByName('agy').kind, 'native');
});

test('Claude reuses npm and leaves an unowned native installation intact', async t => {
  const { ctx, state, entry, log } = npmFixture(t, 'claude');
  const vendor = ctx.layout.claudeVendorEntry();
  write(vendor, 'custom');
  const install = () => installOrUpdateTool('claude', ctx, state);
  assert.equal((await install()).action, 'Updated');
  assert.equal((await install()).action, 'Reused');
  assert.equal(fs.readFileSync(log, 'utf8'), 'x');
  assert.equal(fs.readFileSync(vendor, 'utf8'), 'custom');
  const info = buildInfo(ctx, 'claude', { state });
  assert.equal(info.program, entry);
  assert.match(info.source, /npm @anthropic-ai/);
  assert.equal(info.installDir, ctx.layout.appDir('claude'));
});

test('an npm registry failure keeps the existing native Claude command without changing channels', async t => {
  const ctx = fixture(t, 'win32');
  const { layout } = ctx;
  const state = loadState(layout);
  write(layout.claudeVendorEntry(), 'user copy');
  const network = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const [attempt] = await runInstallers(ctx, state, [adapterByName('claude')], {});
  assert.equal(attempt.ok, false);
  assert.equal(network.mock.callCount(), 1);
  assert.match(
    decodeURIComponent(String(network.mock.calls[0].arguments[0])),
    /registry\.npmjs\.org\/@anthropic-ai\/claude-code/,
  );
  assert.equal(buildInfo(ctx, 'claude', { state: loadState(layout) }).managed, false);
  assert.equal(fs.readFileSync(layout.claudeVendorEntry(), 'utf8'), 'user copy');
  assert.equal(fs.existsSync(layout.managedBin('claude')), false);
});

test('Claude npm defers when a process starts during staging', async t => {
  const { ctx, state, entry } = npmFixture(t, 'claude');
  let checks = 0;
  ctx.platform.processes.findUsingPath = () => (++checks === 1 ? [] : [{ pid: 1 }]);
  const result = await installOrUpdateTool('claude', ctx, state);
  assert.equal(result.action, 'Deferred (in use)');
  assert.equal(fs.readFileSync(entry, 'utf8'), '1.0.0');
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
