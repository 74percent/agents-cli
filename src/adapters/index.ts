import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout, ConflictEntry, ToolAdapter, ToolStatus } from '../core/contracts.js';
import { isOwnedLauncherFile, isOwnedNativeSymlink, isValidVersion } from '../core/system.js';
import { piAdapter } from './pi.js';
import { opencodeAdapter } from './opencode.js';
import { codexAdapter } from './codex.js';
import { claudeAdapter } from './claude.js';
import { agyAdapter } from './agy.js';

export function hasFlag(args: string[], names: string[]): boolean {
  return args.some((arg) => names.some((n) => arg === n || arg.startsWith(`${n}=`)));
}

export function firstNonFlag(args: string[]): string | null {
  for (const a of args) {
    if (!a) continue;
    if (a === '--') return null;
    if (!a.startsWith('-')) return a;
  }
  return null;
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

export function isExecutableFile(candidate: string, platform: string = process.platform): boolean {
  try {
    if (!fs.existsSync(candidate)) return false;
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export const npmBinPath = (layout: AppLayout, toolName: string, binName: string = toolName): string =>
  path.join(layout.appDir(toolName), 'node_modules', '.bin', binName + (layout.platform === 'win32' ? '.cmd' : ''));

export function isManagedBound(adapter: ToolAdapter, layout: AppLayout): boolean {
  const entry = layout.managedBin(adapter.name);
  if (adapter.kind === 'native' && layout.platform !== 'win32') {
    const vendor = adapter.resolveBin(layout);
    return Boolean(vendor && isOwnedNativeSymlink(entry, vendor));
  }
  return isOwnedLauncherFile(entry);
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
  const installed = Boolean(version && binPath && fs.existsSync(binPath));
  let healthy = false;
  if (installed && binPath) {
    try {
      if (layout.platform !== 'win32') fs.accessSync(binPath, fs.constants.X_OK);
      healthy = true;
    } catch { /* not executable */ }
  }
  return { tool: adapter.name, installed, healthy, bound: isManagedBound(adapter, layout), version, program: binPath, source: `npm ${adapter.pkg}`, managedEntry: layout.managedBin(adapter.name) };
}

export function findConflictEntries(adapter: ToolAdapter, layout: AppLayout): ConflictEntry[] {
  const managed = path.resolve(layout.binDir);
  const dirs = [layout.binDir, ...(layout.env.PATH || '').split(path.delimiter).filter((d) => d && path.resolve(d) !== managed)];
  const exts = layout.platform === 'win32' ? ['.cmd', '.exe', '.ps1', ''] : [''];
  const seenDirs = new Set<string>();
  const entries: ConflictEntry[] = [];
  for (const dir of dirs) {
    const resolvedDir = path.resolve(dir);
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
        entries.push({ path: candidate, realPath, isSymlink: st.isSymbolicLink(), managed: resolvedDir === managed });
        break;
      } catch { /* skip */ }
    }
  }
  const managedPath = path.resolve(layout.managedBin(adapter.name));
  const managedReal = entries.find((e) => path.resolve(e.path) === managedPath)?.realPath || null;
  const targetBin = adapter.resolveBin(layout);
  let targetReal: string | null = null;
  if (targetBin && fs.existsSync(targetBin)) {
    try { targetReal = fs.realpathSync(targetBin); } catch { targetReal = path.resolve(targetBin); }
  }
  const seen = new Set<string>();
  return entries.filter((e) => {
    if (path.resolve(e.path) === managedPath || (e.realPath && seen.has(e.realPath))) return false;
    if (e.realPath && (e.realPath === targetReal || e.realPath === managedReal)) return false;
    seen.add(e.realPath || e.path);
    return true;
  });
}

export const ADAPTERS: ToolAdapter[] = [piAdapter, opencodeAdapter, codexAdapter, claudeAdapter, agyAdapter];
export const adapterByName = (name: string): ToolAdapter | null => ADAPTERS.find((a) => a.name === name) || null;
export const listAdapterNames = (): string[] => ADAPTERS.map((a) => a.name);
