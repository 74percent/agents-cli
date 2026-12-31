import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext, AppLayout, AppState, InstallOptions, ManagedRelease, ToolStateRecord, ToolActionResult, ToolAdapter } from '../core/contracts.js';
import { downloadFile, fetchJson, fetchText } from '../core/http.js';
import { appendLog, recordToolState } from '../core/state.js';
import { checkManagedDirectories, isMuslLinux, isValidVersion, nowIso, runVersionCheck, safeRm, sanitizeDetail, semverCompare } from '../core/system.js';
import { checkInUseDeferred, recordInstallFailure, recordNetworkFailure, replaceInstallation, RollbackError } from './common.js';
import { uninstallManagedNpmPackage } from './npm.js';

const BASE = 'https://downloads.claude.ai/claude-code-releases';
const LEGACY_PKG = '@anthropic-ai/claude-code';
const SOURCE = 'Native download (downloads.claude.ai/claude-code-releases)';

function fileSha256(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// Only retry a specific file whose content still matches the recorded download.
function cleanupManagedReleases(
  ctx: AppContext,
  active: string,
  releases: ManagedRelease[],
): ManagedRelease[] {
  const { layout, platform } = ctx;
  const pending = new Map<string, ManagedRelease>();
  for (const release of releases) {
    if (!release || !/^\d+\.\d+\.\d+$/.test(release.version) || !isValidVersion(release.version) ||
        release.version === active || !/^[a-f0-9]{64}$/i.test(release.sha256)) continue;
    const file = path.join(layout.claudeVersionsDir(), release.version);
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile()) continue;
      if (platform.processes.findUsingPath(file).length) {
        pending.set(release.version, release);
        continue;
      }
      const actual = fileSha256(file);
      if (!actual) throw new Error('Cannot verify the previous binary');
      if (actual !== release.sha256.toLowerCase()) {
        appendLog(layout, `claude ${release.version} changed outside agx. Left intact.`);
        continue;
      }
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      pending.set(release.version, release);
      appendLog(layout, `claude ${release.version} cleanup deferred: ${sanitizeDetail((err as Error).message)}`);
    }
  }
  return [...pending.values()];
}

function platformKey(platform: string = process.platform, arch: string = process.arch): string {
  if (platform === 'linux') {
    return `linux-${arch}${isMuslLinux() ? '-musl' : ''}`;
  }
  if (platform === 'darwin' || platform === 'win32') return `${platform}-${arch}`;
  throw new Error(`Unsupported platform: ${platform} ${arch}`);
}

async function releaseManifest(version: string, platform: string) {
  type Release = { binary?: string; size?: number; checksum?: string };
  const manifest = await fetchJson<{ platforms?: Record<string, Release> }>(
    `${BASE}/${version}/manifest.json`, { maxBytes: 2 * 1024 * 1024 });
  const release = manifest.platforms?.[platform];
  if (!release) throw new Error(`Release manifest missing platform ${platform}`);
  if (!release.checksum || !/^[0-9a-f]{64}$/i.test(release.checksum)) throw new Error('Invalid release checksum');
  return { ...release, checksum: release.checksum.toLowerCase() };
}

function verifyBinary(file: string, version: string): void {
  const check = runVersionCheck(file, ['--version'], { timeout: 30_000 });
  if (!check.ok || check.version !== version) {
    throw new Error(`Binary verification failed: ${check.error || check.version || 'missing version'}`);
  }
}

function checkVendorEntry(layout: AppLayout, previous?: ToolStateRecord): void {
  const entry = layout.claudeVendorEntry();
  const st = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!st) return;
  const version = previous?.managedVersion;
  if (version && /^\d+\.\d+\.\d+$/.test(version) && previous?.managedSha256) {
    const expected = path.join(layout.claudeVersionsDir(), version);
    if (layout.platform === 'win32') {
      if (st.isFile() && fileSha256(entry) === previous.managedSha256) return;
    } else if (st.isSymbolicLink() && path.resolve(path.dirname(entry), fs.readlinkSync(entry)) === expected) {
      const release = fs.lstatSync(expected, { throwIfNoEntry: false });
      // A missing release can be repaired through its recorded link.
      if (!release || (release.isFile() && fileSha256(entry) === previous.managedSha256)) return;
    }
  }
  throw new Error(`Unrecognized or modified Claude entry. Left intact: ${entry}`);
}

function swapClaudeBinary(
  layout: AppLayout, stagedBin: string, version: string, checksum: string, previous?: ToolStateRecord,
): boolean {
  const versionsDir = layout.claudeVersionsDir();
  fs.mkdirSync(versionsDir, { recursive: true });
  const target = path.join(versionsDir, version);
  const entry = layout.claudeVendorEntry();
  const binDir = path.dirname(entry);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(layout.stagingDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(layout.backupsDir, { recursive: true, mode: 0o700 });
  const sameDev = fs.statSync(binDir).dev === fs.statSync(layout.stagingDir).dev &&
    fs.statSync(binDir).dev === fs.statSync(layout.backupsDir).dev;
  const work = sameDev
    ? path.join(layout.stagingDir, `claude-swap-${version}-${Date.now()}-${process.pid}`)
    : fs.mkdtempSync(path.join(binDir, '.agx-claude-'));
  if (sameDev) fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const backupPrefix = sameDev
    ? path.join(layout.backupsDir, `claude-entry-${version}-`)
    : path.join(binDir, '.agx-previous-');
  const next = path.join(work, path.basename(entry));
  let placed = false;
  let placedIno: { dev: number; ino: number } | null = null;
  try {
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || fileSha256(target) !== checksum) {
        throw new Error(`Unrecognized or modified Claude release. Left intact: ${target}`);
      }
    } else {
      // Exclusive link prevents clobbering a release created during download; fall back on cross-device mounts.
      try {
        fs.linkSync(stagedBin, target);
      } catch (linkErr) {
        if ((linkErr as NodeJS.ErrnoException).code !== 'EXDEV') throw linkErr;
        const copyTmp = `${target}.tmp-${process.pid}-${Date.now()}`;
        try {
          fs.copyFileSync(stagedBin, copyTmp, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(copyTmp, 0o755);
          fs.linkSync(copyTmp, target);
        } finally {
          safeRm(copyTmp);
        }
      }
      const st = fs.lstatSync(target);
      placedIno = { dev: st.dev, ino: st.ino };
      placed = true;
    }
    fs.chmodSync(target, 0o755);
    if (layout.platform === 'win32') fs.copyFileSync(target, next, fs.constants.COPYFILE_EXCL);
    else fs.symlinkSync(target, next);
    verifyBinary(next, version);
    checkVendorEntry(layout, previous);
    replaceInstallation(next, entry, backupPrefix, () => verifyBinary(entry, version));
    return placed;
  } catch (err) {
    if (placed && placedIno && !(err instanceof RollbackError)) {
      const live = fs.lstatSync(target, { throwIfNoEntry: false });
      if (live && live.dev === placedIno.dev && live.ino === placedIno.ino) fs.unlinkSync(target);
    }
    throw err;
  } finally {
    safeRm(work);
  }
}

export async function installOrUpdateOfficialClaude(adapter: ToolAdapter, ctx: AppContext & { state: AppState }, opts: InstallOptions = {}): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const previous = state.tools?.claude;
  const versionsDir = layout.claudeVersionsDir();
  checkManagedDirectories(versionsDir, layout.home);
  checkManagedDirectories(path.dirname(layout.claudeVendorEntry()), layout.home);
  const backlog = Array.isArray(previous?.pendingCleanup) ? [...previous.pendingCleanup] : [];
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
    const pendingCleanup = cleanupManagedReleases(ctx, current.version, backlog);
    recordToolState(state, 'claude', { installed: true, version: current.version, source: SOURCE, pkg: null, lastResult: 'Reused', lastError: null, pendingCleanup });
    if (!opts.dryRun && !opts.scheduled) appendLog(layout, `claude reused: ${current.version}${cleaned ? ' (removed previous npm installation)' : ''}`);
    const detail = hadLegacy && !cleaned ? 'Previous npm installation retained' : 'Current version retained';
    return { tool: 'claude', ok: true, action: 'Reused', version: current.version, detail: pendingCleanup.length ? detail + ', cleanup pending' : detail };
  }
  if (opts.dryRun) {
    return { tool: 'claude', ok: true, action: current.installed ? 'Would update' : 'Would install', version: latest, detail: usingLegacy ? `Migrate npm → native ${latest}` : `${current.version || 'not installed'} → ${latest}` };
  }
  const checkBusy = () => checkInUseDeferred(layout, platform, state, 'claude',
    [versionsDir, layout.claudeVendorEntry(), legacyDir].filter(dir => fs.existsSync(dir)),
    current, current.installed || hadLegacy);
  const busy = checkBusy();
  if (busy) return busy;

  let staging: string | undefined;
  try {
    const pk = platformKey(layout.platform);
    const prev = previous?.managedVersion;
    let checksum = previous?.managedSha256;
    // Older records need independent confirmation before we can replace the entry.
    if (prev && !checksum && prev === current.version && healthy && !usingLegacy && /^\d+\.\d+\.\d+$/.test(prev)) {
      try {
        checksum = (await releaseManifest(prev, pk)).checksum;
      } catch {
        // If an old release manifest is no longer served, cross-check against versions/<prev>.
        checksum = fileSha256(path.join(versionsDir, prev)) ?? undefined;
      }
    }
    const ownership = { ...previous, managedSha256: checksum };
    checkVendorEntry(layout, ownership);
    const pm = await releaseManifest(latest, pk);
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.mkdirSync(layout.stagingDir, { recursive: true, mode: 0o700 });
    staging = path.join(layout.stagingDir, `claude-${latest}-${Date.now()}-${process.pid}`);
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    const stagedBin = path.join(staging, path.basename(layout.claudeVendorEntry()));
    const binName = pm.binary || (layout.platform === 'win32' ? 'claude.exe' : 'claude');
    process.stderr.write(`Downloading Claude Code ${latest} (${pk})...\n`);
    const dl = await downloadFile(`${BASE}/${latest}/${pk}/${binName}`, stagedBin, { expectedSize: typeof pm.size === 'number' ? pm.size : null });
    if (dl.sha256 !== pm.checksum) throw new Error('Binary SHA256 checksum mismatch');
    const deferred = checkBusy();
    if (deferred) return deferred;
    const placed = swapClaudeBinary(layout, stagedBin, latest, dl.sha256, ownership);
    const reusedRelease = !placed && (prev !== latest || previous?.reusedRelease === true);
    if (prev && checksum && !previous?.reusedRelease) backlog.push({ version: prev, sha256: checksum });
    const pendingCleanup = cleanupManagedReleases(ctx, latest, backlog);
    let cleaned = false;
    if (hadLegacy && !platform.processes.findUsingPath(legacyDir).length) {
      try { cleaned = uninstallManagedNpmPackage(layout, platform, 'claude', LEGACY_PKG); } catch (e) { appendLog(layout, `claude legacy cleanup failed: ${sanitizeDetail((e as Error).message)}`); }
    }
    const action = usingLegacy ? 'Reinstalled' : !current.installed ? 'Installed' : current.version === latest ? 'Reinstalled' : 'Updated';
    const change = [usingLegacy && 'Migrated from npm to native release', cleaned && 'removed previous npm installation', hadLegacy && !cleaned && 'previous npm installation retained'].filter(Boolean).join(', ') || `${current.version || 'not installed'} → ${latest}`;
    const detail = pendingCleanup.length ? change + ', cleanup pending' : change;
    recordToolState(state, 'claude', { installed: true, version: latest, managedVersion: latest, managedSha256: dl.sha256, reusedRelease, pendingCleanup, source: SOURCE, pkg: null, lastResult: action, lastError: null, installedAt: current.installed ? state.tools?.claude?.installedAt : nowIso() });
    appendLog(layout, `claude ${action}: ${detail}`);
    return { tool: 'claude', ok: true, action, version: latest, detail };
  } catch (err) {
    const actual = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: current.version });
    return recordInstallFailure(layout, state, 'claude', actual, err);
  } finally {
    safeRm(staging);
  }
}
