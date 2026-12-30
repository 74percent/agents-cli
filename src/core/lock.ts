import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppLayout } from './contracts.js';
import { nowIso, safeRm } from './system.js';
import { ensureRootDirs } from './state.js';

export class LockBusyError extends Error {
  constructor() {
    super('Another agx update is running');
    this.name = 'LockBusyError';
  }
}

const DEFAULT_STALE_MS = 60_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function pidAlive(pid: number | undefined): boolean {
  if (!pid || typeof pid !== 'number' || Number.isNaN(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function readOwner(file: string): { pid: number; nonce?: string } | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function tryAcquireReclaimMutex(reclaimDir: string, staleMs: number): (() => void) | null {
  const st = fs.lstatSync(reclaimDir, { throwIfNoEntry: false });
  if (st && Date.now() - st.mtimeMs > staleMs) {
    safeRm(reclaimDir);
  }
  try {
    fs.mkdirSync(reclaimDir, { mode: 0o700 });
    return () => safeRm(reclaimDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return null;
    throw err;
  }
}

export async function acquireLock(
  layout: AppLayout,
  { waitMs = 30_000, staleMs = DEFAULT_STALE_MS } = {},
): Promise<() => void> {
  ensureRootDirs(layout);
  const lockEntry = path.join(layout.lockDir, 'update.lock.d');
  const reclaimEntry = path.join(layout.lockDir, 'update.reclaim.d');
  const ownerFile = path.join(lockEntry, 'owner.json');
  const legacyFile = path.join(layout.lockDir, 'update.lock');
  const nonce = crypto.randomBytes(16).toString('hex');
  const start = Date.now();

  while (true) {
    const legacySt = fs.lstatSync(legacyFile, { throwIfNoEntry: false });
    if (legacySt) {
      const legacyOwner = readOwner(legacyFile);
      const dead = legacyOwner ? !pidAlive(legacyOwner.pid) : Date.now() - legacySt.mtimeMs > staleMs;
      if (!dead) {
        if (Date.now() - start >= waitMs) throw new LockBusyError();
        await sleep(50);
        continue;
      }
      const releaseReclaim = tryAcquireReclaimMutex(reclaimEntry, staleMs);
      if (releaseReclaim) {
        try {
          const curSt = fs.lstatSync(legacyFile, { throwIfNoEntry: false });
          if (curSt) {
            const curOwner = readOwner(legacyFile);
            const stillDead = curOwner ? !pidAlive(curOwner.pid) : Date.now() - curSt.mtimeMs > staleMs;
            if (stillDead) safeRm(legacyFile);
          }
        } finally {
          releaseReclaim();
        }
      } else {
        if (Date.now() - start >= waitMs) throw new LockBusyError();
        await sleep(25);
        continue;
      }
    }

    try {
      fs.mkdirSync(lockEntry, { mode: 0o700 });
      try {
        fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, nonce, startedAt: Date.now(), createdAt: nowIso() }), { mode: 0o600 });
      } catch (writeErr) {
        safeRm(lockEntry);
        throw writeErr;
      }
      return () => {
        if (readOwner(ownerFile)?.nonce === nonce) safeRm(lockEntry);
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      // Serialize stale-lock inspection and eviction so two reclaimers can never
      // rename away a freshly acquired lock from a third contender.
      const releaseReclaim = tryAcquireReclaimMutex(reclaimEntry, staleMs);
      if (releaseReclaim) {
        let reclaimed = false;
        try {
          const st = fs.lstatSync(lockEntry, { throwIfNoEntry: false });
          if (!st) {
            reclaimed = true;
          } else {
            const owner = readOwner(ownerFile);
            const stale = owner ? !pidAlive(owner.pid) : Date.now() - st.mtimeMs > staleMs;
            if (stale) {
              const tombstone = `${lockEntry}.stale-${process.pid}-${Date.now()}-${nonce.slice(0, 6)}`;
              try {
                fs.renameSync(lockEntry, tombstone);
                safeRm(tombstone);
                reclaimed = true;
              } catch { /* vanished */ }
            }
          }
        } finally {
          releaseReclaim();
        }
        if (reclaimed) continue;
      }
      if (Date.now() - start >= waitMs) throw new LockBusyError();
      await sleep(50);
    }
  }
}

export async function withLock<T>(
  layout: AppLayout,
  opts: { waitMs?: number; staleMs?: number },
  fn: () => Promise<T> | T,
): Promise<T> {
  const release = await acquireLock(layout, opts);
  try {
    return await fn();
  } finally {
    release();
  }
}
