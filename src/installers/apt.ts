import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { AppLayout } from '../core/contracts.js';
import { cleanSecretEnv, findExecutable, shortOutput } from '../core/system.js';

export interface AptOwned {
  package: string;
  path: string;
}

function parseOwner(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('diversion by') || trimmed.startsWith('local diversion')) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) continue;
    const names = trimmed
      .slice(0, colon)
      .split(',')
      .map(name => name.trim().replace(/:[^\s:]+$/, ''));
    for (const name of names) {
      if (/^[A-Za-z0-9][A-Za-z0-9+.-]+$/.test(name)) return name;
    }
  }
  return null;
}

/** Identify a file owned by an Ubuntu/Debian package through dpkg. */
export function aptOwner(layout: AppLayout, file: string): AptOwned | null {
  if (layout.platform !== 'linux') return null;
  const dpkg = findExecutable('dpkg-query', layout.env.PATH, 'linux');
  if (!dpkg || !file) return null;
  const candidates: string[] = [];
  try {
    candidates.push(fs.realpathSync(file));
  } catch {
    /* missing */
  }
  candidates.push(file);
  for (const candidate of [...new Set(candidates)]) {
    const r = spawnSync(dpkg, ['-S', candidate], {
      env: cleanSecretEnv(layout.env),
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (r.error || r.status !== 0) continue;
    const name = parseOwner(r.stdout || '');
    if (name) return { package: name, path: candidate };
  }
  return null;
}

export function uninstallApt(layout: AppLayout, owner: AptOwned): void {
  const apt = findExecutable('apt-get', layout.env.PATH, 'linux');
  if (!apt) throw new Error('apt-get is unavailable');
  const args = ['remove', '-y', owner.package];
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  let cmd = apt;
  let cmdArgs = args;
  if (!root) {
    const sudo = findExecutable('sudo', layout.env.PATH, 'linux');
    if (!sudo)
      throw new Error(
        `Removing apt package ${owner.package} requires root. Run: sudo apt-get remove -y ${owner.package}`,
      );
    cmd = sudo;
    cmdArgs = ['-n', apt, ...args];
  }
  const r = spawnSync(cmd, cmdArgs, {
    env: { ...cleanSecretEnv(layout.env), DEBIAN_FRONTEND: 'noninteractive' },
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (r.error || r.status !== 0)
    throw new Error(
      shortOutput(`${r.stderr || ''} ${r.stdout || ''}`) ||
        r.error?.message ||
        `apt-get remove failed (exit ${r.status ?? r.signal})`,
    );
  let left: string | null = null;
  try {
    left = fs.realpathSync(owner.path);
  } catch {
    /* removed */
  }
  if (left === owner.path) throw new Error(`apt left installation files at ${owner.path}`);
}
