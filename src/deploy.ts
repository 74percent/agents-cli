import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppContext, AppLayout, AppState } from './core/contracts.js';
import {
  atomicTempTarget,
  checkLayoutDirectory,
  cleanSecretEnv,
  createStage,
  satisfiesNodeRange,
  sweepStages,
} from './core/system.js';
import { checkLaunchers, ensureLaunchers } from './services.js';

const dist = import.meta.dirname;
const deployed = fs.existsSync(path.join(dist, 'package.json'));
const root = deployed ? dist : path.dirname(dist);
const manifest = path.join(root, 'package.json');
export const manager = JSON.parse(fs.readFileSync(manifest, 'utf8')) as {
  name: string;
  version: string;
  engines: { node: string };
};
const runtime = ['cli.js', 'launcher.js', 'NOTICE'];

export function checkManager(ctx: AppContext) {
  if (!satisfiesNodeRange(manager.engines.node, process.versions.node))
    throw new Error(`Requires Node.js ${manager.engines.node}`);
  if (!ctx.platform.capabilities.manage) throw new Error(`Unsupported platform ${ctx.layout.platform}`);
  if (!deployed) checkExistingLibrary(ctx.layout, true);
}

// Only replace a recognized manager installation, including on the first deployment.
function checkExistingLibrary(layout: AppLayout, allowTemps = false) {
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
    ...runtime,
    // v1.0.0 source deployments copied the unbundled tsc output and production dependencies.
    'adapters',
    'core',
    'installers',
    'platform',
    'cli.js.map',
    'launcher.js.map',
    ...['providers', 'services', 'progress'].flatMap(name => [name + '.js', name + '.js.map']),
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
    !['agx', manager.name].includes(JSON.parse(fs.readFileSync(manifest, 'utf8')).name)
  ) {
    throw new Error(`Cannot confirm ownership of ${layout.libDir}. Inspect the directory before deploying again.`);
  }
  return temps;
}

/** Called under the update lock, before installing tools or registering scheduled updates. */
export function deployManager(ctx: AppContext, state: AppState) {
  if (deployed) return;
  const { layout } = ctx;
  const temps = checkExistingLibrary(layout, true);
  checkLaunchers(ctx, state);
  for (const file of temps) fs.unlinkSync(path.join(layout.libDir, file.name));
  checkLayoutDirectory(layout, layout.stagingDir);
  sweepStages(layout.stagingDir, /^deploy-[a-zA-Z0-9]{6}$/);
  const files = [
    ...runtime.map(name => [path.join(dist, name), name]),
    [manifest, 'package.json'],
    ...fs
      .readdirSync(path.join(root, 'assets'))
      .map(name => [path.join(root, 'assets', name), path.join('assets', name)]),
  ];
  const current = files.every(([src, name]) => {
    const dest = path.join(layout.libDir, name);
    return (
      fs.lstatSync(dest, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(src).equals(fs.readFileSync(dest))
    );
  });
  if (current) return ensureLaunchers(ctx, state);
  const stage = createStage(layout, 'deploy');
  const next = path.join(stage, 'next');
  const previous = path.join(stage, 'previous');
  let complete = false;
  try {
    fs.mkdirSync(path.join(next, 'assets'), { recursive: true });
    for (const [src, name] of files) fs.copyFileSync(src, path.join(next, name));
    const check = spawnSync(process.execPath, [path.join(next, 'cli.js'), '--version'], {
      encoding: 'utf8',
      env: cleanSecretEnv(layout.env),
      timeout: 15000,
    });
    if (check.status !== 0 || check.stdout.trim() !== `agx ${manager.version}`) {
      throw new Error(check.error?.message || check.stderr || 'Staged manager failed to start');
    }

    checkExistingLibrary(layout);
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
