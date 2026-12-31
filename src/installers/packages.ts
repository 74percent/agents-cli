import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout } from '../core/contracts.js';
import { isExecutableFile } from '../core/system.js';
import { brewBinCandidate, brewOwner, uninstallBrew } from './brew.js';
import { aptOwner, uninstallApt } from './apt.js';
import { wingetLinks, wingetOwner, uninstallWinget } from './winget.js';

export interface OwnedPackage {
  manager: 'brew' | 'apt' | 'winget';
  kind: 'cask' | 'formula' | 'package';
  name: string;
  path: string;
  dir: string;
}

/** Identify a conflicting executable owned by a supported system package manager. */
export function packageManagerOwner(layout: AppLayout, file: string): OwnedPackage | null {
  const brew = brewOwner(layout, file);
  if (brew) return { manager: 'brew', kind: brew.kind, name: brew.name, path: brew.path, dir: brew.dir };
  const apt = aptOwner(layout, file);
  if (apt) return { manager: 'apt', kind: 'package', name: apt.package, path: apt.path, dir: path.dirname(apt.path) };
  const winget = wingetOwner(layout, file);
  if (winget) return { manager: 'winget', kind: 'package', name: winget.id, path: winget.path, dir: winget.dir };
  return null;
}

export function packageManagerLabel(owner: OwnedPackage): string {
  if (owner.manager === 'brew') return `Homebrew ${owner.kind} ${owner.name}`;
  if (owner.manager === 'apt') return `apt package ${owner.name}`;
  return `winget package ${owner.name}`;
}

export function uninstallOwnedPackage(layout: AppLayout, owner: OwnedPackage): void {
  if (owner.manager === 'brew') {
    uninstallBrew(layout, {
      kind: owner.kind === 'formula' ? 'formula' : 'cask',
      name: owner.name,
      path: owner.path,
      dir: owner.dir,
    });
    return;
  }
  if (owner.manager === 'apt') {
    uninstallApt(layout, { package: owner.name, path: owner.path });
    return;
  }
  uninstallWinget(layout, { id: owner.name, path: owner.path, dir: owner.dir });
}

export function packageManagerCandidate(layout: AppLayout, binName: string): string | null {
  const brew = brewBinCandidate(layout, binName);
  if (brew) return brew;
  if (layout.platform === 'linux') {
    for (const dir of ['/usr/bin', '/bin']) {
      const file = path.join(dir, binName);
      if (isExecutableFile(file, layout.platform)) return file;
    }
  }
  if (layout.platform === 'win32') {
    for (const name of [binName + '.exe', binName + '.cmd', binName]) {
      const file = path.join(wingetLinks(layout), name);
      if (fs.lstatSync(file, { throwIfNoEntry: false })) return file;
    }
  }
  return null;
}
