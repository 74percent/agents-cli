import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, ToolAdapter } from '../core/contracts.js';
import { findDbFiles, pathEntry, runVersionCheck } from '../core/system.js';
import { isExecutableFile, isManagedBound } from './index.js';

export function findVendorAgy(layout: AppLayout): string | null {
  const managed = path.resolve(layout.managedBin('agy'));
  const isWin = layout.platform === 'win32';
  for (const candidate of layout.vendorAgyCandidates()) {
    if (!isExecutableFile(candidate, layout.platform)) continue;
    if (path.resolve(candidate) === managed) continue;
    return candidate;
  }
  const exts = isWin ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (layout.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    if (path.resolve(dir) === path.resolve(layout.binDir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `agy${ext}`);
      if (isExecutableFile(candidate, layout.platform)) return candidate;
    }
  }
  return null;
}

export const agyAdapter: ToolAdapter = {
  name: 'agy',
  title: 'agy',
  kind: 'native',
  pkg: null,
  binName: 'agy',
  installerUrl: 'https://antigravity.google/cli/install.sh',
  installerUrlWin32: 'https://antigravity.google/cli/install.ps1',
  versionArgs: ['--version'],

  resolveBin: findVendorAgy,
  findVendorEntry: findVendorAgy,
  installDir: () => null,

  inspect(layout, opts = {}) {
    const vendor = findVendorAgy(layout);
    if (!vendor) {
      return {
        tool: 'agy',
        installed: false,
        healthy: false,
        bound: isManagedBound(agyAdapter, layout),
        version: null,
        program: null,
        source: 'Native installation (vendor updates)',
        managedEntry: layout.managedBin('agy'),
      };
    }
    const check = opts.inspectOnly
      ? { ok: true, version: null }
      : runVersionCheck(vendor, agyAdapter.versionArgs, { timeout: opts.timeout ?? 7000 });
    return {
      tool: 'agy',
      installed: true,
      healthy: check.ok,
      bound: isManagedBound(agyAdapter, layout),
      version: check.version || opts.fallbackVersion || null,
      program: vendor,
      source: 'Native installation (vendor updates)',
      managedEntry: layout.managedBin('agy'),
    };
  },

  describePaths(layout, cwd) {
    const dir = layout.agyHome();
    const shared = path.join(layout.geminiHome(), 'config');
    const cwdPath = path.resolve(cwd || process.cwd());
    const list = [
      pathEntry('User settings', 'Settings', path.join(dir, 'settings.json'), { source: 'default' }),
      pathEntry('Data and sessions', 'Data directory', dir, { source: 'default' }),
      pathEntry('Data and sessions', 'Sessions', path.join(dir, 'conversations'), { source: 'default' }),
      pathEntry('Data and sessions', 'Input history', path.join(dir, 'history.jsonl'), { source: 'default' }),
      pathEntry('Data and sessions', 'Brain directory', path.join(dir, 'brain'), { source: 'default' }),
      pathEntry('Logs and cache', 'Logs', path.join(dir, 'log'), { source: 'default' }),
      pathEntry('Logs and cache', 'Cache', path.join(dir, 'cache'), { source: 'default' }),
      pathEntry('Logs and cache', 'Updates', path.join(dir, 'updater'), { source: 'default' }),
      pathEntry('Shared settings', 'Gemini shared settings', shared, { source: 'default' }),
      pathEntry('Authentication', 'Credential store', null, {
        source: 'system keyring',
        unknown: true,
        note: 'Vendor authentication. Run agy login --status to check your session.',
      }),
      pathEntry('Project settings', 'Project directory', path.join(cwdPath, '.gemini'), { source: 'project directory' }),
    ];
    const found = new Set<string>();
    for (const d of [path.join(dir, 'conversations'), dir]) {
      for (const db of findDbFiles(d, { maxDepth: d === dir ? 0 : 1 })) found.add(db);
    }
    for (const db of [...found].sort()) {
      list.push(pathEntry('Data and sessions', 'Session database', db, { source: 'default', note: 'path only, contents not read' }));
    }
    return list;
  },

  loginNote: 'Uses vendor authentication. Sign in with agy login.',
  notes: () => [],
  fallbackProgram(layout) {
    for (const c of layout.vendorAgyCandidates()) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  },
  isManagementCommand: () => false,
  applyAntiAutoUpdateEnv: () => {},
  prepareProviderLaunch: null,
  createVerifyPlan: null,
  parseVerifyOutput: null,
};
