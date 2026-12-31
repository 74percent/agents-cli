import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout } from '../core/contracts.js';
import { cleanSecretEnv, findExecutable, shortOutput } from '../core/system.js';

export interface WingetOwned {
  id: string;
  path: string;
  dir: string;
}

export function wingetRoot(layout: AppLayout): string {
  const local = layout.env.LOCALAPPDATA || path.join(layout.home, 'AppData', 'Local');
  return path.join(local, 'Microsoft', 'WinGet');
}

function packageId(segment: string): string | null {
  const id = segment.split('_')[0];
  return /^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(id) ? id : null;
}

/** Identify a user-scoped package installed under winget's default package directory. */
export function wingetOwner(layout: AppLayout, file: string): WingetOwned | null {
  if (layout.platform !== 'win32' || !file) return null;
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    real = path.resolve(file);
  }
  let root = path.join(wingetRoot(layout), 'Packages');
  if (!fs.existsSync(root)) return null;
  try {
    root = fs.realpathSync(root);
  } catch {
    return null;
  }
  const rel = path.relative(root, real);
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep).includes('..')) return null;
  const segment = rel.split(path.sep)[0];
  const id = packageId(segment);
  if (!id) return null;
  return { id, path: real, dir: path.join(root, segment) };
}

export function wingetLinks(layout: AppLayout): string {
  return path.join(wingetRoot(layout), 'Links');
}

export function uninstallWinget(layout: AppLayout, owner: WingetOwned): void {
  const winget =
    findExecutable('winget.exe', layout.env.PATH, 'win32') || findExecutable('winget', layout.env.PATH, 'win32');
  if (!winget) throw new Error('winget is unavailable');
  const r = spawnSync(
    winget,
    [
      'uninstall',
      '--id',
      owner.id,
      '--exact',
      '--disable-interactivity',
      '--accept-source-agreements',
      '--accept-package-agreements',
    ],
    { env: cleanSecretEnv(layout.env), encoding: 'utf8', timeout: 300_000 },
  );
  if (r.error || r.status !== 0)
    throw new Error(
      shortOutput(`${r.stderr || ''} ${r.stdout || ''}`) ||
        r.error?.message ||
        `winget uninstall failed (exit ${r.status ?? r.signal})`,
    );
  let left: string | null = null;
  try {
    left = fs.realpathSync(owner.path);
  } catch {
    /* removed */
  }
  if (left === owner.path) throw new Error(`winget left installation files at ${owner.path}`);
}
