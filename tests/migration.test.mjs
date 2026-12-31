import assert from 'node:assert/strict';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { adapterByName } from '../dist/adapters/index.js';

import { createContext, migrateInstallations, runInstallers } from '../dist/services.js';
import { loadState } from '../dist/core/state.js';
import { onWindows, provideHostExecutable, skipUnlessPosix } from './support.mjs';

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o755 });
}
function fixture(t, tool = 'codex', platform = process.platform) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agx migration '));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prefix = path.join(home, 'old npm');
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  if (onWindows) {
    provideHostExecutable(process.execPath, path.join(bin, 'node.exe'));
  } else {
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    for (const name of ['npm', 'npx']) {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate)) {
          fs.symlinkSync(candidate, path.join(bin, name));
          break;
        }
      }
    }
  }
  const env = {
    ...process.env,
    PATH: [bin, ...(onWindows ? [process.env.PATH || ''] : ['/usr/bin', '/bin'])].join(path.delimiter),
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
  const ctx = createContext({ home, env, platformName: platform });
  const { layout } = ctx;
  const pkg = {
    codex: '@openai/codex',
    pi: '@earendil-works/pi-coding-agent',
    opencode: '@opencode/cli',
    claude: '@anthropic-ai/claude-code',
  }[tool];
  if (pkg) {
    write(path.join(layout.appDir(tool), 'node_modules', pkg, 'package.json'), { name: pkg, version: '2.0.0' });
    const win = platform === 'win32';
    write(
      path.join(layout.appDir(tool), 'node_modules', '.bin', tool + (win ? '.cmd' : '')),
      win ? '@echo off\r\necho 2.0.0\r\n' : '#!/bin/sh\necho 2.0.0\n',
    );
    ctx.platform.shims.writeToolLauncher({ name: tool });
  }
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
  return { ctx, layout, home, prefix, env, migrate, pkg, bin };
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
      onWindows ? 'npm.cmd' : 'npm',
      [...args, '--offline', '--ignore-scripts', '--no-fund', '--no-audit'],
      { env, cwd: src, encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
  };
  npm('pack');
  npm('install', '--global', '--prefix', prefix, './' + pkg.replace(/^@/, '').replace('/', '-') + '-1.0.0.tgz');
  return path.join(prefix, onWindows ? '' : 'lib', 'node_modules', pkg);
}

test('existing npm copies are upgraded with npm when outdated and skipped when current', skipUnlessPosix, t => {
  const f = fixture(t, 'codex', 'linux');
  const { home, layout, env, migrate, pkg, prefix, bin } = f;
  const old = installGlobal(env, prefix, pkg, ['codex']);
  const log = path.join(home, 'npm.log');
  const failFlag = path.join(home, 'npm-fail');
  fs.unlinkSync(path.join(bin, 'npm'));
  write(
    path.join(bin, 'npm'),
    `#!/bin/sh
if [ "$1" = "prefix" ]; then printf '%s\\n' "$npm_config_prefix"; exit 0; fi
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ -f ${JSON.stringify(failFlag)} ]; then echo "npm upgrade failed" >&2; exit 1; fi
prefix=""; prev=""; last=""
for a in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$a"; fi
  prev="$a"; last="$a"
done
version="\${last##*@}"
node -e "const fs=require('fs');const p=process.argv[1]+'/lib/node_modules/@openai/codex/package.json';const d=JSON.parse(fs.readFileSync(p));d.version=process.argv[2];fs.writeFileSync(p,JSON.stringify(d));" "$prefix" "$version"
exit 0
`,
  );
  const dry = migrate({ dryRun: true });
  assert.match(dry.detail, /Would upgrade global @openai\/codex at/);
  assert.equal(fs.existsSync(log), false);
  write(failFlag, 'yes');
  const failed = migrate();
  assert.equal(failed.migrationPending, true);
  assert.match(failed.detail, /Migration failed for global @openai\/codex/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(old, 'package.json'), 'utf8')).version, '1.0.0');
  fs.unlinkSync(failFlag);
  const result = migrate();
  assert.match(result.detail, /Upgraded global @openai\/codex/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(old, 'package.json'), 'utf8')).version, '2.0.0');
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').length;
  const skipped = migrate();
  assert.equal(skipped.migrationPending, undefined);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, calls);
  assert.ok(fs.existsSync(old));

  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'agx external npm '));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  const extDir = path.join(external, 'lib', 'node_modules', ...pkg.split('/'));
  write(path.join(extDir, 'package.json'), { name: pkg, version: '1.0.0', bin: { codex: 'index.js' } });
  write(path.join(extDir, 'index.js'), 'old');
  fs.mkdirSync(path.join(external, 'bin'), { recursive: true });
  fs.symlinkSync(path.join(extDir, 'index.js'), path.join(external, 'bin', 'codex'));
  layout.env.PATH = [path.join(external, 'bin'), layout.env.PATH].join(path.delimiter);
  const externalUpgrade = migrate();
  assert.match(externalUpgrade.detail, /Upgraded global @openai\/codex at/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8')).version, '2.0.0');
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
  const win = onWindows;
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
  const win = onWindows;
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
  if (fs.existsSync(old + '.previous')) fs.unlinkSync(old + '.previous');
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
  assert.equal(fs.existsSync(path.join(home, '.opencode')), false);
});

function brewFixture(t, tool = 'codex', kind = 'cask', packageName = 'codex') {
  const f = fixture(t, tool, 'darwin');
  const brewPrefix = path.join(f.home, 'brew');
  const log = path.join(f.home, 'brew.log');
  const failFlag = path.join(f.home, 'brew-fail');
  const root = path.join(brewPrefix, kind === 'cask' ? 'Caskroom' : 'Cellar', packageName);
  const real = path.join(root, '1.0.0', tool);
  write(real, '#!/bin/sh\necho 1.0.0\n');
  const brewBinDir = path.join(brewPrefix, 'bin');
  fs.mkdirSync(brewBinDir, { recursive: true });
  fs.symlinkSync(real, path.join(brewBinDir, tool));
  const brew = path.join(f.bin, 'brew');
  write(
    brew,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$1" in
  --prefix) printf '%s\\n' ${JSON.stringify(brewPrefix)}; exit 0 ;;
  uninstall)
    if [ -f ${JSON.stringify(failFlag)} ]; then echo "uninstall failed" >&2; exit 1; fi
    rm -rf ${JSON.stringify(root)} ${JSON.stringify(path.join(brewBinDir, tool))}
    exit 0 ;;
  *) exit 1 ;;
esac
`,
  );
  f.layout.env.PATH = [f.layout.binDir, brewBinDir, f.bin, ...(onWindows ? [] : ['/usr/bin', '/bin'])].join(
    path.delimiter,
  );
  return { ...f, brew, brewPrefix, log, failFlag, real, brewBin: path.join(brewBinDir, tool) };
}

test('Homebrew casks and formulae are uninstalled only through brew after verification', skipUnlessPosix, t => {
  for (const [kind, packageName] of [
    ['cask', 'codex'],
    ['formula', 'opencode'],
  ]) {
    const tool = kind === 'cask' ? 'codex' : 'opencode';
    const { migrate, log, real, brewBin, failFlag, home } = brewFixture(t, tool, kind, packageName);
    const dry = migrate({ dryRun: true });
    assert.match(dry.detail, /Would uninstall Homebrew/);
    assert.equal(fs.readFileSync(log, 'utf8').includes('uninstall'), false);
    assert.ok(fs.existsSync(real) && fs.existsSync(brewBin));
    write(failFlag, 'yes');
    const failed = migrate();
    assert.equal(failed.migrationPending, true);
    assert.match(failed.detail, /Migration failed for Homebrew/);
    assert.ok(fs.existsSync(real));
    fs.unlinkSync(failFlag);
    const result = migrate();
    assert.match(result.detail, /Removed Homebrew/);
    assert.equal(result.migrationPending, undefined);
    assert.equal(fs.existsSync(real), false);
    assert.equal(fs.lstatSync(brewBin, { throwIfNoEntry: false }), undefined);
    assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`uninstall --${kind} ${packageName}`));
    assert.ok(fs.existsSync(home));
  }
});

test('agy migrates off a Homebrew cask to the vendor installer before cleanup', skipUnlessPosix, async t => {
  const f = brewFixture(t, 'agy', 'cask', 'antigravity-cli');
  const { ctx, layout, home, log, real, brewBin } = f;
  const installer = path.join(home, 'install-agy.sh');
  write(
    installer,
    `#!/bin/sh
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho 1.0.0\\n' > "$HOME/.local/bin/agy"
chmod +x "$HOME/.local/bin/agy"
`,
  );
  const state = loadState(layout);
  state.tools.agy = { management: 'managed', boundTarget: brewBin };
  const results = await runInstallers(ctx, state, [adapterByName('agy')], {
    operation: 'init',
    scriptPath: installer,
  });
  assert.equal(results[0].ok, true, results[0].detail);
  assert.match(results[0].detail, /Native installation/);
  migrateInstallations(ctx, results, { operation: 'init' });
  assert.match(results[0].detail, /Removed Homebrew cask antigravity-cli/);
  assert.equal(fs.existsSync(real), false);
  assert.equal(fs.lstatSync(brewBin, { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(path.join(home, '.local', 'bin', 'agy')));
  assert.match(fs.readFileSync(log, 'utf8'), /uninstall --cask antigravity-cli/);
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

test(
  'Claude native installer layout is removed after verification and unknown layouts stay intact',
  skipUnlessPosix,
  t => {
    const { layout, migrate } = fixture(t, 'claude', 'darwin');
    const versions = layout.claudeVersionsDir();
    write(path.join(versions, '2.1.0'), '#!/bin/sh\necho 2.1.0\n');
    write(path.join(versions, '2.0.0'), '#!/bin/sh\necho 2.0.0\n');
    const entry = layout.claudeVendorEntry();
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.symlinkSync(path.join(versions, '2.1.0'), entry);
    assert.match(migrate({ dryRun: true }).detail, /Would remove Claude native installation/);
    const result = migrate();
    assert.match(result.detail, /Removed Claude native installation/);
    assert.equal(fs.lstatSync(entry, { throwIfNoEntry: false }), undefined);
    assert.equal(fs.existsSync(path.join(versions, '2.1.0')), false);
    assert.equal(fs.existsSync(path.join(versions, '2.0.0')), false);

    fs.mkdirSync(versions, { recursive: true });
    const unknown = path.join(versions, 'not-a-version');
    write(unknown, 'keep');
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.symlinkSync(unknown, entry);
    const retained = migrate();
    assert.match(retained.detail, /Retained Claude native installer/);
    assert.equal(fs.readFileSync(unknown, 'utf8'), 'keep');
  },
);

test('apt packages are identified with dpkg and removed with apt after verification', skipUnlessPosix, t => {
  const f = fixture(t, 'codex', 'linux');
  const { home, layout, migrate, bin } = f;
  const pkgBinDir = path.join(home, 'usr', 'bin');
  const pkgBin = path.join(pkgBinDir, 'codex');
  write(pkgBin, '#!/bin/sh\necho 1.0.0\n');
  const log = path.join(home, 'apt.log');
  const failFlag = path.join(home, 'apt-fail');
  write(
    path.join(bin, 'dpkg-query'),
    `#!/bin/sh
if [ "$1" = "-S" ] && [ "$2" = ${JSON.stringify(fs.realpathSync(pkgBin))} ]; then
  printf 'codex-fixture: %s\n' "$2"
  exit 0
fi
exit 1
`,
  );
  write(
    path.join(bin, 'sudo'),
    `#!/bin/sh
[ "$1" = "-n" ] || exit 1
shift
exec "$@"
`,
  );
  write(
    path.join(bin, 'apt-get'),
    `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(log)}
if [ -f ${JSON.stringify(failFlag)} ]; then echo "apt failed" >&2; exit 1; fi
rm -f ${JSON.stringify(pkgBin)}
exit 0
`,
  );
  layout.env.PATH = [pkgBinDir, bin, '/usr/bin', '/bin'].join(path.delimiter);
  const okRuntime = { tool: 'codex', version: '2.0.0', runtime: 'OK', path: 'OK' };
  assert.match(migrate({ dryRun: true }, { runtime: okRuntime }).detail, /Would uninstall apt package codex-fixture/);
  assert.equal(fs.existsSync(log), false);
  write(failFlag, 'yes');
  const failed = migrate({}, { runtime: okRuntime });
  assert.equal(failed.migrationPending, true);
  assert.match(failed.detail, /Migration failed for apt package codex-fixture/);
  assert.ok(fs.existsSync(pkgBin));
  fs.unlinkSync(failFlag);
  const result = migrate({}, { runtime: okRuntime });
  assert.match(result.detail, /Removed apt package codex-fixture/);
  assert.equal(fs.existsSync(pkgBin), false);
  assert.match(fs.readFileSync(log, 'utf8'), /remove -y codex-fixture/);
});

test('winget packages are identified from the winget package root and removed with winget', skipUnlessPosix, t => {
  const f = fixture(t, 'codex', 'win32');
  const { home, layout, migrate, bin } = f;
  const local = path.join(home, 'local');
  layout.env.LOCALAPPDATA = local;
  const pkgDir = path.join(local, 'Microsoft', 'WinGet', 'Packages', 'OpenAI.Codex_fixture');
  const pkgBin = path.join(pkgDir, 'codex.exe');
  write(pkgBin, '#!/bin/sh\necho 1.0.0\n');
  const links = path.join(local, 'Microsoft', 'WinGet', 'Links');
  fs.mkdirSync(links, { recursive: true });
  const link = path.join(links, 'codex.exe');
  fs.symlinkSync(pkgBin, link);
  const log = path.join(home, 'winget.log');
  const failFlag = path.join(home, 'winget-fail');
  write(
    path.join(bin, 'winget.exe'),
    `#!/bin/sh
printf '%s\n' "$*" >> ${JSON.stringify(log)}
if [ -f ${JSON.stringify(failFlag)} ]; then echo "winget failed" >&2; exit 1; fi
/bin/rm -rf ${JSON.stringify(pkgDir)} ${JSON.stringify(link)}
exit 0
`,
  );
  const denied = path.join(home, 'denied');
  fs.mkdirSync(denied, { recursive: true });
  const originalLstat = fs.lstatSync;
  const deniedCandidate = path.join(denied, 'winget.exe');
  const lstatFault = t.mock.method(fs, 'lstatSync', (file, options) => {
    if (String(file) === deniedCandidate) {
      const err = new Error('permission denied');
      err.code = 'EACCES';
      throw err;
    }
    return originalLstat.call(fs, file, options);
  });
  layout.env.PATH = [denied, links, bin, '/usr/bin', '/bin'].join(';');
  const okRuntime = { tool: 'codex', version: '2.0.0', runtime: 'OK', path: 'OK' };
  // Windows app execution aliases can fail statSync with EACCES; lstat still finds them.
  const wingetPath = path.join(bin, 'winget.exe');
  const statSync = fs.statSync;
  const statMock = t.mock.method(fs, 'statSync', (file, ...rest) => {
    if (file === wingetPath) {
      const err = new Error('EACCES: permission denied');
      err.code = 'EACCES';
      throw err;
    }
    return statSync(file, ...rest);
  });
  assert.match(migrate({ dryRun: true }, { runtime: okRuntime }).detail, /Would uninstall winget package OpenAI.Codex/);
  statMock.mock.restore();
  assert.equal(fs.existsSync(log), false);
  write(failFlag, 'yes');
  const failed = migrate({}, { runtime: okRuntime });
  assert.equal(failed.migrationPending, true);
  assert.match(failed.detail, /Migration failed for winget package OpenAI.Codex/);
  assert.ok(fs.existsSync(pkgBin));
  fs.unlinkSync(failFlag);
  const result = migrate({}, { runtime: okRuntime });
  assert.match(result.detail, /Removed winget package OpenAI.Codex/);
  assert.equal(fs.existsSync(pkgBin), false);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.match(fs.readFileSync(log, 'utf8'), /uninstall --id OpenAI\.Codex --exact/);
});
