import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import { cleanSecretEnv, ensureFileContent, findExecutable, nowIso, safeRm, sanitizeDetail, shortOutput } from '../core/system.js';
import { appendLog } from '../core/state.js';
import { createPosixProfile, createPosixShims, registerCronFallback } from './posix.js';

export class NoSecureStoreError extends Error {
  constructor(message?: string) {
    super(message || 'No secure credential store available');
    this.name = 'NoSecureStoreError';
  }
}

const SERVICE = 'agx';
const runTool = (cmd: string, args: string[], opts: { input?: string; timeout?: number } = {}) =>
  spawnSync(cmd, args, {
    input: opts.input, encoding: 'utf8', timeout: opts.timeout ?? 15_000,
    maxBuffer: 10 * 1024 * 1024, env: cleanSecretEnv(process.env), stdio: ['pipe', 'pipe', 'pipe'],
  });

export function createLinuxPlatform(layout: AppLayout): PlatformDriver {
  let cachedSecret: boolean | undefined;
  let cachedSystemd: boolean | undefined;

  const secretOk = (): boolean => {
    if (cachedSecret !== undefined) return cachedSecret;
    const bin = findExecutable('secret-tool', layout.env.PATH, 'linux');
    if (!bin) return (cachedSecret = false);
    const r = runTool(bin, ['lookup', 'service', 'agx-probe', 'key', 'probe'], { timeout: 5000 });
    const err = (r.stderr || '').toLowerCase();
    const disconnected = err.includes('dbus') || err.includes('cannot autolaunch') || (err.includes('no such file') && err.includes('bus'));
    return (cachedSecret = !r.error && !disconnected && (r.status === 0 || r.status === 1));
  };

  const systemdOk = (): boolean => {
    if (cachedSystemd !== undefined) return cachedSystemd;
    const bin = findExecutable('systemd-creds', layout.env.PATH, 'linux');
    if (!bin) return (cachedSystemd = false);
    const enc = runTool(bin, ['encrypt', '--user', '--with-key=auto', '--name=agx-probe', '-', '-'], { input: 'probe', timeout: 10_000 });
    if (enc.error || enc.status !== 0 || !enc.stdout) return (cachedSystemd = false);
    const dec = runTool(bin, ['decrypt', '--user', '--name=agx-probe', '-', '-'], { input: enc.stdout, timeout: 10_000 });
    return (cachedSystemd = !dec.error && dec.status === 0 && (dec.stdout || '').trim() === 'probe');
  };

  return {
    name: 'linux',
    capabilities: { manage: true, credentials: true, schedule: true, nativeBash: true },
    credentials: {
      status() {
        if (secretOk()) return { available: true, backend: 'secret-tool', detail: 'Using Secret Service (secret-tool)' };
        if (systemdOk()) return { available: true, backend: 'systemd-creds', detail: `Using systemd-creds (${layout.credentialFile()})` };
        return { available: false, backend: null, detail: 'Neither secret-tool nor systemd-creds is available. Refusing plaintext storage' };
      },
      displayLocation(providerId = 'deepseek') {
        const s = this.status();
        return s.backend === 'secret-tool' ? `Secret Service(service=${SERVICE}, key=${providerId}-api-key)`
          : s.backend === 'systemd-creds' ? layout.credentialFile(providerId) : 'Unavailable';
      },
      read(providerId = 'deepseek') {
        let lastError: string | null = null;
        if (secretOk()) {
          const r = runTool(findExecutable('secret-tool', layout.env.PATH, 'linux')!, ['lookup', 'service', SERVICE, 'key', `${providerId}-api-key`], { timeout: 10_000 });
          if (!r.error && r.status === 0 && r.stdout.trim()) return { key: r.stdout.trim(), backend: 'secret-tool' };
          if (r.error || (r.status ?? 0) > 1) lastError = 'Secret Service lookup failed';
        }
        const file = layout.credentialFile(providerId);
        if (fs.existsSync(file)) {
          const bin = findExecutable('systemd-creds', layout.env.PATH, 'linux');
          if (bin) {
            const tryDecrypt = (name: string) => runTool(bin, ['decrypt', '--user', `--name=${name}`, file, '-']);
            let r = tryDecrypt(`agx-${providerId}`);
            let fromLegacy = false;
            if (r.error || r.status !== 0) {
              const legacy = tryDecrypt(`agents-${providerId}`);
              if (!legacy.error && legacy.status === 0) {
                r = legacy;
                fromLegacy = true;
              }
            }
            if (!r.error && r.status === 0) {
              const v = (r.stdout || '').replace(/[\r\n]+$/, '');
              if (v) {
                if (fromLegacy) {
                  // Best-effort migration to the new credential name; keep original on failure.
                  try {
                    const enc = runTool(bin, ['encrypt', '--user', '--with-key=auto', `--name=agx-${providerId}`, '-', '-'], { input: v });
                    if (!enc.error && enc.status === 0 && enc.stdout) {
                      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
                      try {
                        fs.writeFileSync(tmp, enc.stdout, { mode: 0o600 });
                        fs.chmodSync(tmp, 0o600);
                        fs.renameSync(tmp, file);
                        fs.chmodSync(file, 0o600);
                      } catch {
                        safeRm(tmp);
                      }
                    }
                  } catch { /* keep original file intact */ }
                }
                return { key: v, backend: 'systemd-creds' };
              }
            }
          }
          lastError = `Unable to decrypt the stored ${providerId} key`;
        }
        if (lastError) throw Object.assign(new Error(lastError), { code: 'CRED_READ_FAILED' });
        return null;
      },
      save(key, providerId = 'deepseek') {
        if (secretOk()) {
          const r = runTool(findExecutable('secret-tool', layout.env.PATH, 'linux')!, ['store', `--label=agx ${providerId} API Key`, 'service', SERVICE, 'key', `${providerId}-api-key`], { input: key });
          if (r.error || r.status !== 0) throw new Error('Secret Service save failed');
          return { backend: 'secret-tool' };
        }
        if (systemdOk()) {
          fs.mkdirSync(layout.credsDir, { recursive: true, mode: 0o700 });
          try { fs.chmodSync(layout.credsDir, 0o700); } catch { /* ignore */ }
          const enc = runTool(findExecutable('systemd-creds', layout.env.PATH, 'linux')!, ['encrypt', '--user', '--with-key=auto', `--name=agx-${providerId}`, '-', '-'], { input: key });
          if (enc.error || enc.status !== 0 || !enc.stdout) throw new Error('systemd-creds encryption failed');
          const target = layout.credentialFile(providerId);
          const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
          try {
            fs.writeFileSync(tmp, enc.stdout, { mode: 0o600 });
            fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, target);
            fs.chmodSync(target, 0o600);
          } catch (err) {
            safeRm(tmp);
            throw err;
          }
          return { backend: 'systemd-creds' };
        }
        throw new NoSecureStoreError(this.status().detail);
      },
      remove(providerId = 'deepseek') {
        let cleared = false;
        if (secretOk()) {
          const r = runTool(findExecutable('secret-tool', layout.env.PATH, 'linux')!, ['clear', 'service', SERVICE, 'key', `${providerId}-api-key`], { timeout: 10_000 });
          if (!r.error && r.status === 0) cleared = true;
        }
        const file = layout.credentialFile(providerId);
        if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); cleared = true; }
        return cleared;
      },
    },
    processes: {
      findUsingPath(dir) {
        const target = path.resolve(dir);
        const inside = (p: string | null) => Boolean(p && (path.resolve(p) === target || path.resolve(p).startsWith(target + path.sep)));
        let pids: string[] = [];
        try { pids = fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x)); } catch { return []; }
        const hits: Array<{ pid: number; exe: string }> = [];
        for (const pid of pids) {
          if (Number(pid) === process.pid) continue;
          let exe: string | null = null;
          let cwd: string | null = null;
          let args: string[] = [];
          try { exe = fs.readlinkSync(`/proc/${pid}/exe`); } catch { /* ignore */ }
          try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* ignore */ }
          try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { /* ignore */ }
          const argHit = args.some((a) => !a.startsWith('-') && inside(path.isAbsolute(a) ? a : cwd ? path.join(cwd, a) : null));
          if (inside(exe) || inside(cwd) || argHit) hits.push({ pid: Number(pid), exe: exe || args[0] || 'unknown' });
        }
        return hits;
      },
    },
    shims: createPosixShims(layout),
    profile: createPosixProfile(layout),
    scheduler: {
      register(intervalHours = 24) {
        const unitDir = layout.systemdUserDir();
        const runUpdate = path.join(layout.libDir, 'run-update.sh');
        const svc = `[Unit]\nDescription=agx managed auto-update\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=oneshot\nExecStart="${runUpdate}"\nNice=10\n`;
        const tmr = `[Unit]\nDescription=Check and update managed CLIs every ${intervalHours} hours\n\n[Timer]\nOnStartupSec=2min\nOnUnitActiveSec=${intervalHours}h\nAccuracySec=1min\nRandomizedDelaySec=5min\nUnit=agx-update.service\n\n[Install]\nWantedBy=timers.target\n`;
        let changed = false;
        let ready = false;
        try {
          fs.mkdirSync(unitDir, { recursive: true });
          changed = ensureFileContent(path.join(unitDir, 'agx-update.service'), svc, 0o644) || changed;
          changed = ensureFileContent(path.join(unitDir, 'agx-update.timer'), tmr, 0o644) || changed;
          ready = true;
        } catch (err) {
          appendLog(layout, `Writing systemd user units failed: ${sanitizeDetail((err as Error).message)}`);
        }
        const systemctl = ready ? findExecutable('systemctl', layout.env.PATH, 'linux') : null;
        if (!systemctl) return registerCronFallback(layout);
        const run = (args: string[]) => spawnSync(systemctl, args, { env: cleanSecretEnv(layout.env), encoding: 'utf8', timeout: 30_000 });
        let detail = '';
        let ok = true;
        const step = (args: string[], label: string) => {
          const r = run(args);
          if (r.error || r.status !== 0) { ok = false; detail = shortOutput(r.stderr || r.stdout) || label; }
        };
        step(['--user', 'daemon-reload'], 'daemon-reload failed');
        if (ok) {
          const enabled = run(['--user', 'is-enabled', 'agx-update.timer']);
          const active = run(['--user', 'is-active', 'agx-update.timer']);
          if (enabled.status !== 0 || enabled.stdout.trim() !== 'enabled') step(['--user', 'enable', '--now', 'agx-update.timer'], 'enable failed');
          else if (active.status !== 0 || active.stdout.trim() !== 'active') step(['--user', 'start', 'agx-update.timer'], 'start failed');
          else if (changed) step(['--user', 'restart', 'agx-update.timer'], 'restart failed');
        }
        if (!ok) {
          const fb = registerCronFallback(layout);
          appendLog(layout, `Update task: ${fb.detail} (${detail})`);
          return { ...fb, detail: `${fb.detail} (systemd unavailable: ${detail})`, updatedAt: nowIso() };
        }
        const action = changed ? 'Registered/updated' : 'Reused';
        appendLog(layout, `systemd user timer ${action}: agx-update.timer`);
        return { ok: true, type: 'systemd', unit: 'agx-update.timer', service: 'agx-update.service', action, detail: `Check after login and every ${intervalHours} hours`, updatedAt: nowIso() };
      },
    },
  };
}
