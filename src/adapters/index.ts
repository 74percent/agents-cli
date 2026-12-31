import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, ConflictEntry, ToolAdapter, ToolStatus } from '../core/contracts.js';
import { isExecutableFile, isOwnedLauncherFile, isOwnedNativeSymlink, isValidVersion, pathEntries, pathKey } from '../core/system.js';
import { piAdapter } from './pi.js';
import { opencodeAdapter } from './opencode.js';
import { codexAdapter } from './codex.js';
import { claudeAdapter } from './claude.js';
import { agyAdapter } from './agy.js';

export function hasFlag(args: string[], names: string[]): boolean {
  return args.some((arg) => names.some((n) => arg === n || arg.startsWith(`${n}=`)));
}

export function leadingCommand(args: string[]): string | null {
  // Later arguments can be option values or prompts, including "update".
  const first = args[0];
  return first && !first.startsWith('-') ? first : null;
}

export function anyConfigArg(args: string[], predicate: (key: string, value: string) => boolean) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = (a === '-c' || a === '--config') ? (args[i + 1] || '')
      : a.startsWith('--config=') ? a.slice(9) : a.startsWith('-c=') ? a.slice(3) : null;
    if (value == null) continue;
    const eq = value.indexOf('=');
    if (eq < 0) continue;
    const k = value.slice(0, eq).trim();
    const v = value.slice(eq + 1).trim().replace(/^["'](.*)["']$/, '$1');
    if (predicate(k, v)) return { key: k, value: v };
  }
  return null;
}

export const isInfoOnlyArgs = (args: string[]): boolean => hasFlag(args, ['--help', '-h', '--version', '-v', '-V']);

export const npmBinPath = (layout: AppLayout, toolName: string, binName: string = toolName): string =>
  path.join(layout.appDir(toolName), 'node_modules', '.bin', binName + (layout.platform === 'win32' ? '.cmd' : ''));

export function isManagedBound(adapter: ToolAdapter, layout: AppLayout): boolean {
  return isOwnedLauncherFile(layout.managedBin(adapter.name));
}

export function inspectNpmTool(adapter: ToolAdapter, layout: AppLayout): ToolStatus {
  const binPath = adapter.resolveBin(layout);
  let version: string | null = null;
  if (adapter.pkg) {
    try {
      const p = path.join(layout.appDir(adapter.name), 'node_modules', ...adapter.pkg.split('/'), 'package.json');
      const data = JSON.parse(fs.readFileSync(p, 'utf8')) as { name?: string; version?: string };
      if (data.name === adapter.pkg && isValidVersion(data.version)) version = data.version;
    } catch { /* missing */ }
  }
  const installed = Boolean(version);
  const healthy = Boolean(installed && binPath && isExecutableFile(binPath, layout.platform));
  return { tool: adapter.name, installed, healthy, bound: isManagedBound(adapter, layout), version, program: binPath, source: `npm ${adapter.pkg}`, managedEntry: layout.managedBin(adapter.name) };
}

export function findConflictEntries(adapter: ToolAdapter, layout: AppLayout, targetBin = adapter.resolveBin(layout)): ConflictEntry[] {
  const key = (p: string) => pathKey(p, layout.platform);
  const managed = key(layout.binDir);
  const dirs = [layout.binDir, ...pathEntries(layout.env.PATH, layout.platform).filter((d) => key(d) !== managed)];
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
  const entries: Array<ConflictEntry & { confirmedManaged: boolean }> = [];
  for (const dir of dirs) {
    const resolvedDir = key(dir);
    if (seenDirs.has(resolvedDir)) continue;
    seenDirs.add(resolvedDir);
    for (const ext of exts) {
      const candidate = path.join(dir, (adapter.binName || adapter.name) + ext);
      try {
        if (!fs.existsSync(candidate)) continue;
        if (layout.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
        const st = fs.lstatSync(candidate);
        if (!st.isFile() && !st.isSymbolicLink()) continue;
        let realPath = candidate;
        try { realPath = fs.realpathSync(candidate); } catch { /* broken */ }
        const confirmedManaged = isConfirmedManaged(candidate);
        entries.push({ path: candidate, realPath, isSymlink: st.isSymbolicLink(), managed: confirmedManaged, confirmedManaged });
      } catch { /* skip */ }
    }
  }
  const managedRealKeys = new Set(entries.filter((e) => e.confirmedManaged && e.realPath).map((e) => key(e.realPath)));
  let targetRealKey: string | null = null;
  if (targetBin && fs.existsSync(targetBin)) {
    try { targetRealKey = key(fs.realpathSync(targetBin)); } catch { targetRealKey = key(targetBin); }
  }
  const seen = new Set<string>();
  return entries.filter((e) => {
    if (e.confirmedManaged) return false;
    const realKey = e.realPath ? key(e.realPath) : null;
    if (realKey && (seen.has(realKey) || realKey === targetRealKey || managedRealKeys.has(realKey))) return false;
    seen.add(realKey || key(e.path));
    return true;
  }).map(({ confirmedManaged: _cm, ...rest }) => rest);
}

export const ADAPTERS: ToolAdapter[] = [piAdapter, opencodeAdapter, codexAdapter, claudeAdapter, agyAdapter];
export const adapterByName = (name: string): ToolAdapter | null => ADAPTERS.find((a) => a.name === name) || null;
export const listAdapterNames = (): string[] => ADAPTERS.map((a) => a.name);
