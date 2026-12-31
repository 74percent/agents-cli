import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { adapterByName } from '../dist/adapters/index.js';
import { globalPackage } from '../dist/installers/npm.js';
import { npmPrefixes } from '../dist/installers/migrate.js';

import { createContext, migrateInstallations } from '../dist/services.js';

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o755 });
}
function fixture(t, tool = 'codex') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agx migration '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prefix = path.join(home, 'old npm');
  const env = {
    ...process.env,
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: path.join(home, '.pi', 'agent'),
    HOME: home,
    USERPROFILE: home,
    npm_config_prefix: prefix,
    npm_config_cache: path.join(home, 'cache'),
    npm_config_userconfig: path.join(home, '.npmrc'),
    npm_config_offline: 'true',
  };
  delete env.Path;
  delete env.NPM_CONFIG_PREFIX;
  const ctx = createContext({ home, env });
  const { layout } = ctx;
  const pkg = { codex: '@openai/codex', pi: '@earendil-works/pi-coding-agent', opencode: '@opencode/cli' }[tool];
  write(path.join(layout.appDir(tool), 'node_modules', pkg, 'package.json'), { name: pkg, version: '2.0.0' });
  const win = process.platform === 'win32';
  write(
    path.join(layout.appDir(tool), 'node_modules', '.bin', tool + (win ? '.cmd' : '')),
    win ? '@echo off\r\necho 2.0.0\r\n' : '#!/bin/sh\necho 2.0.0\n',
  );
  ctx.platform.shims.writeToolLauncher({ name: tool });
  write(
    path.join(layout.libDir, 'launcher.js'),
    fs.readFileSync(fileURLToPath(new URL('../dist/launcher.js', import.meta.url)), 'utf8'),
  );
  write(path.join(layout.libDir, 'package.json'), { type: 'module' });
  const migrate = (opts = {}, changes = {}) => {
    const result = { tool, ok: true, version: '2.0.0', outcome: 'reused', action: 'Reused', ...changes };
    migrateInstallations(ctx, [result], opts);
    return result;
  };
  return { ctx, layout, home, prefix, env, migrate, pkg };
}

function installGlobal(env, prefix, pkg, commands) {
  const src = path.join(env.HOME, 'source');
  write(path.join(src, 'package.json'), {
    name: pkg,
    version: '1.0.0',
    bin: Object.fromEntries(commands.map(name => [name, 'index.js'])),
  });
  write(path.join(src, 'index.js'), '#!/usr/bin/env node\nconsole.log("1.0.0")');
  const npm = (...args) => {
    const child = spawn.sync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      [...args, '--offline', '--ignore-scripts', '--no-fund', '--no-audit'],
      { env, cwd: src, encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
  };
  npm('pack');
  npm('install', '--global', '--prefix', prefix, './' + pkg.replace(/^@/, '').replace('/', '-') + '-1.0.0.tgz');
  return path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules', pkg);
}

test('real npm migration checks the launcher, skips updates and preserves data', t => {
  const { home, layout, ctx, env, migrate, pkg, prefix } = fixture(t);
  const config = path.join(home, '.codex', 'config.toml');
  write(config, 'keep');
  const old = installGlobal(env, prefix, pkg, ['codex']);
  assert.equal(fs.existsSync(layout.stateFile), false);
  assert.match(migrate({ dryRun: true }).detail, /Would remove global/);
  assert.equal(fs.existsSync(layout.stateFile), false);
  assert.equal(migrate({ scheduled: true }).detail, undefined);
  assert.equal(migrate({}, { ok: false }).detail, undefined);
  assert.equal(migrate({}, { outcome: 'deferred' }).detail, undefined);
  assert.equal(migrate({}, { outcome: 'retained' }).detail, undefined);
  assert.match(migrate({}, { version: '3.0.0' }).detail, /launcher failed/);
  ctx.platform.processes.findUsingPath = () => [{ pid: 1 }];
  assert.match(migrate().detail, /in use/);
  assert.ok(fs.existsSync(old));
  ctx.platform.processes.findUsingPath = () => [];
  const result = migrate();
  assert.match(result.detail, /Removed global/);
  assert.ok(!fs.existsSync(old));
  assert.equal(fs.readFileSync(config, 'utf8'), 'keep');
  assert.ok(fs.existsSync(layout.managedBin('codex')));
  assert.doesNotMatch(migrate().detail || '', /Removed global/);
});

test('OpenCode checks all aliases across user npm prefixes on PATH', t => {
  const { home, layout, ctx, env, migrate, pkg, prefix } = fixture(t, 'opencode');
  ctx.platform.processes.findUsingPath = () => [];
  const other = path.join(home, 'second');
  const first = installGlobal(env, prefix, pkg, ['opencode', 'opencode2']);
  const second = installGlobal(env, other, pkg, ['opencode']);
  const win = process.platform === 'win32';
  layout.env.PATH += path.delimiter + (win ? other : path.join(other, 'bin'));
  const alias = path.join(prefix, win ? '' : 'bin', win ? 'opencode2.cmd' : 'opencode2');
  const backup = alias + '.original';
  fs.renameSync(alias, backup);
  write(alias, 'custom');
  const result = migrate();
  assert.equal(result.migrationPending, undefined);
  assert.match(result.detail, /Retained global|Retained @opencode/);
  assert.ok(fs.existsSync(first) && !fs.existsSync(second), result.detail);
  assert.equal(fs.readFileSync(alias, 'utf8'), 'custom');
  fs.unlinkSync(alias);
  fs.renameSync(backup, alias);
  const project = path.join(prefix, 'package.json');
  write(project, { private: true });
  assert.doesNotMatch(migrate().detail || '', /Removed global/);
  assert.ok(fs.existsSync(first) && fs.existsSync(alias));
  fs.unlinkSync(project);
  assert.match(migrate().detail, /Removed global/);
  assert.ok(!fs.existsSync(first) && !fs.existsSync(alias));
});

test('foreign command with the same package name is never uninstalled', t => {
  const { prefix, home, layout, migrate, pkg } = fixture(t);
  const win = process.platform === 'win32';
  const dir = path.join(prefix, win ? '' : 'lib', 'node_modules', pkg);
  write(path.join(dir, 'package.json'), { name: pkg, version: '1.0.0', bin: { codex: 'index.js' } });
  write(path.join(dir, 'index.js'), 'old');
  const cmd = path.join(prefix, win ? '' : 'bin', win ? 'codex.cmd' : 'codex');
  write(cmd, 'custom');
  const unrelated = path.join(home, 'project', 'node_modules', '.bin', 'codex');
  write(unrelated, 'keep');
  layout.env.PATH += path.delimiter + path.dirname(unrelated);
  assert.match(migrate().detail, /unrecognized/);
  assert.equal(fs.readFileSync(cmd, 'utf8'), 'custom');
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  assert.ok(fs.existsSync(dir));
});

test('Pi migration validates releases and never removes adjacent user data', t => {
  const { layout, migrate, pkg, ctx, home } = fixture(t, 'pi');
  const base = layout.piAgentDir();
  const root = path.join(base, 'install');
  const session = path.join(base, 'sessions', 'example.jsonl');
  const release = path.join(root, 'releases', '1.0.0');
  const marker = path.join(root, 'managed-install.json');
  write(session, 'keep');
  write(path.join(base, 'auth.json'), 'keep');
  write(marker, { kind: 'unknown' });
  write(path.join(root, 'current-version'), '1.0.0');
  write(path.join(release, 'node_modules', pkg, 'package.json'), {
    name: pkg,
    version: '1.0.0',
    bin: { pi: 'cli.js' },
  });
  write(path.join(release, 'node_modules', pkg, 'cli.js'), 'fixture');
  write(path.join(release, 'metadata.json'), { version: '1.0.0' });
  write(path.join(release, 'package.json'), { dependencies: { [pkg]: '1.0.0' } });
  const win = process.platform === 'win32';
  const files = win ? ['pi', 'pi.cmd', 'pi.ps1', 'pi-launcher.js'] : ['pi'];
  for (const file of files)
    write(path.join(base, 'bin', file), 'pi-launcher.js PI_MANAGED_INSTALL_ROOT current-version');
  assert.match(migrate().detail, /unrecognized Pi/);
  write(marker, { kind: 'pi-managed-install', schemaVersion: 1, layout: 'releases-v1' });
  assert.match(migrate({ dryRun: true }).detail, /Would remove Pi/);
  assert.ok(fs.existsSync(release));
  ctx.platform.processes.findUsingPath = () => [];
  const original = fs.readdirSync;
  const fault = t.mock.method(fs, 'readdirSync', (file, ...args) => {
    if (file === path.dirname(release)) throw new Error('unexpected inspection failure');
    return original(file, ...args);
  });
  const failure = migrate();
  fault.mock.restore();
  assert.equal(failure.migrationPending, true);
  assert.match(failure.detail, /Migration failed.*unexpected inspection failure/);
  const custom = path.join(release, 'notes.txt');
  write(custom, 'keep');
  const retained = migrate();
  assert.equal(retained.migrationPending, undefined);
  assert.match(retained.detail, /Retained Pi/);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'keep');
  fs.unlinkSync(custom);
  const extra = path.join(root, 'releases', '.DS_Store');
  write(extra, 'keep');
  assert.match(migrate().detail, /Retained Pi/);
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');
  fs.unlinkSync(extra);
  const rename = fs.renameSync;
  const interruption = t.mock.method(fs, 'renameSync', (file, target) => {
    if (file === marker) throw new Error('busy marker');
    rename(file, target);
  });
  const failed = migrate();
  assert.match(failed.detail, /busy marker/);
  assert.equal(failed.migrationPending, true);
  interruption.mock.restore();
  assert.ok(fs.existsSync(release) && fs.existsSync(marker));
  const link = path.join(home, '.local', 'bin', 'pi');
  if (!win) {
    const aliases = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-pi-alias-'));
    t.after(() => fs.rmSync(aliases, { recursive: true, force: true }));
    const alias = path.join(aliases, 'profile');
    fs.symlinkSync(fs.realpathSync(home), alias);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(alias, '.pi', 'agent', 'bin', 'pi'), link);
  }
  const userFile = path.join(root, 'notes.txt');
  const pending = path.join(root, 'staging', 'work');
  write(userFile, 'user data');
  write(pending, 'other');
  assert.match(migrate({ dryRun: true }).detail, /Would retain .*staging/);
  const result = migrate();
  assert.match(result.detail, /Removed Pi.*Retained .*install.*Retained .*staging/);
  assert.equal(result.migrationPending, undefined);
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'user data');
  assert.equal(fs.readFileSync(pending, 'utf8'), 'other');
  assert.ok(!fs.existsSync(marker) && !fs.existsSync(release));
  if (!win) assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(session, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(base, 'auth.json'), 'utf8'), 'keep');
});

test('standalone OpenCode is only removed after comparing the installed binary', t => {
  const { layout, home, migrate, pkg, ctx } = fixture(t, 'opencode');
  const win = process.platform === 'win32';
  const old = path.join(home, '.opencode', 'bin', win ? 'opencode.exe' : 'opencode');
  const alias = path.join(path.dirname(old), win ? 'opencode2.cmd' : 'opencode2');
  write(alias, win ? '@echo off\r\n"%~dp0opencode.exe" %*' : '#!/bin/sh\nexec "$(dirname "$0")/opencode" "$@"');
  write(path.join(layout.appDir('opencode'), 'node_modules', pkg, 'bin', 'opencode.exe'), 'verified');
  write(old, 'foreign');
  ctx.platform.processes.findUsingPath = () => [];
  const retained = migrate();
  assert.equal(retained.migrationPending, undefined);
  assert.match(retained.detail, /Retained standalone OpenCode/);
  assert.match(migrate({ dryRun: true }).detail, /Retained standalone OpenCode/);
  assert.equal(fs.readFileSync(old, 'utf8'), 'foreign');
  write(old, 'verified');
  ctx.platform.processes.findUsingPath = () => {
    fs.renameSync(old, old + '.previous');
    write(old, 'replacement');
    return [];
  };
  assert.equal(migrate().migrationPending, true);
  assert.equal(fs.readFileSync(old, 'utf8'), 'replacement');
  assert.ok(fs.existsSync(alias));
  ctx.platform.processes.findUsingPath = () => [];
  write(old, 'verified');
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, 'unlinkSync', file => {
    if (file === alias) throw new Error('alias busy');
    return unlink(file);
  });
  assert.equal(migrate().migrationPending, true);
  assert.ok(fs.existsSync(old) && fs.existsSync(alias));
  fault.mock.restore();
  assert.match(migrate().detail, /Removed standalone/);
  assert.ok(!fs.existsSync(old) && !fs.existsSync(alias));
});

test('Pi trees outside home are retained without a retry', t => {
  const { layout, migrate } = fixture(t, 'pi');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-external-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  layout.env.PI_CODING_AGENT_DIR = outside;
  const marker = path.join(outside, 'install', 'managed-install.json');
  write(marker, 'external');
  const result = migrate();
  assert.match(result.detail, /Retained Pi/);
  assert.equal(result.migrationPending, undefined);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'external');
});

test('Claude recognizes the physical home without accepting child links', { skip: process.platform === 'win32' }, t => {
  const { home, env } = fixture(t);
  const real = fs.realpathSync(home);
  const aliases = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-alias-'));
  t.after(() => fs.rmSync(aliases, { recursive: true, force: true }));
  const alias = path.join(aliases, 'home-alias');
  fs.symlinkSync(real, alias);
  env.npm_config_prefix = path.join(real, '.local');
  const pkg = '@anthropic-ai/claude-code';
  const dir = installGlobal(env, env.npm_config_prefix, pkg, ['claude']);
  const { layout } = createContext({ home: alias, env });
  const entry = layout.claudeVendorEntry();
  fs.unlinkSync(entry);
  fs.symlinkSync(path.join(dir, 'index.js'), entry);
  const inspect = layout =>
    globalPackage(
      layout,
      npmPrefixes(layout).find(p => fs.realpathSync(p) === path.join(real, '.local')),
      pkg,
      'claude',
    );
  assert.equal(fs.realpathSync(inspect(layout).dir), dir);
  env.npm_config_prefix = path.join(alias, '.local');
  const physical = createContext({ home: real, env }).layout;
  assert.equal(fs.realpathSync(inspect(physical).dir), dir);
  fs.unlinkSync(entry);
  fs.symlinkSync(path.join(home, 'custom'), entry);
  assert.throws(() => inspect(layout), /unrecognized link/);
});
