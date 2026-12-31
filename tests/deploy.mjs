import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import spawn from 'cross-spawn';
import { createLayout } from '../dist/core/paths.js';
import { createInitialState } from '../dist/core/state.js';
import { createStage } from '../dist/core/system.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agx deploy '));
const env = { ...process.env, HOME: home, USERPROFILE: home };
const layout = createLayout({ home, env });
const win = process.platform === 'win32';
const run = (...args) => spawn.sync(process.execPath, args, { env, encoding: 'utf8' });
const deploy = () => run('scripts/deploy.mjs');
try {
  const stale = createStage(layout, 'deploy');
  const backup = createStage(layout, 'deploy');
  const unmarked = path.join(layout.stagingDir, 'deploy-archive');
  const temp = path.join(layout.libDir, (win ? 'run-update.cmd' : 'run-update.sh') + '.tmp-123-456');
  const other = temp + '.keep';
  fs.mkdirSync(unmarked);
  fs.mkdirSync(layout.libDir);
  fs.writeFileSync(path.join(backup, 'previous'), 'keep');
  fs.writeFileSync(temp, '');
  fs.writeFileSync(other, 'unknown');
  assert.match(deploy().stderr, /Cannot confirm ownership/);
  assert.ok(fs.existsSync(temp));
  fs.unlinkSync(other);
  if (!win) {
    fs.unlinkSync(temp);
    fs.symlinkSync('missing', temp);
    assert.match(deploy().stderr, /Cannot confirm ownership/);
    assert.ok(fs.lstatSync(temp).isSymbolicLink());
    fs.unlinkSync(temp);
  }
  for (let i = 0; i < 2; i++) {
    fs.writeFileSync(temp, '');
    const result = deploy();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(temp), false);
  }
  assert.equal(fs.existsSync(stale), false);
  assert.ok(fs.existsSync(unmarked));
  assert.equal(fs.readFileSync(path.join(backup, 'previous'), 'utf8'), 'keep');
  const list = spawn.sync(layout.managedBin('agx'), ['list', '--json'], { env, encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.ok(JSON.parse(list.stdout).length);
  const executable = path.join(layout.libDir, 'cli.js');
  const metadata = path.join(layout.libDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const stamp = () => fs.statSync(executable).mtimeMs;
  fs.utimesSync(executable, 1, 1);
  const original = stamp();
  assert.equal(deploy().status, 0);
  assert.equal(stamp(), original, 'An unchanged manager should be reused');
  fs.writeFileSync(metadata, JSON.stringify({ name: pkg.name, version: '0.0.1', type: 'module' }));
  fs.mkdirSync(path.join(layout.libDir, 'core'));
  assert.match(deploy().stderr, /Cannot confirm ownership/);
  fs.rmdirSync(path.join(layout.libDir, 'core'));
  const upgrade = deploy();
  assert.equal(upgrade.status, 0, upgrade.stderr);
  assert.equal(JSON.parse(fs.readFileSync(metadata, 'utf8')).name, pkg.name);
  assert.equal(fs.existsSync(path.join(layout.libDir, 'core')), false);
  assert.equal(fs.existsSync(path.join(layout.libDir, 'node_modules')), false);
  console.log('Isolated deployment passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
