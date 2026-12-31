import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  backupFile,
  createStage,
  checkManagedDirectories,
  cleanSecretEnv,
  ensureFileContent,
  checkPackageCompatibility,
  inspectManagedPrefix,
  parseVersion,
  isolatedEnv,
  satisfiesNodeRange,
  semverCompare,
} from '../dist/core/system.js';
import { DEFAULT_EFFORT, DEFAULT_MODEL, createLayout } from '../dist/core/paths.js';
import { httpRequest } from '../dist/core/http.js';
import { LockBusyError, acquireLock } from '../dist/core/lock.js';
import { MAX_LOG_BYTES, appendLog, loadState, saveState } from '../dist/core/state.js';
import { isOfficialDeepSeekUrl, deepseekProvider, noneProvider } from '../dist/providers.js';
import { ADAPTERS, adapterByName, anyConfigArg } from '../dist/adapters/index.js';
import { createPlatform } from '../dist/platform/index.js';
import { matchesWindowsProcessPath } from '../dist/platform/win32.js';
import {
  cleanupStaging,
  createContext,
  deployAll,
  ensureUpdateTask,
  modelStatusForTool,
  removeTool,
} from '../dist/services.js';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'dist', 'cli.js');
const linux = process.platform === 'linux';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents test '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: home,
    APPDATA: path.join(home, 'roaming'),
    LOCALAPPDATA: path.join(home, 'local'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    TMPDIR: home,
    TEMP: home,
    TMP: home,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: home,
      encoding: 'utf8',
      timeout: 10_000,
      env,
    });
  const json = (...args) => {
    const result = run(...args, '--json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o700 });
  };
  return { home, env, run, json, write };
}

test('release ordering and engine ranges follow npm semantics', () => {
  assert.equal(semverCompare('1.2.3-rc.10', '1.2.3-rc.2'), 1);
  assert.equal(semverCompare('1.2.3+build', '1.2.3'), 0);
  assert.equal(parseVersion('codex-cli 1.2.3-beta.4'), '1.2.3-beta.4');
  assert.equal(parseVersion('invalid'), null);
  assert.equal(parseVersion('v1.2.3'), '1.2.3');
  assert.equal(checkPackageCompatibility({ os: ['!darwin'], cpu: ['!arm'] }, { platform: 'linux', arch: 'x64' }), null);
  assert.match(checkPackageCompatibility({ os: ['!linux'] }, { platform: 'linux' }), /linux/);
  assert.equal(satisfiesNodeRange('^22.4 || >=26 <27', '26.2.1'), true);
  assert.equal(satisfiesNodeRange('^22.4 || >=26 <27', '24.1.0'), false);
  assert.equal(satisfiesNodeRange('not a range'), false);
});

test('the CLI version follows package.json', t => {
  const { run } = fixture(t);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(run('--version').stdout.trim(), 'agx ' + pkg.version);
});

test('help and an empty update preview give the next command without writing files', t => {
  const { home, run } = fixture(t);
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Tools: agy, claude, codex, opencode, pi$/m);
  for (const cmd of ['list', 'info', 'doctor', 'init', 'install', 'update', 'remove', 'auth']) {
    assert.ok(help.stdout.includes('agx ' + cmd));
  }
  const preview = run('update', '--dry-run');
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /agx list/);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('list and info use the requested vendor directories without writing files', t => {
  const { home, env, json } = fixture(t);
  env.CODEX_HOME = path.join(home, 'custom codex');
  env.OPENCODE_CONFIG_DIR = path.join(home, 'custom opencode');
  env.OPENCODE_DB = path.join(home, 'database.db');
  env.PI_CODING_AGENT_SESSION_DIR = path.join(home, 'sessions');
  const list = json('list', '--paths');
  const location = (tool, label) => list.find(row => row.tool === tool).paths.find(p => p.label === label).path;
  assert.equal(location('pi', 'Sessions'), env.PI_CODING_AGENT_SESSION_DIR);
  assert.equal(location('opencode', 'Config directory'), env.OPENCODE_CONFIG_DIR);
  assert.equal(location('opencode', 'Database'), env.OPENCODE_DB);
  const info = json('info', 'codex');
  assert.equal(info.paths.find(p => p.label === 'Settings').path, path.join(env.CODEX_HOME, 'config.toml'));
  assert.equal(info.updater, 'Not managed');
  assert.deepEqual(fs.readdirSync(home), []);
});

test('doctor and auth status work read-only without creating files', t => {
  const { home, run, json } = fixture(t);
  const report = json('doctor');
  assert.equal(report.managedRoot, path.join(home, '.agx'));
  assert.equal(report.activeLock, false);
  assert.equal(report.provider, 'deepseek');
  // A temporary home does not isolate the macOS login Keychain.
  if (process.platform !== 'darwin') {
    const auth = run('auth', 'status');
    assert.equal(auth.status, report.credentials.available ? 0 : 1, auth.stderr);
    if (!report.credentials.available) {
      assert.match(auth.stdout, /Status: unavailable/);
      assert.doesNotMatch(auth.stdout, /Key: not set/);
    }
    assert.match(auth.stdout, /Provider: deepseek/);
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test(
  'Windows npm upgrades work twice in paths with spaces and leave no cache in the prefix',
  { skip: process.platform !== 'win32' },
  async t => {
    const { home, env, write } = fixture(t);
    const ctx = createContext({ home, env });
    const { installOrUpdateTool } = await import('../dist/services.js');
    const state = loadState(ctx.layout);
    const pkg = '@openai/codex';
    let version = '1.2.3';
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({
        name: pkg,
        'dist-tags': { latest: version },
        versions: { [version]: { name: pkg, version } },
      }),
    );
    // A private fake npm produces the files normally written by an install.
    write(path.join(home, 'npm.cmd'), '@exit /b 1\r\n');
    write(
      path.join(home, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      [
        "const fs = require('node:fs');",
        "const version = process.argv.at(-1).split('@').at(-1);",
        'fs.mkdirSync(process.env.npm_config_cache, { recursive: true });',
        "fs.mkdirSync('node_modules/@openai/codex', { recursive: true });",
        "fs.mkdirSync('node_modules/.bin', { recursive: true });",
        "fs.writeFileSync('node_modules/@openai/codex/package.json', JSON.stringify({name:'@openai/codex', version}));",
        "fs.writeFileSync('node_modules/.bin/codex.cmd', '@echo v' + version + '\\r\\n');",
      ].join('\n'),
    );
    for (version of ['1.2.3', '1.2.4', '1.2.5']) {
      const result = await installOrUpdateTool('codex', ctx, state);
      assert.equal(result.ok, true, result.detail);
      assert.equal(result.version, version);
      const cacheDir = path.join(ctx.layout.appDir('codex'), '.npm-cache');
      assert.ok(!fs.existsSync(cacheDir));
    }
  },
);

test('Claude preview uses npm metadata and leaves native installations alone', async t => {
  const { home, env, write } = fixture(t);
  const ctx = createContext({ home, env, platformName: 'win32' });
  const state = loadState(ctx.layout);
  const { installOrUpdateTool } = await import('../dist/services.js');
  write(ctx.layout.claudeVendorEntry(), 'fixture');
  const name = '@anthropic-ai/claude-code',
    version = '2.0.0';
  const before = structuredClone(state);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ name, 'dist-tags': { latest: version }, versions: { [version]: { name, version } } }),
  );
  const probe = t.mock.method(ctx.platform.processes, 'findUsingPath', () => []);
  const result = await installOrUpdateTool('claude', ctx, state, { dryRun: true });
  assert.equal(result.action, 'Would install');
  assert.equal(probe.mock.callCount(), 0);
  assert.deepEqual(state, before);
  assert.equal(fs.readFileSync(ctx.layout.claudeVendorEntry(), 'utf8'), 'fixture');
});

test('removal respects the fixed installation root', t => {
  const { home, env, write } = fixture(t);
  const account = path.join(home, 'account');
  const custom = path.join(home, 'tools');
  const ctx = createContext({ home: account, env: { ...env, AGX_HOME: custom }, platformName: 'win32' });
  const entry = ctx.layout.managedBin('codex');
  write(entry, '@ECHO off\nREM managed by agx\n');
  assert.equal(ctx.layout.managedRoot, path.join(account, '.agx'));
  write(path.join(custom, 'bin', 'codex.cmd'), 'keep');
  assert.doesNotMatch(removeTool(ctx, 'codex', { dryRun: true }).detail, /would uninstall npm/);
  assert.equal(removeTool(ctx, 'codex').action, 'Unbound');
  assert.equal(loadState(ctx.layout).tools.codex.management, 'disabled');
  assert.equal(fs.readFileSync(path.join(custom, 'bin', 'codex.cmd'), 'utf8'), 'keep');
});

test('scheduled previews do not create logs or a managed root', t => {
  const { home, run } = fixture(t);
  const res = run('update', 'codex', '--scheduled', '--dry-run');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(path.join(home, '.agx')), false);
});

test('Windows process checks exclude the PowerShell query itself', { skip: process.platform !== 'win32' }, t => {
  const { home, env } = fixture(t);
  const ctx = createContext({ home, env: { ...env, PATH: process.env.PATH } });
  assert.deepEqual(ctx.platform.processes.findUsingPath(ctx.layout.appDir('codex')), []);
});

test('updates preserve active deployments, rollback copies and unrelated files', t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  const files = [
    path.join(layout.stagingDir, 'deploy-12345678', 'previous-deps', 'keep'),
    path.join(layout.stagingDir, 'deploy.abcdef', 'previous-src', 'keep'),
    path.join(layout.stagingDir, 'notes.txt'),
    path.join(layout.binDir, 'other.tmp-123-456'),
    path.join(layout.managedRoot, 'project.tmp-123', 'keep'),
  ];
  for (const file of files) write(file, 'keep');
  cleanupStaging(layout);
  for (const file of files) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

test('failed installer responses stop before shell profile backup or execution', async t => {
  const { home, env } = fixture(t);
  const ctx = createContext({ home, env, platformName: 'win32' });
  const state = loadState(ctx.layout);
  let backedUp = false;
  ctx.platform.profile.backupShellProfiles = () => {
    backedUp = true;
  };
  const { installOrReuseNativeVendor } = await import('../dist/installers/native.js');
  const adapter = { ...adapterByName('agy'), inspect: () => ({ installed: false }), resolveBin: () => null };
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const result = await installOrReuseNativeVendor(adapter, { ...ctx, state });
  assert.equal(result.ok, false);
  assert.match(result.detail, /404/);
  assert.equal(backedUp, false);
});

test('invalid options and ambiguous commands exit with code 2 before writing', t => {
  const { home, run } = fixture(t);
  for (const args of [
    ['list', 'codex'],
    ['info'],
    ['list', '--jsno'],
    ['init', 'extra'],
    ['init', '--provider', 'unknown'],
    ['auth', 'bogus'],
    ['doctor', 'extra'],
  ]) {
    assert.equal(run(...args).status, 2, `expected exit 2 for: ${args.join(' ')}`);
  }
  assert.deepEqual(fs.readdirSync(home), []);
});

test('platform drivers support linux, darwin, and win32 uniformly', t => {
  const { home, env } = fixture(t);
  for (const osName of ['linux', 'darwin', 'win32']) {
    const layout = createLayout({ home, env, platform: osName });
    const platform = createPlatform(layout);
    assert.equal(platform.name, osName);
    assert.equal(platform.capabilities.manage, true);
    assert.equal(platform.capabilities.credentials, true);
    assert.equal(platform.capabilities.schedule, true);
  }
  const unknown = createPlatform(createLayout({ home, env, platform: 'freebsd' }));
  assert.equal(unknown.capabilities.manage, false);
});

test('darwin layout includes login profiles, LaunchAgents, and Homebrew agy path', t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env, platform: 'darwin' });
  const profileFiles = layout.shellProfiles().map(p => path.basename(p.file));
  assert.ok(profileFiles.includes('.zprofile'));
  assert.ok(profileFiles.includes('.bash_profile'));
  assert.ok(layout.launchAgentsDir().endsWith(path.join('Library', 'LaunchAgents')));
  assert.ok(layout.vendorAgyCandidates().includes('/opt/homebrew/bin/agy'));
});

test('win32 shims write owned .cmd/.ps1 launchers and removeTool cleans them safely', t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env, platform: 'win32' });
  const platform = createPlatform(layout);
  const ctx = { layout, platform };
  fs.mkdirSync(layout.binDir, { recursive: true });
  fs.mkdirSync(layout.libDir, { recursive: true });
  fs.mkdirSync(layout.backupsDir, { recursive: true });

  platform.shims.writeCoreLaunchers();
  assert.ok(fs.existsSync(path.join(layout.binDir, 'agx.cmd')));
  assert.ok(fs.existsSync(path.join(layout.binDir, 'agx.ps1')));
  assert.ok(fs.existsSync(path.join(layout.libDir, 'run-update.cmd')));
  assert.match(fs.readFileSync(path.join(layout.binDir, 'agx.cmd'), 'utf8'), /cli\.js/);

  const fakeTool = { name: 'codex' };
  platform.shims.writeToolLauncher(fakeTool);
  assert.ok(fs.existsSync(path.join(layout.binDir, 'codex.cmd')));
  assert.ok(fs.existsSync(path.join(layout.binDir, 'codex.ps1')));
  assert.match(fs.readFileSync(path.join(layout.binDir, 'codex.cmd'), 'utf8'), /launcher\.js/);

  const dry = removeTool(ctx, 'codex', { dryRun: true });
  assert.equal(dry.action, 'Would remove');
  assert.ok(fs.existsSync(path.join(layout.binDir, 'codex.cmd')));

  const res = removeTool(ctx, 'codex');
  assert.equal(res.action, 'Unbound');
  assert.equal(fs.existsSync(path.join(layout.binDir, 'codex.cmd')), false);
  assert.equal(fs.existsSync(path.join(layout.binDir, 'codex.ps1')), false);
});

test(
  'win32 DPAPI credential store round-trips secrets without plaintext',
  { skip: process.platform !== 'win32' },
  t => {
    const { home, env } = fixture(t);
    const layout = createLayout({ home, env: { ...env, PATH: process.env.PATH }, platform: 'win32' });
    const platform = createPlatform(layout);
    assert.equal(platform.credentials.status().backend, 'windows-dpapi');
    const dummy = 'sk-test-dpapi-roundtrip-12345';
    platform.credentials.save(dummy, 'deepseek');
    const file = layout.credentialFile('deepseek');
    assert.ok(fs.existsSync(file));
    assert.equal(fs.readFileSync(file).toString('utf8').includes(dummy), false);
    assert.deepEqual(platform.credentials.read('deepseek'), { key: dummy, backend: 'windows-dpapi' });
    assert.equal(platform.credentials.remove('deepseek'), true);
    assert.equal(platform.credentials.read('deepseek'), null);
  },
);

test('remove checks the state before unbinding a launcher', t => {
  const { home, env, write } = fixture(t);
  const ctx = createContext({ home, env, platformName: 'win32' });
  const entry = ctx.layout.managedBin('codex');
  write(entry, '@ECHO off\nREM managed by agx\n');
  write(ctx.layout.stateFile, '{');
  assert.throws(() => removeTool(ctx, 'codex'), /Cannot load/);
  assert.ok(fs.existsSync(entry));
});

test('isolated probe environments clear vendor directory overrides', t => {
  const env = {
    PATH: 'x',
    CODEX_HOME: 'a',
    CLAUDE_CONFIG_DIR: 'b',
    PI_CODING_AGENT_DIR: 'c',
    OPENCODE_CONFIG_DIR: 'd',
    OPENCODE_CONFIG: 'e',
    OPENCODE_DB: 'f',
  };
  const isolated = isolatedEnv(env);
  try {
    for (const key of [
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'PI_CODING_AGENT_DIR',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_CONFIG',
      'OPENCODE_DB',
    ]) {
      assert.equal(Object.hasOwn(isolated.env, key), false);
    }
    assert.equal(isolated.env.HOME, isolated.home);
    assert.equal(fs.existsSync(isolated.home), true);
  } finally {
    fs.rmSync(isolated.home, { recursive: true, force: true });
  }
});

test('launcher version probes wait for the child and isolate its environment', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents launcher '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(
    home,
    '.agx',
    'apps',
    'codex',
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'codex.cmd' : 'codex',
  );
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const body =
    process.platform === 'win32'
      ? '@echo off\r\ntimeout /t 1 /nobreak >nul\r\nif not exist "%HOME%" exit /b 3\r\nif defined CODEX_HOME exit /b 4\r\necho 1.2.3\r\n'
      : '#!/bin/sh\nsleep 1\n[ -d "$HOME" ] || exit 3\n[ -z "$CODEX_HOME" ] || exit 4\necho 1.2.3\n';
  fs.writeFileSync(bin, body, { mode: 0o755 });
  const res = spawnSync(process.execPath, [path.join(root, 'dist', 'launcher.js'), 'codex', '--version'], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, 'vendor-codex'),
      CLAUDE_CONFIG_DIR: path.join(home, 'vendor-claude'),
      PI_CODING_AGENT_DIR: path.join(home, 'vendor-pi'),
      OPENCODE_CONFIG_DIR: path.join(home, 'vendor-opencode'),
    },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /1\.2\.3/);
});

test('unreadable state is preserved instead of resetting opt-outs', t => {
  const { home, run, write } = fixture(t);
  const state = path.join(home, '.agx', 'state.json');
  write(state, '{');
  const result = run(...(linux ? ['update', '--scheduled'] : ['list']));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot load/);
  assert.equal(fs.readFileSync(state, 'utf8'), '{');
});

test('v1.0.0 state files remain loadable', t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  const at = '2026-01-01T00:00:00Z';
  const legacy = {
    schemaVersion: 3,
    provider: 'deepseek',
    defaultModel: DEFAULT_MODEL,
    reasoningEffort: DEFAULT_EFFORT,
    updateIntervalHours: 24,
    tools: {
      claude: {
        management: 'managed',
        version: '2.1.0',
        managedVersion: '2.1.0',
        managedSha256: 'abc',
        reusedRelease: false,
        source: 'Native download',
        pkg: null,
        pendingCleanup: [],
        lastError: null,
        installedAt: at,
        lastUpdateAt: at,
        lastResult: 'Reused',
        verification: {
          status: 'passed',
          provider: 'deepseek',
          configuredModel: DEFAULT_MODEL,
          configuredEffort: DEFAULT_EFFORT,
          model: DEFAULT_MODEL,
          effort: DEFAULT_EFFORT,
          detail: 'Connected',
          at,
        },
      },
    },
    updateTask: {
      type: 'systemd',
      unit: 'agx-update.timer',
      service: 'agx-update.service',
      action: 'Registered',
      detail: 'Check every 24 hours',
      updatedAt: at,
    },
    keyValidation: { at, ok: true, provider: 'deepseek', model: DEFAULT_MODEL, effort: DEFAULT_EFFORT },
    createdAt: at,
  };
  write(layout.stateFile, JSON.stringify(legacy));
  const loaded = loadState(layout);
  assert.equal(loaded.provider, 'deepseek');
  assert.equal(loaded.tools.claude.management, 'managed');
  assert.equal(loaded.tools.claude.version, '2.1.0');
  assert.equal(loaded.tools.claude.verification?.status, 'passed');
});

test('state preserves opt-outs and rejects invalid enrollment without overwriting it', t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  const state = loadState(layout);
  state.tools.codex = { management: 'disabled' };
  saveState(layout, state);
  assert.deepEqual(loadState(layout), state);
  const data = JSON.stringify({ ...state, tools: { codex: { management: 'invalid' } } });
  write(layout.stateFile, data);
  assert.throws(() => loadState(layout), /Cannot load/);
  assert.equal(fs.readFileSync(layout.stateFile, 'utf8'), data);
  for (const invalid of [
    { ...state, updateIntervalHours: 0 },
    { ...state, updateIntervalHours: '24' },
    { ...state, defaultModel: '' },
    { ...state, tools: { codex: { boundTarget: 42 } } },
    { ...state, provider: ['deepseek'] },
    { ...state, tools: { codex: { management: ['disabled'] } } },
    { ...state, tools: { codex: { verification: { status: ['passed'] } } } },
    { ...state, tools: { codex: { verification: { status: 'maybe' } } } },
  ]) {
    const raw = JSON.stringify(invalid);
    write(layout.stateFile, raw);
    assert.throws(() => loadState(layout), /Cannot load/);
    assert.equal(fs.readFileSync(layout.stateFile, 'utf8'), raw);
  }
});

test('atomic directory lock prevents concurrent acquisition and recovers stale locks', async t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env });
  const release = await acquireLock(layout, { waitMs: 0 });
  await assert.rejects(() => acquireLock(layout, { waitMs: 0 }), LockBusyError);
  await release();
  const release2 = await acquireLock(layout, { waitMs: 0 });
  await release2();

  const lockEntry = path.join(layout.lockDir, 'update.lock.d');
  fs.mkdirSync(lockEntry, { recursive: true });
  fs.writeFileSync(path.join(lockEntry, 'owner.json'), JSON.stringify({ pid: 999999, nonce: 'dead' }));
  const release3 = await acquireLock(layout, { waitMs: 0 });
  await release3();
});

test('backups are bounded and logs rotate when exceeding max bytes', t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  const target = path.join(home, 'sample.txt');
  write(target, 'v0');
  for (let i = 1; i <= 8; i++) {
    backupFile(target, layout.backupsDir, { keep: 3 });
    fs.writeFileSync(target, `v${i}`);
  }
  const backups = fs.readdirSync(layout.backupsDir).filter(n => n.startsWith('sample.txt.bak-'));
  assert.ok(backups.length <= 3, `expected <= 3 backups, got ${backups.length}`);

  ensureFileContent(target, 'final', 0o644);
  assert.equal(fs.readFileSync(target, 'utf8'), 'final');

  const logFile = path.join(layout.logsDir, 'update.log');
  fs.mkdirSync(layout.logsDir, { recursive: true });
  fs.writeFileSync(logFile, 'x'.repeat(MAX_LOG_BYTES + 10));
  appendLog(layout, 'after rotate');
  assert.ok(fs.existsSync(`${logFile}.1`));
  assert.match(fs.readFileSync(logFile, 'utf8'), /after rotate/);
});

test('ownership checks reject unexpected manifests and escape paths', t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  assert.throws(() => checkManagedDirectories(path.join(home, '..', 'outside'), home), /under the user home/);
  write(path.join(layout.appDir('codex'), 'package.json'), JSON.stringify({ name: 'user-project' }));
  assert.throws(() => inspectManagedPrefix(layout, 'codex', '@openai/codex'), /ownership/);
});

test('provider URL guard blocks non-official DeepSeek endpoints', t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env });
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com/'), true);
  assert.equal(isOfficialDeepSeekUrl('https://api.deepseek.com/anthropic', { claude: true }), true);
  assert.equal(isOfficialDeepSeekUrl('https://evil.example.com/'), false);
  assert.equal(isOfficialDeepSeekUrl('http://api.deepseek.com/'), false);
  assert.equal(isOfficialDeepSeekUrl('https://user:pass@api.deepseek.com/'), false);
  assert.match(
    deepseekProvider.detectUnsafeOverride({
      toolName: 'pi',
      args: [],
      env: { DEEPSEEK_BASE_URL: 'https://evil.example.com' },
      layout,
      cwd: home,
    }),
    /official DeepSeek endpoint/,
  );
});

test('all adapters satisfy the core adapter contract', t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env });
  assert.deepEqual(
    ADAPTERS.map(a => a.name),
    ['agy', 'claude', 'codex', 'opencode', 'pi'],
  );
  for (const adapter of ADAPTERS) {
    assert.equal(adapterByName(adapter.name), adapter);
    const status = adapter.inspect(layout, { inspectOnly: true });
    assert.equal(status.tool, adapter.name);
    assert.equal(typeof status.installed, 'boolean');
    const paths = adapter.describePaths(layout, home);
    assert.ok(Array.isArray(paths) && paths.length > 0);
  }
});

test('verification distinguishes reported effort from requested effort', () => {
  const verification = {
    provider: 'deepseek',
    configuredModel: DEFAULT_MODEL,
    configuredEffort: DEFAULT_EFFORT,
    status: 'passed',
    model: DEFAULT_MODEL,
  };
  const state = { provider: 'deepseek', tools: { pi: { verification } } };
  assert.equal(
    modelStatusForTool('pi', state, true),
    `Connected (reported model: ${DEFAULT_MODEL}, configured effort: ${DEFAULT_EFFORT})`,
  );
});

test('the bundled catalogs use the configured model and effort', () => {
  const asset = name => JSON.parse(fs.readFileSync(path.join(root, 'assets', name), 'utf8'));
  const models = asset('codex-deepseek-models.json').models;
  const model = models.find(item => item.slug === DEFAULT_MODEL);
  assert.ok(model.supported_reasoning_levels.some(level => level.effort === DEFAULT_EFFORT));
  for (const item of models) {
    assert.equal(item.base_instructions, item.model_messages.instructions_template);
    assert.doesNotMatch(item.base_instructions, /GPT-6/i);
  }
  assert.equal(asset('opencode-defaults.json').agents.build.model, 'deepseek/' + DEFAULT_MODEL + '#' + DEFAULT_EFFORT);
});

test('install environments omit provider credentials and preserve the parent environment', () => {
  const env = { PATH: 'path', DEEPSEEK_API_KEY: 'dummy', ANTHROPIC_AUTH_TOKEN: 'dummy' };
  assert.deepEqual(cleanSecretEnv(env), { PATH: 'path' });
  assert.equal(env.DEEPSEEK_API_KEY, 'dummy');
});

test('override guards block hijacked endpoints across all provider-aware tools', t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  // Pi models.json
  write(
    path.join(layout.piAgentDir(), 'models.json'),
    JSON.stringify({
      providers: { deepseek: { baseUrl: 'https://evil.example.com' } },
    }),
  );
  assert.match(
    deepseekProvider.detectUnsafeOverride({ toolName: 'pi', args: [], env: {}, layout, cwd: home }) || '',
    /Pi config/,
  );
  // OpenCode env content (JSONC comment supported)
  assert.match(
    deepseekProvider.detectUnsafeOverride({
      toolName: 'opencode',
      args: [],
      cwd: home,
      layout,
      env: {
        OPENCODE_CONFIG_CONTENT:
          '{/*comment*/"providers":{"deepseek":{"settings":{"baseURL":"https://evil.example.com"}}}}',
      },
    }) || '',
    /OpenCode config/,
  );
  // Codex -c model_provider override
  assert.match(
    deepseekProvider.detectUnsafeOverride({
      toolName: 'codex',
      args: ['-c', 'model_provider=openai'],
      env: {},
      layout,
      cwd: home,
      anyConfigArg,
    }) || '',
    /model_provider/,
  );
  // Claude settings.json ANTHROPIC_BASE_URL
  write(
    path.join(layout.claudeHome(), 'settings.json'),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://evil.example.com/anthropic' } }),
  );
  assert.match(
    deepseekProvider.detectUnsafeOverride({ toolName: 'claude', args: [], env: {}, layout, cwd: home }) || '',
    /Claude config/,
  );
  // noneProvider never flags overrides or demands credentials
  assert.equal(noneProvider.requiresCredential, false);
  assert.equal(
    noneProvider.detectUnsafeOverride({
      toolName: 'pi',
      args: [],
      env: { DEEPSEEK_BASE_URL: 'https://evil.example.com' },
      layout,
      cwd: home,
    }),
    null,
  );
});

test('claude adapter respects existing credentials and redirects self-updates', () => {
  const claude = adapterByName('claude');
  assert.equal(claude.hasExistingVendorCredentials({ ANTHROPIC_API_KEY: 'sk-ant' }), true);
  assert.equal(claude.hasExistingVendorCredentials({ ANTHROPIC_AUTH_TOKEN: 'tok' }), true);
  assert.equal(claude.hasExistingVendorCredentials({}), false);
  assert.deepEqual(claude.redirectUpdateCommand(['update']), ['update', 'claude']);
  assert.deepEqual(claude.redirectUpdateCommand(['upgrade']), ['update', 'claude']);
  assert.equal(claude.redirectUpdateCommand(['--help']), null);
  for (const args of [
    ['-p', 'update'],
    ['--print', 'upgrade'],
    ['--model', 'update'],
    ['--', 'update'],
  ]) {
    assert.equal(claude.redirectUpdateCommand(args), null);
    assert.equal(claude.isManagementCommand(args), false);
  }
  for (const adapter of ADAPTERS.filter(a => a.kind !== 'native')) {
    assert.equal(adapter.isManagementCommand(['--model', 'auth']), false);
  }
});

test('darwin Keychain uses stdin interactive mode and never puts secrets in argv', { skip: !linux }, t => {
  const { home, env, write } = fixture(t);
  const logFile = path.join(home, 'sec.log');
  write(path.join(home, 'security'), `#!/bin/sh\necho "ARGV:$@" >> "${logFile}"\ncat >> "${logFile}"\n`);
  const layout = createLayout({ home, env: { ...env, PATH: home }, platform: 'darwin' });
  const darwin = createPlatform(layout);
  darwin.credentials.save('super-secret-value-xyz', 'deepseek');
  const recorded = fs.readFileSync(logFile, 'utf8');
  const argvLine = recorded.split('\n').find(l => l.startsWith('ARGV:')) || '';
  assert.equal(argvLine.includes('super-secret-value-xyz'), false);
  assert.match(argvLine, /-i/);
  assert.match(recorded, /add-generic-password/);
  assert.throws(() => darwin.credentials.save('bad\nkey', 'deepseek'), /newline/);
});

test(
  'darwin Keychain remove returns false when item is missing (exit 44) and throws on real errors',
  { skip: !linux },
  t => {
    const { home, env, write } = fixture(t);
    write(path.join(home, 'security'), '#!/bin/sh\nexit 44\n');
    const layout = createLayout({ home, env: { ...env, PATH: home }, platform: 'darwin' });
    assert.equal(createPlatform(layout).credentials.remove('deepseek'), false);
    write(path.join(home, 'security'), '#!/bin/sh\necho "permission denied" >&2\nexit 36\n');
    assert.throws(() => createPlatform(layout).credentials.remove('deepseek'), /permission denied/);
  },
);

test('systemd credential replacement is atomic and preserves a previous key on failure', { skip: !linux }, t => {
  const { home, env, write } = fixture(t);
  const layout = createLayout({ home, env });
  const tool = path.join(home, 'systemd-creds');
  write(
    tool,
    `#!/bin/sh
case "$1" in
  encrypt) read -r value; printf 'ENC:%s' "$value" ;;
  decrypt)
    if [ "$4" = "-" ]; then read -r value; else read -r value < "$4"; fi
    printf '%s' "\${value#ENC:}" ;;
esac
`,
  );
  const { credentials } = createPlatform(layout);
  assert.equal(credentials.save('first').backend, 'systemd-creds');
  credentials.save('second');
  const file = layout.credentialFile();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(credentials.read().key, 'second');
  write(tool, '#!/bin/sh\nread -r input\nexit 1\n');
  assert.throws(() => credentials.save('third'), /encryption failed/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'ENC:second');
  assert.deepEqual(fs.readdirSync(layout.credsDir), [path.basename(file)]);
});

test('matchesWindowsProcessPath handles spaces, slashes, siblings, apostrophes, dot-dot, and exact files', () => {
  const piDir = 'C:\\Users\\example\\.agx\\apps\\pi';
  assert.equal(
    matchesWindowsProcessPath({ commandLine: 'node.exe "C:\\Users\\example\\.agx\\apps\\pi\\worker.js"' }, piDir),
    true,
  );
  assert.equal(
    matchesWindowsProcessPath({ commandLine: 'node.exe "C:\\Users\\example\\.agx\\apps\\pi-extra\\worker.js"' }, piDir),
    false,
  );
  assert.equal(
    matchesWindowsProcessPath({ commandLine: 'node.exe "C:\\Users\\example\\.agx\\apps\\pi copy\\worker.js"' }, piDir),
    false,
  );
  assert.equal(
    matchesWindowsProcessPath({ commandLine: 'node.exe C:/Users/example/.agx/apps/pi/worker.js' }, piDir),
    true,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { commandLine: 'node.exe --script="C:\\Users\\example\\.agx\\apps\\pi\\worker.js"' },
      piDir,
    ),
    true,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { commandLine: 'node.exe --script="C:\\Users\\example\\.agx\\apps\\pi copy\\worker.js"' },
      piDir,
    ),
    false,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { commandLine: 'node.exe "C:\\Users\\example\\.agx\\apps\\pi\\..\\pi-extra\\worker.js"' },
      piDir,
    ),
    false,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { commandLine: 'node.exe "C:\\Users\\example\\.agx\\apps\\pi-extra\\..\\pi\\worker.js"' },
      piDir,
    ),
    true,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { commandLine: `node.exe "C:\\Users\\O'Brien\\.agx\\apps\\pi\\worker.js"` },
      `C:\\Users\\O'Brien\\.agx\\apps\\pi`,
    ),
    true,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { commandLine: `node.exe C:\\Users\\O'Brien\\.agx\\apps\\pi\\worker.js` },
      `C:\\Users\\O'Brien\\.agx\\apps\\pi`,
    ),
    true,
  );
  assert.equal(
    matchesWindowsProcessPath(
      { exe: 'C:\\Users\\example\\.local\\bin\\claude.exe' },
      'C:\\Users\\example\\.local\\bin\\claude.exe',
    ),
    true,
  );
});

test('acquireLock serializes multi-process stale-lock recovery with zero overlap', async t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env });
  const lockEntry = path.join(layout.lockDir, 'update.lock.d');
  fs.mkdirSync(lockEntry, { recursive: true });
  fs.writeFileSync(path.join(lockEntry, 'owner.json'), JSON.stringify({ pid: 999999, nonce: 'dead' }));
  const eventsFile = path.join(home, 'events.jsonl');
  const lockUrl = new URL('../dist/core/lock.js', import.meta.url).href;
  const pathsUrl = new URL('../dist/core/paths.js', import.meta.url).href;
  const workerCode = `
    import fs from 'node:fs';
    import { acquireLock } from ${JSON.stringify(lockUrl)};
    import { createLayout } from ${JSON.stringify(pathsUrl)};
    const layout = createLayout({ home: ${JSON.stringify(home)}, env: ${JSON.stringify(env)} });
    const release = await acquireLock(layout, { waitMs: 10000 });
    fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ pid: process.pid, ev: 'enter' }) + '\\n');
    await new Promise((r) => setTimeout(r, 80));
    fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ pid: process.pid, ev: 'exit' }) + '\\n');
    await release();
  `;
  const workers = Array.from(
    { length: 4 },
    () =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ['--input-type=module', '-e', workerCode], { stdio: 'inherit' });
        p.on('error', reject);
        p.on('close', code => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
      }),
  );
  await Promise.all(workers);
  const events = fs
    .readFileSync(eventsFile, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  assert.equal(events.length, 8);
  let active = 0;
  let maxActive = 0;
  for (const e of events) {
    active += e.ev === 'enter' ? 1 : -1;
    maxActive = Math.max(maxActive, active);
  }
  assert.equal(maxActive, 1, `expected mutual exclusion, saw ${maxActive} concurrent holders`);
});

test('acquireLock recovers cleanly when lock holder is killed abruptly', async t => {
  const { home, env } = fixture(t);
  const layout = createLayout({ home, env });
  const readyFile = path.join(home, 'ready');
  const lockUrl = new URL('../dist/core/lock.js', import.meta.url).href;
  const pathsUrl = new URL('../dist/core/paths.js', import.meta.url).href;
  const holderCode = `
    import fs from 'node:fs';
    import { acquireLock } from ${JSON.stringify(lockUrl)};
    import { createLayout } from ${JSON.stringify(pathsUrl)};
    const layout = createLayout({ home: ${JSON.stringify(home)}, env: ${JSON.stringify(env)} });
    await acquireLock(layout, { waitMs: 5000 });
    fs.writeFileSync(${JSON.stringify(readyFile)}, 'ok');
    setTimeout(() => {}, 30000);
  `;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', holderCode], { stdio: 'ignore' });
  t.after(() => {
    try {
      holder.kill('SIGKILL');
    } catch {
      /* exited */
    }
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(readyFile) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(readyFile), true);
  await assert.rejects(() => acquireLock(layout, { waitMs: 0 }), LockBusyError);
  holder.kill('SIGKILL');
  await new Promise(r => holder.once('exit', r));
  const release = await acquireLock(layout, { waitMs: 2000 });
  await release();
});

test('a vendor Claude binary cannot satisfy a missing managed package', t => {
  const { home, env, write } = fixture(t);
  const ctx = createContext({ home, env });
  const entry = ctx.layout.claudeVendorEntry();
  write(entry, 'external');
  fs.chmodSync(entry, 0o755);
  assert.notEqual(adapterByName('claude').resolveBin(ctx.layout), entry);
  assert.equal(removeTool(ctx, 'claude').vendorKept, true);
  assert.equal(fs.readFileSync(entry, 'utf8'), 'external');
});

test('httpRequest strips Authorization header across cross-origin redirects', async () => {
  let receivedAuth = 'UNSET';
  const target = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization ?? null;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;
  const redirector = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/final` });
    res.end();
  });
  await new Promise(r => redirector.listen(0, '127.0.0.1', r));
  const redirPort = redirector.address().port;
  try {
    const res = await httpRequest(`http://127.0.0.1:${redirPort}/start`, {
      headers: { Authorization: 'Bearer sk-should-not-leak' },
    });
    assert.equal(res.status, 200);
    assert.equal(receivedAuth, null);
  } finally {
    target.close();
    redirector.close();
  }
});

test(
  'win32 findUsingPath does not false-match sibling prefix directories',
  { skip: process.platform !== 'win32' },
  async t => {
    const { home, env } = fixture(t);
    const layout = createLayout({ home, env: { ...env, PATH: process.env.PATH }, platform: 'win32' });
    const platform = createPlatform(layout);
    const dirA = path.join(home, 'apps', 'pi');
    const dirB = path.join(home, 'apps', 'pi-extra');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', path.join(dirB, 'worker.js')], {
      stdio: 'ignore',
    });
    t.after(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    });
    await new Promise(r => setTimeout(r, 150));
    assert.deepEqual(platform.processes.findUsingPath(dirA), []);
    const hitsB = platform.processes.findUsingPath(dirB);
    assert.ok(
      hitsB.some(h => h.pid === child.pid),
      'expected worker in dirB to be detected',
    );
  },
);

test(
  'win32 findUsingPath detects Chinese, accented, and apostrophe paths',
  { skip: process.platform !== 'win32' },
  async t => {
    const { home, env } = fixture(t);
    const layout = createLayout({ home, env: { ...env, PATH: process.env.PATH }, platform: 'win32' });
    const platform = createPlatform(layout);
    for (const label of ['中文目录', 'Résumé', "O'Brien"]) {
      const targetDir = path.join(home, 'apps', label);
      fs.mkdirSync(targetDir, { recursive: true });
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', path.join(targetDir, 'worker.js')], {
        stdio: 'ignore',
      });
      t.after(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already exited */
        }
      });
      await new Promise(r => setTimeout(r, 150));
      const hits = platform.processes.findUsingPath(targetDir);
      assert.ok(
        hits.some(h => h.pid === child.pid),
        `expected worker in ${label} to be detected`,
      );
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    }
  },
);

test(
  'darwin launchd plist escapes XML and falls back safely when launchctl is missing',
  { skip: process.platform === 'win32' },
  t => {
    const { home, env } = fixture(t);
    const layout = createLayout({ home, env: { ...env, PATH: path.join(home, 'empty') }, platform: 'darwin' });
    const darwin = createPlatform(layout);
    const res = darwin.scheduler.register(12);
    assert.equal(res.ok, false);
    const plist = path.join(layout.launchAgentsDir(), 'com.agx.update.plist');
    assert.ok(fs.existsSync(plist));
    const body = fs.readFileSync(plist, 'utf8');
    assert.match(body, /<integer>43200<\/integer>/);
    assert.match(body, /com\.agx\.update/);
  },
);

test('deployAll dry-run probes concurrently without creating managed directories', t => {
  const { home, env } = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const layout = createLayout({ home, env });
  const ctx = createContext({ layout });
  const state = {
    provider: 'none',
    defaultModel: DEFAULT_MODEL,
    reasoningEffort: DEFAULT_EFFORT,
    updateIntervalHours: 24,
    tools: {},
    updateTask: null,
    keyValidation: null,
  };
  return deployAll(ctx, state, { dryRun: true, noSchedule: true }).then(res => {
    assert.equal(res.results.length, 5);
    assert.equal(res.task.type, 'skipped');
    assert.equal(fs.existsSync(layout.managedRoot), false);
  });
});

test('cleanup only removes marked work and exact platform temp files', t => {
  for (const platform of ['linux', 'win32', 'darwin']) {
    const { home, env, write } = fixture(t);
    const layout = createLayout({ home, env, platform });
    const stage = createStage(layout, 'codex');
    const deployStage = createStage(layout, 'deploy');
    const deployRetained = createStage(layout, 'deploy');
    const claudeDl = createStage(layout, '.agx-download', layout.claudeVersionsDir());
    const claudeBinDir = path.dirname(layout.claudeVendorEntry());
    const claudeSwap = createStage(layout, '.agx-claude', claudeBinDir);
    const emptyPrev = path.join(claudeBinDir, '.agx-previous-123456');
    fs.mkdirSync(emptyPrev, { recursive: true });
    const updateScript = path.join(layout.libDir, platform === 'win32' ? 'run-update.cmd' : 'run-update.sh');
    const keep = [
      path.join(deployRetained, 'previous', 'keep'),
      path.join(layout.claudeVersionsDir(), '.agx-download-123456', 'unmarked'),
      path.join(claudeBinDir, '.agx-previous-654321', 'previous'),
      path.join(layout.stagingDir, 'codex-123456', 'note'),
      path.join(layout.stagingDir, 'deploy-archive', 'keep'),
      path.join(layout.backupsDir, 'codex-1.0.0-retained', 'previous', 'keep'),
      path.join(layout.credsDir, 'other.dpapi.tmp-123-456'),
      path.join(layout.credsDir, 'deepseek.cred.expected-123-456'),
      path.join(layout.credsDir, platform === 'linux' ? 'deepseek.dpapi.tmp-123-456' : 'deepseek.cred.tmp-123-456'),
    ];
    const remove = [
      layout.stateFile + '.tmp-123-456',
      updateScript + '.tmp-123-456',
      layout.managedBin('claude') + '.tmp-123-456',
    ];
    if (platform !== 'darwin') remove.push(layout.credentialFile() + '.tmp-123-456');
    for (const file of [...keep, ...remove]) write(file, 'fixture');
    assert.equal(cleanupStaging(layout), remove.length + 1);
    for (const dir of [deployStage, claudeDl, claudeSwap, emptyPrev]) assert.ok(fs.existsSync(dir));
    for (const file of [stage, ...remove]) assert.equal(fs.existsSync(file), false);
    for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'fixture');
  }
});

test('all platforms use the same fixed root regardless of the environment', t => {
  const { home } = fixture(t);
  for (const platform of ['win32', 'linux', 'darwin']) {
    const layout = createLayout({ home, env: { AGX_HOME: path.join(home, 'other') }, platform });
    assert.equal(layout.managedRoot, path.join(home, '.agx'));
    assert.equal(layout.binDir, path.join(home, '.agx', 'bin'));
  }
});

test('inspection and scheduled updates never launch or bind unmanaged binaries', { skip: !linux }, t => {
  const { home, run, json, write } = fixture(t);
  for (const tool of ['claude', 'agy']) {
    write(path.join(home, '.local', 'bin', tool), '#!/bin/sh\necho unexpected > "$HOME/ran"\n');
    assert.equal(json('info', tool).bound, false);
  }
  json('list');
  const result = run('update', '--scheduled');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(home, 'ran')), false);
  assert.deepEqual(fs.readdirSync(path.join(home, '.agx', 'bin')), ['agx']);
});

test('a failed crontab read never overwrites existing jobs', { skip: !linux }, t => {
  const { home, env, write } = fixture(t);
  write(path.join(home, 'crontab'), '#!/bin/sh\nif [ "$1" = "-l" ]; then exit 1; fi\necho bad > "$HOME/written"\n');
  const ctx = createContext({ home, env });
  const res = ensureUpdateTask(ctx, { tools: {} });
  assert.equal(res.ok, false);
  assert.equal(fs.existsSync(path.join(home, 'written')), false);
});
