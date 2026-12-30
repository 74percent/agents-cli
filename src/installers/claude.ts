import fs from 'node:fs';
import path from 'node:path';
import type { AppContext, AppLayout, AppState, InstallOptions, ToolActionResult, ToolAdapter } from '../core/contracts.js';
import { downloadFile, fetchJson, fetchText } from '../core/http.js';
import { appendLog, recordToolState } from '../core/state.js';
import { isValidVersion, nowIso, runVersionCheck, safeRm, sanitizeDetail, semverCompare } from '../core/system.js';
import { checkInUseDeferred, recordInstallFailure, recordNetworkFailure } from './common.js';
import { uninstallManagedNpmPackage } from './npm.js';

const BASE = 'https://downloads.claude.ai/claude-code-releases';
const LEGACY_PKG = '@anthropic-ai/claude-code';
const SOURCE = 'Native download (downloads.claude.ai/claude-code-releases)';

function platformKey(platform: string = process.platform, arch: string = process.arch): string {
  if (platform === 'linux') {
    const musl = fs.existsSync('/lib/ld-musl-x86_64.so.1') || fs.existsSync('/lib/ld-musl-aarch64.so.1');
    return `linux-${arch}${musl ? '-musl' : ''}`;
  }
  if (platform === 'darwin' || platform === 'win32') return `${platform}-${arch}`;
  throw new Error(`Unsupported platform: ${platform} ${arch}`);
}

function swapClaudeBinary(layout: AppLayout, stagedBin: string, version: string) {
  const versionsDir = layout.claudeVersionsDir();
  fs.mkdirSync(versionsDir, { recursive: true });
  const target = path.join(versionsDir, version);
  const entry = layout.claudeVendorEntry();
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  let targetBackup: string | null = null;
  let placedTarget = false;
  let oldEntry: { type: 'symlink'; target: string } | { type: 'file'; backup: string } | null = null;
  let placedEntry = false;
  try {
    if (fs.existsSync(target)) {
      if (!fs.lstatSync(target).isFile()) throw new Error('Expected a regular Claude binary');
      fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
      targetBackup = path.join(layout.backupsDir, `claude-version-${version}-${Date.now()}`);
      fs.renameSync(target, targetBackup);
    }
    fs.renameSync(stagedBin, target);
    placedTarget = true;
    fs.chmodSync(target, 0o755);
    const tc = runVersionCheck(target, ['--version'], { timeout: 30_000 });
    if (!tc.ok || (tc.version && semverCompare(tc.version, version) !== 0)) throw new Error(`Binary verification failed: ${tc.error || tc.version}`);
    try {
      const st = fs.lstatSync(entry);
      if (st.isSymbolicLink()) oldEntry = { type: 'symlink', target: fs.readlinkSync(entry) };
      else if (st.isFile()) {
        fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
        const backup = path.join(layout.backupsDir, `claude-entry-${Date.now()}`);
        fs.renameSync(entry, backup);
        oldEntry = { type: 'file', backup };
      } else throw new Error('Expected a Claude file or symlink');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    const tmp = `${entry}.tmp-${process.pid}-${Date.now()}`;
    safeRm(tmp);
    if (layout.platform === 'win32') fs.copyFileSync(target, tmp);
    else fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, entry);
    placedEntry = true;
    const ec = runVersionCheck(entry, ['--version'], { timeout: 30_000 });
    if (!ec.ok) throw new Error(`Launcher verification failed: ${ec.error || 'unknown'}`);
    if (targetBackup) safeRm(targetBackup);
    if (oldEntry?.type === 'file') safeRm(oldEntry.backup);
    return { target, oldEntry };
  } catch (err) {
    try {
      if (oldEntry?.type === 'symlink') {
        const tmp = `${entry}.rollback-${process.pid}-${Date.now()}`;
        safeRm(tmp);
        fs.symlinkSync(oldEntry.target, tmp);
        fs.renameSync(tmp, entry);
      } else if (oldEntry?.type === 'file') {
        safeRm(entry);
        if (fs.existsSync(oldEntry.backup)) fs.renameSync(oldEntry.backup, entry);
      } else if (placedEntry) {
        const entrySt = fs.lstatSync(entry, { throwIfNoEntry: false });
        if (entrySt?.isSymbolicLink() || (layout.platform === 'win32' && entrySt?.isFile())) {
          safeRm(entry);
        }
      }
    } catch { /* ignore */ }
    if (placedTarget) safeRm(target);
    if (targetBackup && fs.existsSync(targetBackup)) try { fs.renameSync(targetBackup, target); } catch { /* ignore */ }
    throw err;
  }
}

export async function installOrUpdateOfficialClaude(adapter: ToolAdapter, ctx: AppContext & { state: AppState }, opts: InstallOptions = {}): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const legacyDir = layout.appDir('claude');
  const hadLegacy = Boolean(adapter.findLegacyNpmBin?.(layout)) || fs.existsSync(path.join(legacyDir, 'node_modules', '@anthropic-ai', 'claude-code'));
  const current = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: state.tools?.claude?.version });
  const usingLegacy = Boolean(current.legacyNpm) || (!adapter.findVendorEntry?.(layout) && hadLegacy);
  let healthy = current.installed && current.healthy;
  if (healthy && !opts.dryRun) {
    const c = runVersionCheck(adapter.resolveBin(layout), adapter.versionArgs, { timeout: 20_000 });
    healthy = c.ok && Boolean(c.version);
    if (c.version) current.version = c.version;
  }

  let latest: string;
  try {
    latest = (await fetchText(`${BASE}/latest`, { maxBytes: 4096 })).trim();
    if (!isValidVersion(latest) || !/^\d+\.\d+\.\d+$/.test(latest)) throw new Error(`Invalid release version: ${latest.slice(0, 40)}`);
  } catch (err) {
    return recordNetworkFailure(layout, state, 'claude', current, healthy, err, Boolean(opts.dryRun));
  }

  if (healthy && !usingLegacy && current.version && semverCompare(current.version, latest) >= 0) {
    if (opts.dryRun) return {
      tool: 'claude', ok: true, action: 'Would reuse', version: current.version,
      detail: hadLegacy ? 'Would check the previous npm installation for cleanup' : 'Current version retained',
    };
    let cleaned = false;
    if (hadLegacy && !platform.processes.findUsingPath(legacyDir).length) {
      try { cleaned = uninstallManagedNpmPackage(layout, platform, 'claude', LEGACY_PKG); }
      catch (err) { appendLog(layout, `claude legacy cleanup failed: ${sanitizeDetail((err as Error).message)}`); }
    }
    recordToolState(state, 'claude', { installed: true, version: current.version, source: SOURCE, pkg: null, lastResult: 'Reused', lastError: null });
    if (!opts.dryRun && !opts.scheduled) appendLog(layout, `claude reused: ${current.version}${cleaned ? ' (removed previous npm installation)' : ''}`);
    return { tool: 'claude', ok: true, action: 'Reused', version: current.version, detail: hadLegacy && !cleaned ? 'Previous npm installation retained' : 'Current version retained' };
  }
  if (opts.dryRun) {
    return { tool: 'claude', ok: true, action: current.installed ? 'Would update' : 'Would install', version: latest, detail: usingLegacy ? `Migrate npm → native ${latest}` : `${current.version || 'not installed'} → ${latest}` };
  }
  const checkDirs = [
    ...(current.installed && !usingLegacy ? [layout.claudeVersionsDir(), layout.claudeVendorEntry()] : []),
    ...(hadLegacy ? [legacyDir] : []),
  ];
  if (checkDirs.length) {
    const deferred = checkInUseDeferred(layout, platform, state, 'claude', checkDirs, current, current.installed || hadLegacy);
    if (deferred) return deferred;
  }

  const staging = path.join(layout.stagingDir, `claude-${latest}-${Date.now()}-${process.pid}`);
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const stagedBin = path.join(staging, layout.platform === 'win32' ? 'claude.exe' : 'claude');
  try {
    const pk = platformKey(layout.platform);
    const manifest = await fetchJson<{ platforms?: Record<string, { binary?: string; size?: number; checksum?: string }> }>(`${BASE}/${latest}/manifest.json`, { maxBytes: 2 * 1024 * 1024 });
    const pm = manifest.platforms?.[pk];
    if (!pm) throw new Error(`Release manifest missing platform ${pk}`);
    const binName = pm.binary || (layout.platform === 'win32' ? 'claude.exe' : 'claude');
    process.stderr.write(`Downloading Claude Code ${latest} (${pk})...\n`);
    const dl = await downloadFile(`${BASE}/${latest}/${pk}/${binName}`, stagedBin, { expectedSize: typeof pm.size === 'number' ? pm.size : null });
    if (!/^[0-9a-f]{64}$/i.test(pm.checksum || '') || dl.sha256 !== pm.checksum!.toLowerCase()) throw new Error('Binary SHA256 checksum mismatch');
    const sc = runVersionCheck(stagedBin, adapter.versionArgs, { timeout: 30_000 });
    if (!sc.ok || !sc.version || semverCompare(sc.version, latest) !== 0) throw new Error(`Staging check failed: ${sc.error || sc.version}`);
    const swap = swapClaudeBinary(layout, stagedBin, latest);
    const prevManaged = state.tools?.claude?.managedVersion;
    if (prevManaged && isValidVersion(prevManaged) && prevManaged !== latest) {
      const oldManagedPath = path.join(path.resolve(layout.claudeVersionsDir()), prevManaged);
      const symlinkMatches = swap.oldEntry?.type === 'symlink'
        ? path.resolve(path.dirname(layout.claudeVendorEntry()), swap.oldEntry.target) === oldManagedPath
        : false;
      const canRemoveOld = (layout.platform === 'win32' || symlinkMatches || prevManaged === current.version) &&
        oldManagedPath !== path.resolve(swap.target) &&
        Boolean(fs.lstatSync(oldManagedPath, { throwIfNoEntry: false })?.isFile());
      if (canRemoveOld) safeRm(oldManagedPath);
    }
    let cleaned = false;
    if (hadLegacy && !platform.processes.findUsingPath(legacyDir).length) {
      try { cleaned = uninstallManagedNpmPackage(layout, platform, 'claude', LEGACY_PKG); } catch (e) { appendLog(layout, `claude legacy cleanup failed: ${sanitizeDetail((e as Error).message)}`); }
    }
    const action = usingLegacy ? 'Reinstalled' : !current.installed ? 'Installed' : current.version === latest ? 'Reinstalled' : 'Updated';
    const detail = [usingLegacy && 'Migrated from npm to native release', cleaned && 'removed previous npm installation', hadLegacy && !cleaned && 'previous npm installation retained'].filter(Boolean).join(', ') || `${current.version || 'not installed'} → ${latest}`;
    recordToolState(state, 'claude', { installed: true, version: latest, managedVersion: latest, source: SOURCE, pkg: null, lastResult: action, lastError: null, installedAt: current.installed ? state.tools?.claude?.installedAt : nowIso() });
    appendLog(layout, `claude ${action}: ${detail}`);
    return { tool: 'claude', ok: true, action, version: latest, detail };
  } catch (err) {
    return recordInstallFailure(layout, state, 'claude', current, err, current.installed || hadLegacy);
  } finally {
    safeRm(staging);
  }
}
