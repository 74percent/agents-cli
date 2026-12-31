#!/usr/bin/env node
import { createInitialState } from '../dist/core/state.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const cli = path.join(projectRoot, 'dist', 'cli.js');
const node = process.execPath;

if (process.platform !== 'linux') {
  console.log('Linux integration tests skipped on this platform.');
  process.exit(0);
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

function makeTemp(prefix = 'agx-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { home, cwd, env = {} } = {}) {
  return spawnSync(node, [cli, ...args], {
    cwd: cwd || home,
    env: {
      PATH: path.dirname(node) + path.delimiter + '/usr/bin:/bin',
      HOME: home,
      USERPROFILE: home,
      npm_config_cache: path.join(home, 'cache'),
      npm_config_registry: 'http://127.0.0.1:1',
      ...env,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
}

function runCliAsync(args, { home, cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [cli, ...args], {
      cwd: cwd || home,
      env: {
        PATH: path.dirname(node) + path.delimiter + '/usr/bin:/bin',
        HOME: home,
        USERPROFILE: home,
        npm_config_cache: path.join(home, 'cache'),
        npm_config_registry: 'http://127.0.0.1:1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      reject(new Error('CLI timeout'));
    }, 30000);
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

await test('help and list/info JSON work with empty home', () => {
  const home = makeTemp();
  try {
    const help = runCli([], { home });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /agx init/);
    const list = runCli(['list', '--json'], { home });
    assert.equal(list.status, 0);
    const items = JSON.parse(list.stdout);
    assert.equal(items.length, 5);
    assert.deepEqual(
      items.map(x => x.tool),
      ['agy', 'claude', 'codex', 'opencode', 'pi'],
    );
    const paths = runCli(['list', '--paths', '--json'], { home });
    assert.equal(paths.status, 0);
    const info = runCli(['info', 'codex', '--json'], { home });
    assert.equal(info.status, 0);
    const codex = JSON.parse(info.stdout);
    assert.equal(codex.tool, 'codex');
    assert.equal(fs.existsSync(path.join(home, '.codex')), false);
    const bad = runCli(['list', 'codex'], { home });
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('Unicode project path is reported without crashing', () => {
  const home = makeTemp();
  try {
    const project = path.join(home, 'Résumé Project');
    fs.mkdirSync(path.join(project, '.pi'), { recursive: true });
    fs.writeFileSync(path.join(project, '.pi', 'settings.json'), '{}\n');
    const res = runCli(['info', 'pi', '--json'], { home, cwd: project });
    assert.equal(res.status, 0);
    const info = JSON.parse(res.stdout);
    const projectPaths = info.paths.filter(p => p.category === 'Project settings').map(p => p.path);
    assert.ok(projectPaths.length > 0);
    assert.ok(projectPaths.every(p => p.includes('Résumé Project')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('npm removes its own package, keeps data, and respects opt-out on update', () => {
  const home = makeTemp();
  try {
    const root = path.join(home, '.agx');
    const prefix = path.join(root, 'apps', 'codex');
    const pkgDir = path.join(prefix, 'node_modules', '@openai', 'codex');
    const entry = path.join(root, 'bin', 'codex');
    const config = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, 'model = "custom"');
    fs.writeFileSync(entry, '#!/bin/sh\n# managed by agx\n');
    fs.writeFileSync(path.join(prefix, 'notes'), 'keep');
    fs.writeFileSync(
      path.join(prefix, 'package.json'),
      JSON.stringify({
        name: 'agx-codex',
        description: 'Managed by agx',
        private: true,
        version: '0.0.0',
        dependencies: { '@openai/codex': '1.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@openai/codex',
        version: '1.0.0',
      }),
    );

    const dryRun = runCli(['remove', 'codex', '--dry-run'], { home });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /Would remove/);
    assert.ok(fs.existsSync(entry) && fs.existsSync(pkgDir));
    const failure = runCli(['remove', 'codex'], { home, env: { PATH: path.join(home, 'empty') } });
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /npm uninstall failed/);
    assert.ok(fs.existsSync(entry) && fs.existsSync(pkgDir));

    // An npm exit permits inspection, never another uninstall or a successful exit.
    const stateFile = path.join(root, 'state.json');
    const pending = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...pending, aiRecovery: true }));
    fs.mkdirSync(path.join(root, 'credentials'), { recursive: true });
    fs.writeFileSync(path.join(root, 'credentials', 'deepseek.cred'), 'fixture');
    fs.writeFileSync(path.join(home, 'systemd-creds'), '#!/bin/sh\necho testing-only\n', { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'npm'), '#!/bin/sh\necho "$1" >> "$HOME/attempts"\nexit 7\n', { mode: 0o755 });
    const mock = path.join(home, 'provider.mjs');
    fs.writeFileSync(
      mock,
      `globalThis.fetch=async()=>Response.json({choices:[{message:{content:'{"action":"inspect"}'}}]});`,
    );
    const inspected = runCli(['remove', 'codex'], {
      home,
      env: { PATH: home + ':/usr/bin:/bin', NODE_OPTIONS: '--import=' + mock },
    });
    assert.equal(inspected.status, 1, inspected.stderr);
    assert.match(inspected.stderr, /Inspected managed files/);
    assert.match(inspected.stderr, /npm uninstall failed \(7\)/);
    assert.equal(fs.readFileSync(path.join(home, 'attempts'), 'utf8'), 'uninstall\n');
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).tools.codex.management, 'removing');
    assert.ok(fs.existsSync(entry) && fs.existsSync(pkgDir));

    const result = runCli(['remove', 'codex'], { home });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(pkgDir), false);
    assert.equal(fs.existsSync(entry), false);
    assert.equal(fs.readFileSync(path.join(prefix, 'notes'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(config, 'utf8'), 'model = "custom"');
    assert.equal(runCli(['remove', 'codex'], { home }).status, 0);
    assert.equal(runCli(['update', '--scheduled'], { home }).status, 0);
    assert.equal(fs.existsSync(entry), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state.json'))).tools.codex.management, 'disabled');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('remove rejects unknown ownership and honors the update lock', () => {
  const home = makeTemp();
  try {
    const root = path.join(home, '.agx');
    const dir = path.join(root, 'apps', 'pi');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"user-project"}');
    assert.match(runCli(['remove', 'pi'], { home }).stderr, /ownership/);
    fs.mkdirSync(path.join(root, 'tmp', 'update.lock.d'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'tmp', 'update.lock.d', 'owner.json'),
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
      }),
    );
    assert.equal(runCli(['remove', 'codex'], { home }).status, 1);
    assert.ok(fs.existsSync(path.join(dir, 'package.json')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('remove agy preserves a pre-existing executable and user settings', () => {
  const home = makeTemp();
  try {
    const cliRoot = path.join(home, '.agx');
    fs.mkdirSync(path.join(cliRoot, 'bin'), { recursive: true });
    const vendor = path.join(home, '.local', 'bin', 'agy');
    fs.mkdirSync(path.dirname(vendor), { recursive: true });
    fs.writeFileSync(vendor, '#!/bin/sh\necho 1.6.6\n', { mode: 0o755 });
    fs.symlinkSync(vendor, path.join(cliRoot, 'bin', 'agy'));
    fs.writeFileSync(
      path.join(cliRoot, 'state.json'),
      JSON.stringify({ ...createInitialState(), tools: { agy: { management: 'managed', boundTarget: vendor } } }),
    );
    const dataDir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), '{}\n');
    const res = runCli(['remove', 'agy'], { home });
    assert.equal(res.status, 0);
    assert.equal(fs.existsSync(path.join(cliRoot, 'bin', 'agy')), false);
    assert.equal(runCli(['update', '--scheduled'], { home }).status, 0);
    assert.equal(fs.existsSync(path.join(cliRoot, 'bin', 'agy')), false);
    assert.equal(fs.existsSync(vendor), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('Claude removal keeps an unowned installation and settings', () => {
  const home = makeTemp();
  try {
    const version = '2.1.358';
    const versionsDir = path.join(home, '.local', 'share', 'claude', 'versions');
    const versionFile = path.join(versionsDir, version);
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.writeFileSync(versionFile, '#!/bin/sh\\nexit 1\\n', { mode: 0o755 });
    const entry = path.join(home, '.local', 'bin', 'claude');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.symlinkSync(versionFile, entry);
    const wrapperDir = path.join(home, '.agx', 'bin');
    fs.mkdirSync(wrapperDir, { recursive: true });
    fs.writeFileSync(path.join(wrapperDir, 'claude'), '#!/bin/sh\n# managed by agx\n');
    const claudeConfigDir = path.join(home, '.claude');
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.writeFileSync(path.join(claudeConfigDir, 'settings.json'), '{"model":"x"}\n');

    const infoRes = runCli(['info', 'claude', '--json'], { home });
    assert.equal(infoRes.status, 0);
    const info = JSON.parse(infoRes.stdout);
    assert.equal(info.installed, false);
    assert.equal(info.version, null);
    assert.equal(info.installDir, path.join(home, '.agx', 'apps', 'claude'));
    assert.ok(info.paths.some(item => item.path === entry));
    const removeRes = runCli(['remove', 'claude'], { home });
    assert.equal(removeRes.status, 0);
    assert.match(removeRes.stdout, /external installation retained/);
    assert.equal(fs.existsSync(path.join(wrapperDir, 'claude')), false);
    assert.ok(fs.existsSync(entry));
    assert.ok(fs.existsSync(versionFile));
    assert.equal(runCli(['update', '--scheduled'], { home }).status, 0);
    assert.equal(fs.existsSync(path.join(wrapperDir, 'claude')), false);
    assert.equal(fs.readFileSync(path.join(claudeConfigDir, 'settings.json'), 'utf8'), '{"model":"x"}\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('init and install distinguish retained copies, failed cleanup and cached model checks', async () => {
  const home = makeTemp();
  const name = '@opencode/cli';
  const version = '2.0.0';
  const server = http.createServer((req, res) =>
    res.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: { name, version } } })),
  );
  await listen(server);
  try {
    const env = {
      npm_config_registry: `http://127.0.0.1:${server.address().port}`,
      PATH: path.join(home, 'bin') + ':' + path.dirname(node) + ':/usr/bin:/bin',
      npm_config_prefix: path.join(home, 'old'),
    };
    const put = (file, data) => {
      const dest = path.join(home, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o755 });
      return dest;
    };
    const app = '.agx/apps/opencode/node_modules/';
    put(app + name + '/package.json', { name, version });
    put(app + name + '/bin/opencode.exe', 'new');
    put(app + '.bin/opencode', '#!/bin/sh\n[ "$1" = --version ] || exit 9\necho 2.0.0\n');
    const old = put('.opencode/bin/opencode', 'old');
    const tools = Object.fromEntries(['agy', 'claude', 'pi', 'codex'].map(tool => [tool, { management: 'disabled' }]));
    tools.opencode = {
      management: 'managed',
      version,
      verification: {
        status: 'passed',
        provider: 'deepseek',
        configuredModel: 'deepseek-flash',
        configuredEffort: 'high',
      },
    };
    put('.agx/state.json', { ...createInitialState(), tools });
    const invoke = (...args) => runCliAsync(args, { home, env });
    const setup = await invoke('init', '--no-schedule', '--no-key');
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);
    assert.match(setup.stdout, /Retained standalone OpenCode/);
    assert.doesNotMatch(setup.stdout, /retry agx install|Setup incomplete/i);
    put('.agx/credentials/deepseek.cred', 'fixture');
    put('bin/systemd-creds', '#!/bin/sh\necho testing-only\n');
    assert.match(setup.stdout, /OpenCode\s+2\.0\.0\s+OK\s+Restart required\s+No key/);
    env.PATH = path.join(home, '.agx/bin') + ':' + env.PATH;
    const install = await invoke('install', 'opencode');
    assert.equal(install.status, 0, install.stderr + install.stdout);
    assert.match(install.stdout, /OpenCode\s+2\.0\.0\s+OK\s+OK\s+Cached/);
    assert.match(install.stdout, /1\/1 managed launchers runnable/);
    assert.doesNotMatch(install.stderr, /Checking DeepSeek connectivity/);
    assert.equal(fs.readFileSync(old, 'utf8'), 'old');
    const conflict = put('bin/opencode', '#!/bin/sh\nexit 75\n');
    const shadowed = runCli(['doctor', '--json'], {
      home,
      env: { ...env, PATH: path.dirname(conflict) + ':' + env.PATH },
    });
    assert.equal(shadowed.status, 1);
    const row = JSON.parse(shadowed.stdout).runtime[0];
    assert.equal(row.runtime, 'OK');
    assert.equal(row.path, 'Conflict');
    fs.unlinkSync(conflict);
    const real = put(app + '.bin/opencode', '#!/bin/sh\necho 9.9.9\n');
    const mismatch = runCli(['doctor', '--json'], { home, env });
    assert.equal(mismatch.status, 1);
    assert.equal(JSON.parse(mismatch.stdout).runtime[0].runtime, 'Mismatch');
    fs.writeFileSync(real, '#!/bin/sh\n[ "$1" = --version ] || exit 9\necho 2.0.0\n');
    const pkg = 'old/lib/node_modules/' + name;
    put(pkg + '/package.json', { name, version: '1.0.0', bin: { opencode: 'index.js' } });
    const target = put(pkg + '/index.js', 'old');
    fs.mkdirSync(path.join(home, 'old/bin'), { recursive: true });
    fs.symlinkSync(target, path.join(home, 'old/bin/opencode'));
    put('bin/npm', '#!/bin/sh\nif [ "$1" = prefix ]; then echo "$npm_config_prefix"; exit 0; fi\nexit 1\n');
    for (const args of [
      ['init', '--no-schedule', '--no-key'],
      ['install', 'opencode'],
    ]) {
      const failure = await invoke(...args);
      assert.equal(failure.status, 1, failure.stderr + failure.stdout);
      assert.match(failure.stdout, /Migration failed.*npm uninstall failed/);
      assert.match(failure.stdout, /retry agx install opencode/);
      assert.ok(fs.existsSync(target));
    }
    fs.unlinkSync(path.join(home, 'bin/npm'));
    const current = JSON.parse(fs.readFileSync(path.join(home, '.agx/state.json'), 'utf8'));
    delete current.tools.opencode.verification;
    put('.agx/state.json', current);
    const rejected = await invoke('init', '--no-schedule', '--no-key');
    assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
    assert.match(rejected.stdout, /OpenCode\s+2\.0\.0\s+OK\s+OK\s+Failed/);
    assert.doesNotMatch(rejected.stdout, /Setup complete/);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('network error preserves installed old program', async () => {
  const home = makeTemp();
  let attempts = 0;
  const server = http.createServer((req, res) => {
    attempts++;
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('mock failure');
  });
  await listen(server);
  try {
    const port = server.address().port;
    const app = path.join(home, '.agx', 'apps', 'codex');
    const pkgDir = path.join(app, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(path.join(app, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"@openai/codex","version":"0.180.0"}\n');
    const fakeBin = path.join(app, 'node_modules', '.bin', 'codex');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho 0.180.0\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(home, '.agx', 'state.json'),
      JSON.stringify({ ...createInitialState(), tools: { codex: { management: 'managed' } } }),
    );
    fs.writeFileSync(path.join(app, 'MARKER'), 'keep');
    const res = await runCliAsync(['update', 'codex'], {
      home,
      env: { npm_config_registry: `http://127.0.0.1:${port}` },
    });
    assert.equal(res.status, 1);
    assert.equal(attempts, 3);
    assert.match(res.stderr, /request interrupted/i);
    assert.match(res.stderr, /Retrying in 2s \(2\/3\)/);
    assert.match(res.stderr, /Retrying in 5s \(3\/3\)/);
    assert.match(res.stdout, /kept current installation|Failed/);
    assert.equal(fs.readFileSync(path.join(app, 'MARKER'), 'utf8'), 'keep');
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('in-use tool defers update and keeps old program', async () => {
  const home = makeTemp();
  const server = http.createServer((req, res) => {
    const meta = {
      name: '@openai/codex',
      'dist-tags': { latest: '9.9.9' },
      versions: {
        '9.9.9': {
          name: '@openai/codex',
          version: '9.9.9',
          os: ['linux', 'darwin', 'win32'],
          cpu: ['x64', 'arm64'],
          dist: { tarball: 'http://127.0.0.1:1/bad.tgz' },
        },
      },
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(meta));
  });
  await listen(server);
  let sleeper = null;
  try {
    const port = server.address().port;
    const app = path.join(home, '.agx', 'apps', 'codex');
    const pkgDir = path.join(app, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(path.join(app, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"@openai/codex","version":"0.180.0"}\n');
    const fakeBin = path.join(app, 'node_modules', '.bin', 'codex');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho 0.180.0\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(home, '.agx', 'state.json'),
      JSON.stringify({ ...createInitialState(), tools: { codex: { management: 'managed' } } }),
    );
    fs.writeFileSync(path.join(app, 'MARKER'), 'keep');
    sleeper = spawn('sleep', ['5'], { cwd: app, stdio: 'ignore' });
    await sleep(200);
    const res = await runCliAsync(['update', 'codex'], {
      home,
      env: { npm_config_registry: `http://127.0.0.1:${port}` },
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /Deferred \(in use\)/);
    assert.equal(fs.readFileSync(path.join(app, 'MARKER'), 'utf8'), 'keep');
  } finally {
    if (sleeper) {
      try {
        sleeper.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('credential store fails closed without a backend', async () => {
  const home = makeTemp();
  try {
    const script = `import { createPlatform } from './dist/platform/index.js';
      import { createLayout } from './dist/core/paths.js';
      import { NoSecureStoreError } from './dist/platform/index.js';
      const platform = createPlatform(createLayout());
      if (platform.credentials.status().available) process.exit(1);
      try { platform.credentials.save('dummy'); process.exit(2); }
      catch (err) { if (!(err instanceof NoSecureStoreError)) throw err; }`;
    const res = spawnSync(node, ['--input-type=module', '-e', script], {
      cwd: projectRoot,
      env: { HOME: home, USERPROFILE: home, PATH: home },
    });
    assert.equal(res.status, 0, res.stderr.toString());
    assert.deepEqual(fs.readdirSync(home), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

if (failed > 0) {
  console.error(`\n${failed} test(s) failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\n${passed} tests passed`);
