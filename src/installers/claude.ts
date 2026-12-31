import fs from 'node:fs';
import path from 'node:path';
import type {
  AppContext,
  AppLayout,
  AppState,
  InstallOptions,
  ManagedRelease,
  ToolStateRecord,
  ToolActionResult,
  ToolAdapter,
} from '../core/contracts.js';
import { downloadFile, fetchJson, fetchText } from '../core/http.js';
import { appendLog, recordToolState } from '../core/state.js';
import {
  checkManagedDirectories,
  createStage,
  fileSha256,
  isMuslLinux,
  isValidVersion,
  nowIso,
  runVersionCheck,
  safeRm,
  sanitizeDetail,
  semverCompare,
  sweepStages,
} from '../core/system.js';
import {
  checkInUseDeferred,
  nativeRemoval,
  recordInstallFailure,
  recordNetworkFailure,
  retryNotice,
  replaceInstallation,
  RollbackError,
} from './common.js';
import { sharedClaudeFallback, sharedClaudePackage } from './migrate.js';
import { uninstallManagedNpmPackage } from './npm.js';

const BASE = 'https://downloads.claude.ai/claude-code-releases';
const LEGACY_PKG = '@anthropic-ai/claude-code';
const SOURCE = 'Native download (downloads.claude.ai/claude-code-releases)';

function validRelease(release: ManagedRelease): boolean {
  return Boolean(
    release &&
    isValidVersion(release.version) &&
    /^\d+\.\d+\.\d+$/.test(release.version) &&
    typeof release.sha256 === 'string' &&
    /^[a-f0-9]{64}$/i.test(release.sha256),
  );
}

// Only retry a specific file whose content still matches the recorded download.
function cleanupManagedReleases(ctx: AppContext, active: string, releases: ManagedRelease[]): ManagedRelease[] {
  const { layout, platform } = ctx;
  const pending = new Map<string, ManagedRelease>();
  for (const release of releases) {
    if (!validRelease(release) || release.version === active) continue;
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

async function releaseManifest(version: string, platform: string, onRetry: ReturnType<typeof retryNotice>) {
  type Release = { binary?: string; size?: number; checksum?: string };
  const manifest = await fetchJson<{ platforms?: Record<string, Release> }>(`${BASE}/${version}/manifest.json`, {
    maxBytes: 2 * 1024 * 1024,
    onRetry,
  });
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

function checkVendorEntry(layout: AppLayout, previous?: ToolStateRecord, releaseCheckedSeparately = false): boolean {
  const entry = layout.claudeVendorEntry();
  const st = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (!st) return false;
  const version = previous?.managedVersion;
  if (version && /^\d+\.\d+\.\d+$/.test(version) && previous?.managedSha256) {
    const expected = path.join(layout.claudeVersionsDir(), version);
    if (layout.platform === 'win32') {
      if (st.isFile() && fileSha256(entry) === previous.managedSha256) return true;
    } else if (st.isSymbolicLink() && path.resolve(path.dirname(entry), fs.readlinkSync(entry)) === expected) {
      const release = fs.lstatSync(expected, { throwIfNoEntry: false });
      // A missing release can be repaired through its recorded link.
      if (!release || (release.isFile() && (releaseCheckedSeparately || fileSha256(entry) === previous.managedSha256)))
        return true;
    }
  }
  throw new Error(`Unrecognized or modified Claude entry. Left intact: ${entry}`);
}

// Explicit removal also covers releases left by older versions of agx after unbinding.
export function claudeRemovalFiles(layout: AppLayout, record: ToolStateRecord) {
  const entry = layout.claudeVendorEntry();
  const dir = layout.claudeVersionsDir();
  const files: ReturnType<typeof nativeRemoval>[] = [];
  const version = record.managedVersion;
  const hash = record.managedSha256;
  const pending = Array.isArray(record.pendingCleanup) ? record.pendingCleanup : [];
  if (!version && !pending.length) return [];
  checkManagedDirectories(dir, layout.home);
  checkManagedDirectories(path.dirname(entry), layout.home);

  function addRelease(release: ManagedRelease) {
    const file = path.join(dir, release.version);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!files.some(item => item.file === file))
      files.push(
        nativeRemoval(
          layout,
          file,
          () => fs.lstatSync(file).isFile() && fileSha256(file) === release.sha256.toLowerCase(),
        ),
      );
  }

  if (version && hash && validRelease({ version, sha256: hash }) && (!record.reusedRelease || record.createdEntry)) {
    if (fs.lstatSync(entry, { throwIfNoEntry: false })) {
      const fallback = sharedClaudeFallback(layout, LEGACY_PKG, version);
      // A retry may find the npm entry restored but a native release still pending.
      if (!fallback?.restored || record.management !== 'removing') {
        files.push(
          nativeRemoval(
            layout,
            entry,
            () => {
              const live = sharedClaudeFallback(layout, LEGACY_PKG, version);
              return live?.target === fallback?.target && checkVendorEntry(layout, record, !record.reusedRelease);
            },
            fallback?.target,
          ),
        );
      }
    }
    if (!record.reusedRelease) addRelease({ version, sha256: hash });
  }
  for (const release of pending) {
    if (validRelease(release) && release.version !== version) addRelease(release);
  }
  return files;
}

function swapClaudeBinary(
  layout: AppLayout,
  stagedBin: string,
  version: string,
  checksum: string,
  previous?: ToolStateRecord,
  sharedPackage?: string,
): boolean {
  const target = path.join(layout.claudeVersionsDir(), version);
  const entry = layout.claudeVendorEntry();
  const binDir = path.dirname(entry);
  const work = createStage(layout, '.agx-claude', binDir);
  const next = path.join(work, path.basename(entry));
  let placed = false;
  try {
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || fileSha256(target) !== checksum) {
        throw new Error(`Unrecognized or modified Claude release. Left intact: ${target}`);
      }
    } else {
      // The download and the exclusive link share the destination filesystem.
      fs.chmodSync(stagedBin, 0o755);
      fs.linkSync(stagedBin, target);
      placed = true;
    }
    if (layout.platform === 'win32') fs.copyFileSync(target, next, fs.constants.COPYFILE_EXCL);
    else fs.symlinkSync(target, next);
    verifyBinary(next, version);
    if (sharedPackage) {
      if (sharedClaudePackage(layout, LEGACY_PKG) !== sharedPackage) throw new Error('Claude npm installation changed');
    } else checkVendorEntry(layout, previous);
    replaceInstallation(next, entry, path.join(binDir, '.agx-previous-'), () => verifyBinary(entry, version));
    return placed;
  } catch (err) {
    if (placed && !(err instanceof RollbackError)) {
      const source = fs.statSync(stagedBin);
      const live = fs.lstatSync(target, { throwIfNoEntry: false });
      if (live && live.dev === source.dev && live.ino === source.ino) fs.unlinkSync(target);
    }
    throw err;
  } finally {
    safeRm(work);
  }
}

export async function installOrUpdateOfficialClaude(
  adapter: ToolAdapter,
  ctx: AppContext & { state: AppState },
  opts: InstallOptions = {},
): Promise<ToolActionResult> {
  const { layout, platform, state } = ctx;
  const onRetry = retryNotice(adapter.title, opts);
  const previous = state.tools?.claude;
  const versionsDir = layout.claudeVersionsDir();
  checkManagedDirectories(versionsDir, layout.home);
  const binDir = path.dirname(layout.claudeVendorEntry());
  checkManagedDirectories(binDir, layout.home);
  if (!opts.dryRun) {
    try {
      sweepStages(versionsDir, /^\.agx-download-[a-zA-Z0-9]{6}$/);
      sweepStages(binDir, /^\.agx-claude-[a-zA-Z0-9]{6}$/);
    } catch (err) {
      appendLog(layout, `Claude staging cleanup skipped: ${sanitizeDetail((err as Error).message)}`);
    }
  }
  const backlog = Array.isArray(previous?.pendingCleanup) ? [...previous.pendingCleanup] : [];
  const legacyDir = layout.appDir('claude');
  const hadLegacy =
    Boolean(adapter.findLegacyNpmBin?.(layout)) ||
    fs.existsSync(path.join(legacyDir, 'node_modules', '@anthropic-ai', 'claude-code'));
  const current = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: state.tools?.claude?.version });
  const sharedPackage = opts.migrate && !opts.scheduled ? sharedClaudePackage(layout, LEGACY_PKG) : undefined;
  const usingLegacy = Boolean(sharedPackage || current.legacyNpm) || (!adapter.findVendorEntry?.(layout) && hadLegacy);
  let healthy = current.installed && current.healthy;
  if (healthy && !opts.dryRun) {
    const c = runVersionCheck(adapter.resolveBin(layout), adapter.versionArgs, { timeout: 20_000 });
    healthy = c.ok && Boolean(c.version);
    if (c.version) current.version = c.version;
  }

  let latest: string;
  try {
    latest = (await fetchText(`${BASE}/latest`, { maxBytes: 4096, onRetry })).trim();
    if (!isValidVersion(latest) || !/^\d+\.\d+\.\d+$/.test(latest))
      throw new Error(`Invalid release version: ${latest.slice(0, 40)}`);
  } catch (err) {
    return recordNetworkFailure(layout, state, 'claude', current, healthy, err, Boolean(opts.dryRun));
  }

  const reuse =
    healthy && !usingLegacy && current.version && semverCompare(current.version, latest) >= 0 ? current.version : null;
  const checkBusy = () =>
    checkInUseDeferred(
      layout,
      platform,
      state,
      'claude',
      [versionsDir, layout.claudeVendorEntry(), legacyDir, ...(sharedPackage ? [sharedPackage] : [])].filter(dir =>
        fs.existsSync(dir),
      ),
      current,
    );
  if (!reuse && !opts.dryRun) {
    const busy = checkBusy();
    if (busy) return busy;
  }

  let staging: string | undefined;
  try {
    const pk = platformKey(layout.platform);
    const ownership = { ...previous };
    const entry = layout.claudeVendorEntry();
    if (!sharedPackage && fs.lstatSync(entry, { throwIfNoEntry: false })) {
      if (
        healthy &&
        !usingLegacy &&
        (!ownership.managedVersion ||
          (!ownership.managedSha256 && current.version && current.version !== ownership.managedVersion))
      ) {
        // A verified external entry may be upgraded, but its original release is never ours to delete.
        if (opts.dryRun && !current.version) {
          return {
            tool: 'claude',
            ok: true,
            action: 'Would verify',
            detail: 'Check the installed version and official checksum before adoption',
          };
        }
        ownership.managedVersion = current.version;
        ownership.reusedRelease = true;
        ownership.createdEntry = undefined;
        ownership.managedSha256 = null;
      }
      const version = ownership.managedVersion;
      if (version && /^\d+\.\d+\.\d+$/.test(version) && !ownership.managedSha256) {
        try {
          ownership.managedSha256 = (await releaseManifest(version, pk, onRetry)).checksum;
        } catch (err) {
          throw new Error(
            `Cannot verify Claude ${version} against its official manifest. Left intact. ${(err as Error).message}`,
          );
        }
      }
      checkVendorEntry(layout, ownership);
    }
    if (opts.dryRun) {
      const action = reuse ? 'Would reuse' : current.installed ? 'Would update' : 'Would install';
      const detail = reuse
        ? 'Current version retained'
        : usingLegacy
          ? `Migrate npm → native ${latest}`
          : `${current.version || 'not installed'} → ${latest}`;
      return { tool: 'claude', ok: true, action, version: reuse ?? latest, detail };
    }

    const prev = ownership.managedVersion;
    const checksum = ownership.managedSha256;
    const cleanupLegacy = () => {
      if (!hadLegacy || platform.processes.findUsingPath(legacyDir).length) return false;
      try {
        return uninstallManagedNpmPackage(layout, platform, 'claude', LEGACY_PKG);
      } catch (err) {
        appendLog(layout, `claude legacy cleanup failed: ${sanitizeDetail((err as Error).message)}`);
        return false;
      }
    };
    if (reuse) {
      const cleaned = cleanupLegacy();
      const pendingCleanup = cleanupManagedReleases(ctx, reuse, backlog);
      recordToolState(state, 'claude', {
        version: current.version,
        managedVersion: prev,
        managedSha256: checksum,
        reusedRelease: ownership.reusedRelease,
        createdEntry: ownership.createdEntry,
        source: SOURCE,
        pkg: null,
        lastResult: 'Reused',
        lastError: null,
        pendingCleanup,
      });
      if (!opts.scheduled)
        appendLog(layout, `claude reused: ${current.version}${cleaned ? ' (removed previous npm installation)' : ''}`);
      const detail = hadLegacy && !cleaned ? 'Previous npm installation retained' : 'Current version retained';
      return {
        tool: 'claude',
        ok: true,
        action: 'Reused',
        version: reuse,
        detail: pendingCleanup.length ? detail + ', cleanup pending' : detail,
      };
    }

    const pm = await releaseManifest(latest, pk, onRetry);
    staging = createStage(layout, '.agx-download', versionsDir);
    const stagedBin = path.join(staging, path.basename(layout.claudeVendorEntry()));
    const binName = pm.binary || (layout.platform === 'win32' ? 'claude.exe' : 'claude');
    const message = `Downloading Claude Code ${latest} (${pk})`;
    if (opts.progress) opts.progress(message);
    else if (!opts.scheduled) process.stderr.write(`${message}...\n`);
    const dl = await downloadFile(`${BASE}/${latest}/${pk}/${binName}`, stagedBin, {
      onRetry: retryNotice(adapter.title, opts, 'download'),
      expectedSize: typeof pm.size === 'number' ? pm.size : null,
      onProgress: (received, total) => opts.progress?.(message, received, total),
    });
    opts.progress?.('Verifying Claude Code');
    if (dl.sha256 !== pm.checksum) throw new Error('Binary SHA256 checksum mismatch');
    const deferred = checkBusy();
    if (deferred) return deferred;
    const placed = swapClaudeBinary(layout, stagedBin, latest, dl.sha256, ownership, sharedPackage);
    const reusedRelease = !placed && (prev !== latest || ownership.reusedRelease === true);
    if (prev && checksum && !ownership.reusedRelease) backlog.push({ version: prev, sha256: checksum });
    const pendingCleanup = cleanupManagedReleases(ctx, latest, backlog);
    const cleaned = cleanupLegacy();
    const action = usingLegacy
      ? 'Reinstalled'
      : !current.installed
        ? 'Installed'
        : current.version === latest
          ? 'Reinstalled'
          : 'Updated';
    const change =
      [
        usingLegacy && 'Migrated from npm to native release',
        cleaned && 'removed previous npm installation',
        hadLegacy && !cleaned && 'previous npm installation retained',
      ]
        .filter(Boolean)
        .join(', ') || `${current.version || 'not installed'} → ${latest}`;
    const detail = pendingCleanup.length ? change + ', cleanup pending' : change;
    recordToolState(state, 'claude', {
      version: latest,
      managedVersion: latest,
      managedSha256: dl.sha256,
      reusedRelease,
      createdEntry: reusedRelease || undefined,
      pendingCleanup,
      source: SOURCE,
      pkg: null,
      lastResult: action,
      lastError: null,
      installedAt: current.installed ? state.tools?.claude?.installedAt : nowIso(),
    });
    appendLog(layout, `claude ${action}: ${detail}`);
    return { tool: 'claude', ok: true, action, version: latest, detail };
  } catch (err) {
    if (opts.dryRun)
      return { tool: 'claude', ok: false, action: 'Blocked', detail: sanitizeDetail((err as Error).message) };
    const actual = adapter.inspect(layout, { inspectOnly: true, fallbackVersion: current.version });
    return recordInstallFailure(layout, state, 'claude', actual, err);
  } finally {
    safeRm(staging);
  }
}
