import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, ToolAdapter, ToolStateRecord } from '../core/contracts.js';
import {
  findDbFiles,
  isExecutableFile,
  isOwnedNativeSymlink,
  isOwnedWindowsLauncher,
  pathEntries,
  pathEntry,
  pathKey,
  runVersionCheck,
} from '../core/system.js';

function realPath(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

// Older installations only recorded the target in the launcher itself.
function agyTarget(layout: AppLayout, record?: ToolStateRecord): string | undefined {
  if (record?.boundTarget) return record.boundTarget;
  const entry = layout.managedBin('agy');
  if (layout.platform !== 'win32') {
    return layout
      .vendorAgyCandidates()
      .find(
        file => isOwnedNativeSymlink(entry, file) && (record?.management || isExecutableFile(file, layout.platform)),
      );
  }
  return windowsTarget(entry);
}

function windowsTarget(entry: string): string | undefined {
  if (!isOwnedWindowsLauncher(entry)) return undefined;
  const content = fs.readFileSync(entry, 'utf8');
  if (entry.endsWith('.ps1')) return /^\$t='(.*)'$/m.exec(content)?.[1].replaceAll("''", "'");
  return /^"([^"]+)" %\*$/m.exec(content)?.[1];
}

export function findVendorAgy(layout: AppLayout, boundTarget?: string): string | null {
  const key = (p: string) => pathKey(p, layout.platform);
  const isAbs = layout.platform === 'win32' ? path.win32.isAbsolute : path.isAbsolute;
  const entry = layout.managedBin('agy');
  const entryKey = key(entry);
  const binKey = key(layout.binDir);
  const managed = realPath(entry);
  const managedKey = managed ? key(managed) : undefined;
  const exts = layout.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  const paths = pathEntries(layout.env.PATH, layout.platform).filter(dir => isAbs(dir) && key(dir) !== binKey);
  const candidates = [
    boundTarget,
    ...layout.vendorAgyCandidates(),
    ...paths.flatMap(dir => exts.map(ext => path.join(dir, 'agy' + ext))),
  ];
  for (const file of candidates) {
    if (!file || !isAbs(file) || key(file) === entryKey || !isExecutableFile(file, layout.platform)) continue;
    const real = realPath(file);
    // A PATH alias through our launcher would become a loop after the swap.
    if (!real || (key(real) === managedKey && !isOwnedNativeSymlink(entry, file))) continue;
    return file;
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
  boundTarget: agyTarget,
  findVendorEntry: findVendorAgy,
  installDir: () => null,

  inspect(layout, opts = {}) {
    const key = (p: string) => pathKey(p, layout.platform);
    const vendor = findVendorAgy(layout, opts.boundTarget);
    const managedEntry = layout.managedBin('agy');
    const check =
      vendor && !opts.inspectOnly
        ? runVersionCheck(vendor, agyAdapter.versionArgs, { timeout: opts.timeout ?? 7000 })
        : { ok: Boolean(vendor), version: null };
    const sameVendor = (other?: string) => Boolean(vendor && other && key(other) === key(vendor));
    return {
      tool: 'agy',
      installed: Boolean(vendor),
      healthy: check.ok,
      bound: Boolean(
        vendor &&
        (layout.platform === 'win32'
          ? layout.managedBinVariants('agy').every(file => sameVendor(windowsTarget(file)))
          : isOwnedNativeSymlink(managedEntry, vendor)),
      ),
      version: check.version || (sameVendor(opts.boundTarget) ? opts.fallbackVersion : null) || null,
      program: vendor,
      source: 'Native installation (vendor updates)',
      managedEntry,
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
      pathEntry('Project settings', 'Project directory', path.join(cwdPath, '.gemini'), {
        source: 'project directory',
      }),
    ];
    const found = new Set<string>();
    for (const d of [path.join(dir, 'conversations'), dir]) {
      for (const db of findDbFiles(d, { maxDepth: d === dir ? 0 : 1 })) found.add(db);
    }
    for (const db of [...found].sort()) {
      list.push(
        pathEntry('Data and sessions', 'Session database', db, {
          source: 'default',
          note: 'path only, contents not read',
        }),
      );
    }
    return list;
  },

  loginNote: 'Uses vendor authentication. Sign in with agy login.',
  notes: () => [],
  isManagementCommand: () => false,
  applyAntiAutoUpdateEnv: () => {},
  prepareProviderLaunch: null,
  createVerifyPlan: null,
  parseVerifyOutput: null,
};
