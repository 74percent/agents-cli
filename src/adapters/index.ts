import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, ConflictEntry, ToolAdapter, ToolStatus } from '../core/contracts.js';
import {
  isExecutableFile,
  isOwnedLauncherFile,
  isOwnedNativeSymlink,
  isValidVersion,
  pathEntries,
  pathKey,
} from '../core/system.js';
import { agyAdapter } from './agy.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { opencodeAdapter } from './opencode.js';
import { piAdapter } from './pi.js';

export function hasFlag(args: string[], names: string[]): boolean {
  return args.some(arg => names.some(n => arg === n || arg.startsWith(`${n}=`)));
}

export function leadingCommand(args: string[]): string | null {
  // Later arguments can be option values or prompts, including "update".
  const first = args[0];
  return first && !first.startsWith('-') ? first : null;
}

export function anyConfigArg(args: string[], predicate: (key: string, value: string) => boolean) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value =
      a === '-c' || a === '--config'
        ? args[i + 1] || ''
        : a.startsWith('--config=')
          ? a.slice(9)
          : a.startsWith('-c=')
            ? a.slice(3)
            : null;
    if (value == null) continue;
    const eq = value.indexOf('=');
    if (eq < 0) continue;
    const k = value.slice(0, eq).trim();
    const v = value
      .slice(eq + 1)
      .trim()
      .replace(/^["'](.*)["']$/, '$1');
    if (predicate(k, v)) return { key: k, value: v };
  }
  return null;
}

export const isInfoOnlyArgs = (args: string[]): boolean => hasFlag(args, ['--help', '-h', '--version', '-v', '-V']);

export const npmBinPath = (layout: AppLayout, toolName: string, binName: string = toolName): string =>
  path.join(layout.appDir(toolName), 'node_modules', '.bin', binName + (layout.platform === 'win32' ? '.cmd' : ''));

export function isManagedBound(adapter: ToolAdapter, layout: AppLayout): boolean {
  return layout.managedBinVariants(adapter.name).every(isOwnedLauncherFile);
}

export function inspectNpmTool(adapter: ToolAdapter, layout: AppLayout): ToolStatus {
  const binPath = npmBinPath(layout, adapter.name, adapter.binName);
  let version: string | null = null;
  if (adapter.pkg) {
    try {
      const p = path.join(layout.appDir(adapter.name), 'node_modules', ...adapter.pkg.split('/'), 'package.json');
      const data = JSON.parse(fs.readFileSync(p, 'utf8')) as { name?: string; version?: string };
      if (data.name === adapter.pkg && isValidVersion(data.version)) version = data.version;
    } catch {
      /* missing */
    }
  }
  const installed = Boolean(version);
  const healthy = Boolean(installed && binPath && isExecutableFile(binPath, layout.platform));
  return {
    tool: adapter.name,
    installed,
    healthy,
    bound: isManagedBound(adapter, layout),
    version,
    program: binPath,
    source: `npm ${adapter.pkg}`,
    managedEntry: layout.managedBin(adapter.name),
  };
}

export function inspectCommandPath(adapter: ToolAdapter, layout: AppLayout, targetBin = adapter.resolveBin(layout)) {
  const key = (p: string) => pathKey(p, layout.platform);
  const binKey = key(layout.binDir);
  const dirs = pathEntries(layout.env.PATH, layout.platform);
  const exts = layout.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  const managedVariants = new Set(layout.managedBinVariants(adapter.name).map(key));
  const isConfirmedManaged = (file: string) => {
    if (!managedVariants.has(key(file))) return false;
    if (adapter.kind === 'native' && layout.platform !== 'win32') {
      return Boolean(targetBin && isOwnedNativeSymlink(file, targetBin));
    }
    return isOwnedLauncherFile(file);
  };
  const seenDirs = new Set<string>();
  const entries = new Map<string, ConflictEntry>();
  const launchers = new Set<string>();
  let first: string | undefined;
  // Inspect the managed directory even when it is missing from PATH, without giving it priority.
  for (const [index, dir] of [...dirs, layout.binDir].entries()) {
    const resolvedDir = key(dir);
    if (seenDirs.has(resolvedDir)) continue;
    seenDirs.add(resolvedDir);
    for (const ext of exts) {
      const candidate = path.join(
        resolvedDir === binKey ? layout.binDir : dir,
        (adapter.binName || adapter.name) + ext,
      );
      try {
        const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
        if (!st || (!st.isFile() && !st.isSymbolicLink()) || !isExecutableFile(candidate, layout.platform)) continue;
        const realPath = fs.realpathSync(candidate);
        const realKey = key(realPath);
        if (index < dirs.length) first ??= realKey;
        if (isConfirmedManaged(candidate)) launchers.add(realKey);
        else if (!entries.has(realKey))
          entries.set(realKey, { path: candidate, realPath, isSymlink: st.isSymbolicLink() });
      } catch {
        /* unreadable PATH entry */
      }
    }
  }
  for (const file of launchers) entries.delete(file);
  const shadowedBy = first && launchers.size ? (entries.get(first)?.path ?? null) : null;
  // A vendor binary behind its launcher is expected. Ahead of it, it bypasses managed settings.
  if (targetBin) {
    try {
      const target = key(fs.realpathSync(targetBin));
      if (target !== first || !shadowedBy) entries.delete(target);
    } catch {
      /* missing target */
    }
  }
  return { conflicts: [...entries.values()], shadowedBy, selected: Boolean(first && launchers.has(first)) };
}

export const ADAPTERS: ToolAdapter[] = [agyAdapter, claudeAdapter, codexAdapter, opencodeAdapter, piAdapter];
export const adapterByName = (name: string): ToolAdapter | null => ADAPTERS.find(a => a.name === name) || null;
export const listAdapterNames = (): string[] => ADAPTERS.map(a => a.name);
