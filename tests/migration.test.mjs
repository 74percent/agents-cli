import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { adapterByName } from '../dist/adapters/index.js';
import { sharedClaudePackage } from '../dist/installers/migrate.js';
import { loadState } from '../dist/core/state.js';
import { createContext, migrateInstallations, removeTool, runInstallers } from '../dist/services.js';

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
    const result = { tool, ok: true, version: '2.0.0', action: 'Reused', ...changes };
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
  assert.equal(migrate({}, { action: 'Deferred (in use)' }).detail, undefined);
  assert.equal(migrate({}, { action: 'Reused (incompatible platform)' }).detail, undefined);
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
  const second = installGlobal(env, other, 'opencode-ai', ['opencode']);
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

test(
  'Claude preserves its shared npm entry until the native download verifies',
  { skip: process.platform === 'win32' },
  async t => {
    const { home, layout, ctx, env } = fixture(t);
    ctx.platform.processes.findUsingPath = () => [];
    const prefix = path.join(home, '.local');
    env.npm_config_prefix = prefix;
    const old = installGlobal(env, prefix, '@anthropic-ai/claude-code', ['claude']);
    const entry = layout.claudeVendorEntry();
    const original = fs.readlinkSync(entry);
    const body = '#!/bin/sh\necho 2.0.0\n';
    const checksum = createHash('sha256').update(body).digest('hex');
    let damaged = true;
    t.mock.method(globalThis, 'fetch', async input => {
      const url = new URL(input);
      if (url.pathname.endsWith('/latest')) return new Response('2.0.0');
      if (!url.pathname.endsWith('/manifest.json')) return new Response(damaged ? 'corrupt' : body);
      const key = process.platform + '-' + process.arch;
      return Response.json({ platforms: { [key]: { checksum }, [key + '-musl']: { checksum } } });
    });
    const install = async dryRun => {
      const options = { dryRun, migrate: true };
      const results = await runInstallers(ctx, loadState(layout), [adapterByName('claude')], options);
      migrateInstallations(ctx, results, options);
      return results[0];
    };
    assert.match((await install(true)).detail, /Would remove global/);
    assert.match((await install(false)).detail, /checksum mismatch/);
    assert.equal(fs.readlinkSync(entry), original);
    assert.ok(fs.existsSync(old));
    damaged = false;
    const npm = spawn.sync;
    const fail = t.mock.method(spawn, 'sync', (cmd, args, opts) =>
      args.includes('uninstall') ? { status: 1 } : npm(cmd, args, opts),
    );
    assert.equal((await install(false)).migrationPending, true);
    fail.mock.restore();
    assert.equal(fs.readFileSync(entry, 'utf8'), body);
    assert.match(removeTool(ctx, 'claude', { dryRun: true }).detail, /would restore npm entry/);
    assert.equal(fs.readFileSync(entry, 'utf8'), body);
    const unlink = fs.unlinkSync;
    const interruption = t.mock.method(fs, 'unlinkSync', file => {
      if (file === path.join(layout.claudeVersionsDir(), '2.0.0'))
        throw new Error('interrupted after entry restoration');
      unlink(file);
    });
    assert.throws(() => removeTool(ctx, 'claude'), /interrupted after entry restoration/);
    interruption.mock.restore();
    assert.equal(fs.realpathSync(entry), fs.realpathSync(path.join(old, 'index.js')));
    assert.equal(removeTool(ctx, 'claude').action, 'Uninstalled');
    assert.equal(fs.realpathSync(entry), fs.realpathSync(path.join(old, 'index.js')));
    assert.equal(removeTool(ctx, 'claude').action, 'Not managed');
    assert.match((await install(false)).detail, /Removed global/);
    assert.ok(!fs.existsSync(old));
    assert.equal(fs.readFileSync(entry, 'utf8'), body);
    assert.equal(fs.realpathSync(entry), fs.realpathSync(path.join(layout.claudeVersionsDir(), '2.0.0')));
  },
);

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
  const { layout, migrate, pkg, ctx } = fixture(t, 'pi');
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
  const custom = path.join(release, 'notes.txt');
  write(custom, 'keep');
  const retained = migrate();
  assert.equal(retained.migrationPending, undefined);
  assert.match(retained.detail, /Retained Pi/);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'keep');
  fs.unlinkSync(custom);
  const legacy = '@mariozechner/pi-coding-agent';
  const prior = path.join(root, 'releases', '0.9.0');
  write(path.join(prior, 'package.json'), { dependencies: { [legacy]: '0.9.0' } });
  write(path.join(prior, 'node_modules', legacy, 'package.json'), {
    name: legacy,
    version: '0.9.0',
    bin: { pi: 'index.js' },
  });
  write(path.join(prior, 'node_modules', legacy, 'index.js'), 'fixture');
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
  assert.match(migrate().detail, /Removed Pi/);
  assert.ok(!fs.existsSync(root));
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
  assert.match(migrate({ dryRun: true }).detail, /Retained OpenCode/);
  assert.equal(fs.readFileSync(old, 'utf8'), 'foreign');
  write(old, 'verified');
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
  assert.equal(fs.realpathSync(sharedClaudePackage(layout, pkg)), dir);
  env.npm_config_prefix = path.join(alias, '.local');
  const physical = createContext({ home: real, env }).layout;
  assert.equal(fs.realpathSync(sharedClaudePackage(physical, pkg)), dir);
  fs.unlinkSync(entry);
  fs.symlinkSync(path.join(home, 'custom'), entry);
  assert.equal(sharedClaudePackage(layout, pkg), undefined);
});
