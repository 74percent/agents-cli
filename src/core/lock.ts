import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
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
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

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
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function kernelLockKey(lockDir: string): string {
  const norm = fs.realpathSync(lockDir);
  const canonical = process.platform === 'win32' ? norm.toLowerCase() : norm;
  return `agx-lock-${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`;
}

function tryAcquireNetMutex(address: net.ListenOptions): Promise<(() => Promise<void>) | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.destroy());
    let settled = false;
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') return resolve(null);
      reject(err);
    });
    const onListening = () => {
      if (settled) {
        server.close();
        return;
      }
      settled = true;
      let closed = false;
      resolve(
        () =>
          new Promise<void>(done => {
            if (closed) return done();
            closed = true;
            server.close(() => done());
          }),
      );
    };
    server.listen(address, onListening);
  });
}

function tryAcquireLockfMutex(lockFile: string): Promise<(() => Promise<void>) | null | 'unavailable'> {
  return new Promise(resolve => {
    const child = spawn(
      '/usr/bin/lockf',
      ['-s', '-k', '-t', '0', lockFile, '/bin/sh', '-c', 'printf locked; cat >/dev/null'],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    let settled = false;
    let output = '';
    const finish = (val: (() => Promise<void>) | null | 'unavailable') => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    child.stdin.on('error', () => {
      /* ignore EPIPE on close */
    });
    child.once('error', () => finish('unavailable'));
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.includes('locked')) {
        let released = false;
        finish(
          () =>
            new Promise<void>(done => {
              if (released) return done();
              released = true;
              const timer = setTimeout(() => {
                try {
                  child.kill('SIGKILL');
                } catch {
                  /* ignore */
                }
                done();
              }, 2000);
              timer.unref?.();
              child.once('exit', () => {
                clearTimeout(timer);
                done();
              });
              try {
                child.stdin.end();
              } catch {
                /* ignore */
              }
              try {
                child.kill('SIGTERM');
              } catch {
                /* ignore */
              }
            }),
        );
      }
    });
    child.once('exit', () => finish(null));
  });
}

async function tryAcquireKernelMutex(layout: AppLayout): Promise<(() => Promise<void>) | null | 'unavailable'> {
  if (process.platform === 'win32') {
    return tryAcquireNetMutex({ path: `\\\\.\\pipe\\${kernelLockKey(layout.lockDir)}` });
  }
  if (process.platform === 'linux') {
    try {
      return await tryAcquireNetMutex({ path: `\0${kernelLockKey(layout.lockDir)}` });
    } catch {
      return 'unavailable';
    }
  }
  if (process.platform === 'darwin') {
    if (fs.existsSync('/usr/bin/lockf')) {
      return tryAcquireLockfMutex(path.join(layout.lockDir, 'update.kernel.lock'));
    }
    // macOS installations without lockf can still serialize crash recovery.
    // A port collision only defers the update. Never probe a different port.
    const port = 49152 + (parseInt(kernelLockKey(layout.lockDir).slice(-4), 16) % 16384);
    return tryAcquireNetMutex({ host: '127.0.0.1', port, exclusive: true });
  }
  return 'unavailable';
}

export async function acquireLock(
  layout: AppLayout,
  { waitMs = 30_000, staleMs = DEFAULT_STALE_MS } = {},
): Promise<() => Promise<void>> {
  ensureRootDirs(layout);
  const lockEntry = path.join(layout.lockDir, 'update.lock.d');
  const legacyReclaim = path.join(layout.lockDir, 'update.reclaim.d');
  const ownerFile = path.join(lockEntry, 'owner.json');
  const legacyFile = path.join(layout.lockDir, 'update.lock');
  const nonce = crypto.randomBytes(16).toString('hex');
  const start = Date.now();

  while (true) {
    const releaseKernel = await tryAcquireKernelMutex(layout);
    if (releaseKernel === null) {
      if (Date.now() - start >= waitMs) throw new LockBusyError();
      await sleep(30);
      continue;
    }

    const usingKernel = releaseKernel !== 'unavailable';
    const releaseKernelSafe = usingKernel ? releaseKernel : async () => {};

    try {
      // Without a kernel mutex we can still create a fresh lock atomically,
      // but no observation of a stale path is safe enough to evict its owner.
      for (const [entry, ownerPath] of [
        [legacyFile, legacyFile],
        [lockEntry, ownerFile],
      ]) {
        const st = fs.lstatSync(entry, { throwIfNoEntry: false });
        if (!st) continue;
        const owner = readOwner(ownerPath);
        const alive = owner ? pidAlive(owner.pid) : Date.now() - st.mtimeMs <= staleMs;
        if (alive || !usingKernel) throw new LockBusyError();
        fs.rmSync(entry, { recursive: entry === lockEntry, force: true });
      }
      if (usingKernel && fs.lstatSync(legacyReclaim, { throwIfNoEntry: false })) {
        safeRm(legacyReclaim);
      }

      fs.mkdirSync(lockEntry, { mode: 0o700 });
      try {
        fs.writeFileSync(
          ownerFile,
          JSON.stringify({ pid: process.pid, nonce, startedAt: Date.now(), createdAt: nowIso() }),
          { mode: 0o600 },
        );
      } catch (writeErr) {
        safeRm(lockEntry);
        throw writeErr;
      }

      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          if (readOwner(ownerFile)?.nonce === nonce) safeRm(lockEntry);
        } finally {
          await releaseKernelSafe();
        }
      };
    } catch (err) {
      await releaseKernelSafe();
      if (!(err instanceof LockBusyError) && (err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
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
    await release();
  }
}
