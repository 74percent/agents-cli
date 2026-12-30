#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const cli = path.join(projectRoot, 'src', 'cli.mjs');
const node = process.execPath;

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

function makeTemp(prefix = 'agents-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, { home, cwd, env = {} } = {}) {
  return spawnSync(node, [cli, ...args], {
    cwd: cwd || home,
    env: { ...process.env, HOME: home, ...env },
    encoding: 'utf8',
    timeout: 30000,
  });
}

function runCliAsync(args, { home, cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [cli, ...args], {
      cwd: cwd || home,
      env: { ...process.env, HOME: home, ...env },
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
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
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
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

await test('help and list/info JSON work with empty home', () => {
  const home = makeTemp();
  try {
    const help = runCli([], { home });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /agents init/);
    const list = runCli(['list', '--json'], { home });
    assert.equal(list.status, 0);
    const items = JSON.parse(list.stdout);
    assert.equal(items.length, 5);
    assert.deepEqual(items.map((x) => x.tool), ['pi', 'opencode', 'codex', 'claude', 'agy']);
    const paths = runCli(['list', '--paths', '--json'], { home });
    assert.equal(paths.status, 0);
    const info = runCli(['info', 'codex', '--json'], { home });
    assert.equal(info.status, 0);
    const codex = JSON.parse(info.stdout);
    assert.equal(codex.tool, 'codex');
    assert.equal(fs.existsSync(path.join(home, '.codex')), false);
    const bad = runCli(['list', 'codex'], { home });
    assert.equal(bad.status, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('Chinese project path is reported without crashing', () => {
  const home = makeTemp();
  try {
    const project = path.join(home, '中文 项目');
    fs.mkdirSync(path.join(project, '.pi'), { recursive: true });
    fs.writeFileSync(path.join(project, '.pi', 'settings.json'), '{}\n');
    const res = runCli(['info', 'pi', '--json'], { home, cwd: project });
    assert.equal(res.status, 0);
    const info = JSON.parse(res.stdout);
    const projectPaths = info.paths.filter((p) => p.category === '项目配置').map((p) => p.path);
    assert.ok(projectPaths.length > 0);
    assert.ok(projectPaths.every((p) => p.includes('中文 项目')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('remove codex keeps user data and removes managed app/entry only', () => {
  const home = makeTemp();
  try {
    const cliRoot = path.join(home, '.agents', 'cli');
    fs.mkdirSync(path.join(cliRoot, 'apps', 'codex'), { recursive: true });
    fs.mkdirSync(path.join(cliRoot, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(cliRoot, 'bin', 'codex'), '#!/bin/sh\n# managed by agents CLI\n');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n');
    const res = runCli(['remove', 'codex'], { home });
    assert.equal(res.status, 0);
    assert.equal(fs.existsSync(path.join(cliRoot, 'apps', 'codex')), false);
    assert.equal(fs.existsSync(path.join(cliRoot, 'bin', 'codex')), false);
    assert.equal(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), 'model = "x"\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('remove agy only unbinds managed symlink and keeps vendor/data', () => {
  const home = makeTemp();
  try {
    const cliRoot = path.join(home, '.agents', 'cli');
    fs.mkdirSync(path.join(cliRoot, 'bin'), { recursive: true });
    const vendor = path.join(home, '.local', 'bin', 'agy');
    fs.mkdirSync(path.dirname(vendor), { recursive: true });
    fs.writeFileSync(vendor, '#!/bin/sh\necho 1.6.6\n', { mode: 0o755 });
    fs.symlinkSync(vendor, path.join(cliRoot, 'bin', 'agy'));
    const dataDir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), '{}\n');
    const res = runCli(['remove', 'agy'], { home });
    assert.equal(res.status, 0);
    assert.equal(fs.existsSync(path.join(cliRoot, 'bin', 'agy')), false);
    assert.equal(fs.existsSync(vendor), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('claude official layout info and remove keep config/data', () => {
  const home = makeTemp();
  try {
    const version = '2.1.358';
    const versionsDir = path.join(home, '.local', 'share', 'claude', 'versions');
    const versionFile = path.join(versionsDir, version);
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.writeFileSync(versionFile, '#!/bin/sh\necho "2.1.358 (Claude Code)"\n', { mode: 0o755 });
    const entry = path.join(home, '.local', 'bin', 'claude');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.symlinkSync(versionFile, entry);
    const wrapperDir = path.join(home, '.agents', 'cli', 'bin');
    fs.mkdirSync(wrapperDir, { recursive: true });
    fs.writeFileSync(path.join(wrapperDir, 'claude'), '#!/bin/sh\n# managed by agents CLI\n');
    const claudeConfigDir = path.join(home, '.claude');
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.writeFileSync(path.join(claudeConfigDir, 'settings.json'), '{"model":"x"}\n');

    const infoRes = runCli(['info', 'claude', '--json'], { home });
    assert.equal(infoRes.status, 0);
    const info = JSON.parse(infoRes.stdout);
    assert.equal(info.installed, true);
    assert.equal(info.version, '2.1.358');
    assert.match(info.source, /downloads\.claude\.ai/);
    assert.equal(info.installDir, versionsDir);

    const removeRes = runCli(['remove', 'claude'], { home });
    assert.equal(removeRes.status, 0);
    assert.equal(fs.existsSync(path.join(wrapperDir, 'claude')), false);
    assert.equal(fs.existsSync(entry), false);
    assert.equal(fs.existsSync(versionFile), false);
    assert.equal(fs.readFileSync(path.join(claudeConfigDir, 'settings.json'), 'utf8'), '{"model":"x"}\n');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await test('network error preserves installed old program', async () => {
  const home = makeTemp();
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('mock failure');
  });
  await listen(server);
  try {
    const port = server.address().port;
    const app = path.join(home, '.agents', 'cli', 'apps', 'codex');
    const pkgDir = path.join(app, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(path.join(app, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"@openai/codex","version":"0.180.0"}\n');
    const fakeBin = path.join(app, 'node_modules', '.bin', 'codex');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho 0.180.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(app, 'MARKER'), 'keep');
    const res = await runCliAsync(['update', 'codex'], {
      home,
      env: { npm_config_registry: `http://127.0.0.1:${port}` },
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /保留原程序|失败/);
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
    const app = path.join(home, '.agents', 'cli', 'apps', 'codex');
    const pkgDir = path.join(app, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(path.join(app, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"@openai/codex","version":"0.180.0"}\n');
    const fakeBin = path.join(app, 'node_modules', '.bin', 'codex');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho 0.180.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(app, 'MARKER'), 'keep');
    sleeper = spawn('sleep', ['5'], { cwd: app, stdio: 'ignore' });
    await sleep(200);
    const res = await runCliAsync(['update', 'codex'], {
      home,
      env: { npm_config_registry: `http://127.0.0.1:${port}` },
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /延后（工具正在使用）/);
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

await test('secure credential store roundtrip in temp home', async () => {
  const home = makeTemp();
  const prevHome = process.env.HOME;
  try {
    process.env.HOME = home;
    const creds = await import(`file://${path.join(projectRoot, 'src', 'creds.mjs')}`);
    const status = creds.secureStoreStatus();
    if (!status.available) {
      console.log(`SKIP secure store unavailable: ${status.detail}`);
      return;
    }
    creds.saveKey('smoke-dummy-key');
    const got = creds.readKey();
    assert.equal(got.key, 'smoke-dummy-key');
    creds.deleteKey();
    assert.equal(creds.readKey(), null);
  } finally {
    process.env.HOME = prevHome || home;
    fs.rmSync(home, { recursive: true, force: true });
  }
});


if (failed > 0) {
  console.error(`\n${failed} test(s) failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\n${passed} tests passed`);
