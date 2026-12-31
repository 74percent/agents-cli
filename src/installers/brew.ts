import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout } from '../core/contracts.js';
import { cleanSecretEnv, findExecutable, shortOutput } from '../core/system.js';

export interface BrewOwned {
  kind: 'cask' | 'formula';
  name: string;
  path: string;
  dir: string;
}

export function brewEnv(layout: AppLayout): NodeJS.ProcessEnv {
  return {
    ...cleanSecretEnv(layout.env),
    HOMEBREW_NO_AUTO_UPDATE: '1',
    HOMEBREW_NO_INSTALL_CLEANUP: '1',
    HOMEBREW_NO_ENV_HINTS: '1',
    HOMEBREW_NO_ANALYTICS: '1',
  };
}

export function brewExecutable(layout: AppLayout): string | null {
  if (layout.platform !== 'darwin') return null;
  return findExecutable('brew', layout.env.PATH, 'darwin');
}

export function brewPrefix(layout: AppLayout): string | null {
  const brew = brewExecutable(layout);
  if (!brew) return null;
  const r = spawnSync(brew, ['--prefix'], { env: brewEnv(layout), encoding: 'utf8', timeout: 15_000 });
  if (r.error || r.status !== 0) return null;
  const prefix = (r.stdout || '').trim();
  if (!prefix || /[\r\n]/.test(prefix) || !path.isAbsolute(prefix)) return null;
  return path.resolve(prefix);
}

/** Identify a tool executable owned by Homebrew by resolving it into the brew prefix. */
export function brewOwner(layout: AppLayout, file: string): BrewOwned | null {
  if (layout.platform !== 'darwin' || !file) return null;
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return null;
  }
  let prefix = brewPrefix(layout);
  if (!prefix) return null;
  try {
    prefix = fs.realpathSync(prefix);
  } catch {
    return null;
  }
  const rel = path.relative(prefix, real);
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep).includes('..')) return null;
  const parts = rel.split(path.sep);
  if (parts[0] === 'Caskroom' && parts[1]) {
    return { kind: 'cask', name: parts[1], path: real, dir: path.join(prefix, 'Caskroom', parts[1]) };
  }
  if (parts[0] === 'Cellar' && parts[1]) {
    return { kind: 'formula', name: parts[1], path: real, dir: path.join(prefix, 'Cellar', parts[1]) };
  }
  return null;
}

/** Return a Homebrew-linked executable candidate for a command, even when its bin dir is not on PATH. */
export function brewBinCandidate(layout: AppLayout, binName: string): string | null {
  if (layout.platform !== 'darwin') return null;
  const prefix = brewPrefix(layout);
  if (!prefix) return null;
  for (const name of [binName, `${binName}.exe`]) {
    const file = path.join(prefix, 'bin', name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return file;
  }
  return null;
}

export function uninstallBrew(layout: AppLayout, owner: BrewOwned): void {
  const brew = brewExecutable(layout);
  if (!brew) throw new Error('Homebrew is unavailable');
  const r = spawnSync(brew, ['uninstall', `--${owner.kind}`, owner.name], {
    env: brewEnv(layout),
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.error || r.status !== 0)
    throw new Error(shortOutput(`${r.stderr || ''} ${r.stdout || ''}`) || r.error?.message || 'brew uninstall failed');
  let left: string | null = null;
  try {
    left = fs.realpathSync(owner.path);
  } catch {
    /* removed */
  }
  if (left === owner.path) throw new Error(`Homebrew left installation files at ${owner.path}`);
}
