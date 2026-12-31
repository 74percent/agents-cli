import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import spawn from 'cross-spawn';
import { withLock } from '../dist/core/lock.js';
import { loadState } from '../dist/core/state.js';
import {
  atomicTempTarget,
  checkLayoutDirectory,
  createStage,
  satisfiesNodeRange,
  sweepStages,
} from '../dist/core/system.js';
import { checkLaunchers, createContext, ensureLaunchers } from '../dist/services.js';

const source = fileURLToPath(new URL('../', import.meta.url));
const ctx = createContext();
const { layout } = ctx;
const { engines } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
if (!satisfiesNodeRange(engines.node, process.versions.node)) throw new Error(`Requires Node.js ${engines.node}`);
if (!ctx.platform.capabilities.manage) throw new Error(`Unsupported platform ${layout.platform}`);
if (process.platform !== 'win32') process.umask(0o077);

// Only replace a recognized manager installation, including on the first deployment.
function checkExistingLibrary(allowTemps = false) {
  checkLayoutDirectory(layout, layout.libDir);
  if (!fs.existsSync(layout.libDir)) return [];
  const update = layout.platform === 'win32' ? 'run-update.cmd' : 'run-update.sh';
  const files = fs.readdirSync(layout.libDir, { withFileTypes: true });
  const temps = allowTemps ? files.filter(e => e.isFile() && atomicTempTarget(e.name) === update) : [];
  const entries = files.filter(e => !temps.includes(e));
  const generatedOnly = entries.every(e => {
    const entry = path.join(layout.libDir, e.name);
    if (e.name === 'assets' && e.isDirectory()) return !fs.readdirSync(entry).length;
    return (
      ['run-update.cmd', 'run-update.sh'].includes(e.name) &&
      e.isFile() &&
      fs.readFileSync(entry, 'utf8').includes('managed by agx')
    );
  });
  if (generatedOnly) return temps;
  const manifest = path.join(layout.libDir, 'package.json');
  const known = new Set([
    ...fs.readdirSync(path.join(source, 'dist')),
    'run-update.cmd',
    'run-update.sh',
    'package.json',
    'package-lock.json',
    'assets',
    'node_modules',
  ]);
  if (
    entries.some(e => e.isSymbolicLink() || !known.has(e.name)) ||
    !fs.existsSync(manifest) ||
    JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== 'agx'
  ) {
    throw new Error(`Cannot confirm ownership of ${layout.libDir}. Inspect the directory before deploying again.`);
  }
  return temps;
}

async function deploy() {
  const state = loadState(layout);
  const temps = checkExistingLibrary(true);
  checkLaunchers(ctx, state);
  for (const file of temps) fs.unlinkSync(path.join(layout.libDir, file.name));
  checkLayoutDirectory(layout, layout.stagingDir);
  sweepStages(layout.stagingDir, /^deploy-[a-zA-Z0-9]{6}$/);
  const stage = createStage(layout, 'deploy');
  const next = path.join(stage, 'next');
  const previous = path.join(stage, 'previous');
  let complete = false;
  try {
    fs.mkdirSync(next);
    for (const file of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(source, file), path.join(next, file));
    }
    const result = spawn.sync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      [
        'ci',
        '--prefix',
        next,
        '--cache',
        path.join(stage, 'cache'),
        '--omit=dev',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
      ],
      { cwd: next, stdio: 'inherit' },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`npm ci failed with exit code ${result.status}`);
    fs.cpSync(path.join(source, 'dist'), next, { recursive: true });
    fs.cpSync(path.join(source, 'assets'), path.join(next, 'assets'), { recursive: true });
    const check = spawn.sync(process.execPath, [path.join(next, 'cli.js'), '--version'], { encoding: 'utf8' });
    if (check.status !== 0) throw new Error(check.stderr || 'Staged manager failed to start');

    checkExistingLibrary();
    checkLaunchers(ctx, state);
    fs.renameSync(layout.libDir, previous);
    try {
      fs.renameSync(next, layout.libDir);
      ensureLaunchers(ctx, state);
      complete = true;
    } catch (err) {
      if (!fs.existsSync(next)) fs.renameSync(layout.libDir, next);
      fs.renameSync(previous, layout.libDir);
      throw err;
    }
  } finally {
    if (complete || !fs.existsSync(previous)) {
      fs.rmSync(stage, { recursive: true, force: true });
    } else {
      console.error(`Previous library retained at ${previous}`);
    }
  }
}

// Check before the lock helper creates any manager directories.
checkExistingLibrary(true);
await withLock(layout, { waitMs: 0 }, deploy);
console.log(`Deployed to ${layout.managedRoot}`);
console.log(`Entry: ${layout.managedBin('agx')}`);
