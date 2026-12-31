import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout } from '../core/contracts.js';
import { cleanSecretEnv, isExecutableFile, pathEntries, shortOutput } from '../core/system.js';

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

function findWinget(layout: AppLayout): string | null {
  for (const dir of pathEntries(layout.env.PATH, 'win32')) {
    for (const name of ['winget.exe', 'winget.cmd', 'winget']) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, 'win32')) return candidate;
      // Windows app execution aliases are reparse points whose statSync can fail with EACCES.
      let entry: fs.Stats | undefined;
      try {
        entry = fs.lstatSync(candidate, { throwIfNoEntry: false });
      } catch {
        continue;
      }
      if (entry?.isSymbolicLink() || entry?.isFile()) return candidate;
    }
  }
  return null;
}

export function uninstallWinget(layout: AppLayout, owner: WingetOwned): void {
  const winget = findWinget(layout);
  if (!winget) throw new Error('winget is unavailable');
  const args = ['uninstall', '--id', owner.id, '--exact', '--disable-interactivity', '--accept-source-agreements'];
  const run = (extra: string[] = []) =>
    spawnSync(winget, [...args, ...extra], { env: cleanSecretEnv(layout.env), encoding: 'utf8', timeout: 300_000 });
  let r = run();
  const output = `${r.stderr || ''} ${r.stdout || ''}`;
  // Portable packages that self-updated are reported as modified; --force removes the verified copy.
  if (r.status !== 0 && /modified|--force/i.test(output)) r = run(['--force']);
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
