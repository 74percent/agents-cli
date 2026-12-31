import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, CredentialStatus, PlatformDriver } from '../core/contracts.js';
import { checkLayoutDirectory, cleanSecretEnv, ensureFileContent, findExecutable, NoSecureStoreError, nowIso, safeRm, sanitizeDetail, shortOutput } from '../core/system.js';
import { appendLog } from '../core/state.js';
import { createPosixProfile, createPosixShims, registerCronFallback } from './posix.js';

type ServiceStatus = CredentialStatus & { blocked?: boolean };

const unavailableService = (detail: string, blocked = false): ServiceStatus =>
  ({ available: false, backend: null, detail, blocked });

/** Inspect the collection itself. A missing probe item also returns exit 1 on a locked keyring. */
function detectSecretService(layout: AppLayout): ServiceStatus {
  const find = (name: string) => findExecutable(name, layout.env.PATH, 'linux');
  if (!find('secret-tool')) return unavailableService('Install libsecret-tools and unlock a Secret Service keyring.');
  const bus = find('busctl');
  const gdbus = bus ? null : find('gdbus');
  const tool = bus || gdbus;
  if (!tool) return unavailableService('Install busctl or gdbus to check the Secret Service keyring.');
  const service = 'org.freedesktop.secrets';
  const base = '/org/freedesktop/secrets';
  const query = (args: string[]) => {
    const r = spawnSync(tool, args, {
      env: cleanSecretEnv(layout.env), timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return !r.error && r.status === 0 ? r.stdout.trim() : '';
  };
  const alias = query(bus
    ? ['--user', 'call', service, base, 'org.freedesktop.Secret.Service', 'ReadAlias', 's', 'default']
    : ['call', '--session', '--dest', service, '--object-path', base, '--method', 'org.freedesktop.Secret.Service.ReadAlias', 'default']);
  const collection = alias.match(/['"](\/org\/freedesktop\/secrets\/collection\/[\w/]+)['"]/)?.[1];
  if (!collection) return unavailableService('No default Secret Service keyring is accessible. Check the user D-Bus session and default keyring.');
  if (collection === base + '/collection/session') return unavailableService('The default Secret Service keyring is temporary. Select a persistent keyring.');
  const status = query(bus
    ? ['--user', 'get-property', service, collection, 'org.freedesktop.Secret.Collection', 'Locked']
    : ['call', '--session', '--dest', service, '--object-path', collection, '--method', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Secret.Collection', 'Locked']);
  if (status === 'b true' || status === '(<true>,)') return unavailableService('Secret Service keyring is locked. Unlock it before retrying.', true);
  if (status !== 'b false' && status !== '(<false>,)') return unavailableService('Cannot determine whether the Secret Service keyring is unlocked.', true);
  return { available: true, backend: 'secret-tool', detail: 'Using Secret Service (secret-tool)' };
}

const SERVICE = 'agx';
const runTool = (cmd: string, args: string[], opts: { input?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(cmd, args, {
    input: opts.input, encoding: 'utf8', timeout: opts.timeout ?? 15_000,
    maxBuffer: 10 * 1024 * 1024, env: cleanSecretEnv(opts.env ?? process.env), stdio: ['pipe', 'pipe', 'pipe'],
  });

export function createLinuxPlatform(layout: AppLayout): PlatformDriver {
  const find = (name: string) => findExecutable(name, layout.env.PATH, 'linux');
  const keyringMarker = (id: string) => path.join(layout.credsDir, `${id}.keyring`);
  const secretTool = (args: string[], input?: string) =>
    runTool(find('secret-tool')!, args, { input, env: layout.env, timeout: input ? 15_000 : 10_000 });
  let cachedSystemd: boolean | undefined;
  const systemdOk = (): boolean => {
    if (cachedSystemd !== undefined) return cachedSystemd;
    const bin = findExecutable('systemd-creds', layout.env.PATH, 'linux');
    if (!bin) return (cachedSystemd = false);
    const enc = runTool(bin, ['encrypt', '--user', '--with-key=auto', '--name=agx-probe', '-', '-'], { input: 'probe', timeout: 10_000 });
    if (enc.error || enc.status !== 0 || !enc.stdout) return (cachedSystemd = false);
    const dec = runTool(bin, ['decrypt', '--user', '--name=agx-probe', '-', '-'], { input: enc.stdout, timeout: 10_000 });
    return (cachedSystemd = !dec.error && dec.status === 0 && (dec.stdout || '').trim() === 'probe');
  };

  const hasFile = (file: string) => {
    checkLayoutDirectory(layout, layout.credsDir);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error('Expected a regular credential file.');
    return Boolean(st);
  };

  // A saved keyring item has no local ciphertext. Remember its backend across D-Bus outages.
  function keyring(id: string) {
    const service = detectSecretService(layout);
    if (!service.available && hasFile(keyringMarker(id))) return { ...service, blocked: true };
    return service;
  }

  // Existing credentials keep their backend across logins and changes to PATH.
  function selectStore(id: string): CredentialStatus {
    const file = layout.credentialFile(id);
    const systemd = { available: true, backend: 'systemd-creds', detail: `Using systemd-creds (${file})` };
    if (hasFile(file)) return systemdOk() ? systemd
      : { available: false, backend: null, detail: 'Stored credentials require working systemd-creds --user support.' };
    const service = keyring(id);
    if (service.available || service.blocked) return service;
    if (systemdOk()) return systemd;
    return { available: false, backend: null, detail: `${service.detail} systemd-creds --user is unavailable. Refusing plaintext storage.` };
  }

  const credLockFile = (providerId: string): string => {
    fs.mkdirSync(layout.lockDir, { recursive: true, mode: 0o700 });
    return path.join(layout.lockDir, `cred-${providerId}.lock`);
  };
  // BusyBox lacks flock -w. runTool bounds the blocking wait on all Linux builds.
  const flockBin = () => findExecutable('flock', layout.env.PATH, 'linux');

  return {
    name: 'linux',
    capabilities: { manage: true, credentials: true, schedule: true, nativeBash: true },
    credentials: {
      status: () => selectStore('deepseek'),
      displayLocation(providerId = 'deepseek') {
        const s = selectStore(providerId);
        return s.backend === 'secret-tool' ? `Secret Service(service=${SERVICE}, key=${providerId}-api-key)`
          : s.backend === 'systemd-creds' ? layout.credentialFile(providerId) : 'Unavailable';
      },
      read(providerId = 'deepseek', opts = {}) {
        const file = layout.credentialFile(providerId);
        let lastError: string | null = null;
        if (!hasFile(file)) {
          const service = keyring(providerId);
          if (service.available) {
            const r = secretTool(['lookup', 'service', SERVICE, 'key', `${providerId}-api-key`]);
            if (!r.error && r.status === 0 && r.stdout.trim()) return { key: r.stdout.trim(), backend: 'secret-tool' };
            if (r.error || r.status !== 1 || r.stderr.trim()) lastError = 'Secret Service lookup failed';
          } else if (service.blocked) {
            lastError = service.detail;
          }
        }
        if (fs.existsSync(file)) {
          const bin = findExecutable('systemd-creds', layout.env.PATH, 'linux');
          if (bin) {
            let origBytes: Buffer | null = null;
            if (opts.migrate) {
              try { origBytes = fs.readFileSync(file); } catch { origBytes = null; }
            }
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
                if (fromLegacy && opts.migrate && origBytes) {
                  // Only migrate under flock after confirming the file bytes are unchanged,
                  // so a concurrent remove or save can never be overwritten or resurrected.
                  const flock = flockBin();
                  if (flock) {
                    const enc = runTool(bin, ['encrypt', '--user', '--with-key=auto', `--name=agx-${providerId}`, '-', '-'], { input: v });
                    if (!enc.error && enc.status === 0 && enc.stdout) {
                      const stamp = `${process.pid}-${Date.now()}`;
                      const expectedTmp = `${file}.expected-${stamp}`;
                      const newTmp = `${file}.tmp-${stamp}`;
                      try {
                        fs.writeFileSync(expectedTmp, origBytes, { mode: 0o600 });
                        fs.writeFileSync(newTmp, enc.stdout, { mode: 0o600 });
                        fs.chmodSync(newTmp, 0o600);
                        runTool(flock, [credLockFile(providerId), 'sh', '-c', 'if [ -f "$1" ] && cmp -s "$1" "$2"; then mv -f "$3" "$1" && chmod 600 "$1"; fi', '_', file, expectedTmp, newTmp]);
                      } catch {
                        /* keep original or newer file intact */
                      } finally {
                        safeRm(expectedTmp);
                        safeRm(newTmp);
                      }
                    }
                  }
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
        const store = selectStore(providerId);
        if (!store.available) throw new NoSecureStoreError(store.detail);
        if (store.backend === 'secret-tool') {
          const marker = keyringMarker(providerId);
          const existing = hasFile(marker);
          if (!existing) {
            fs.mkdirSync(layout.credsDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(marker, '', { mode: 0o600 });
          }
          const r = secretTool(['store', `--label=agx ${providerId} API Key`, 'service', SERVICE, 'key', `${providerId}-api-key`], key);
          if (r.error || r.status !== 0) {
            if (!existing) fs.unlinkSync(marker);
            throw new Error('Secret Service save failed');
          }
          return { backend: 'secret-tool' };
        }
        if (store.backend === 'systemd-creds') {
          fs.mkdirSync(layout.credsDir, { recursive: true, mode: 0o700 });
          try { fs.chmodSync(layout.credsDir, 0o700); } catch { /* ignore */ }
          const enc = runTool(findExecutable('systemd-creds', layout.env.PATH, 'linux')!, ['encrypt', '--user', '--with-key=auto', `--name=agx-${providerId}`, '-', '-'], { input: key });
          if (enc.error || enc.status !== 0 || !enc.stdout) throw new Error('systemd-creds encryption failed');
          const target = layout.credentialFile(providerId);
          const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
          const flock = flockBin();
          try {
            if (flock) {
              const r = runTool(flock, [credLockFile(providerId), 'sh', '-c', 'umask 077 && cat > "$1" && chmod 600 "$1" && mv -f "$1" "$2" && chmod 600 "$2"', '_', tmp, target], { input: enc.stdout });
              if (r.error || r.status !== 0) throw new Error(shortOutput(r.stderr) || 'Failed to save credential under lock');
            } else {
              fs.writeFileSync(tmp, enc.stdout, { mode: 0o600 });
              fs.chmodSync(tmp, 0o600);
              fs.renameSync(tmp, target);
              fs.chmodSync(target, 0o600);
            }
          } finally {
            safeRm(tmp);
          }
          return { backend: 'systemd-creds' };
        }
        throw new NoSecureStoreError(this.status().detail);
      },
      remove(providerId = 'deepseek') {
        let cleared = false;
        const file = layout.credentialFile(providerId);
        if (!hasFile(file)) {
          const store = selectStore(providerId);
          if (!store.available) throw new NoSecureStoreError(store.detail);
          if (store.backend !== 'secret-tool') return false;
          const r = secretTool(['clear', 'service', SERVICE, 'key', `${providerId}-api-key`]);
          // secret-tool exits 1 without diagnostics when no item matches.
          if (r.error || (r.status !== 0 && (r.status !== 1 || r.stderr?.trim()))) {
            throw new Error(shortOutput(r.stderr) || 'Secret Service removal failed');
          }
          const marker = keyringMarker(providerId);
          if (hasFile(marker)) fs.unlinkSync(marker);
          return r.status === 0;
        }
        const flock = flockBin();
        if (flock) {
          const r = runTool(flock, [credLockFile(providerId), 'sh', '-c', 'if [ -e "$1" ] || [ -L "$1" ]; then rm -f "$1" || exit 1; else exit 10; fi', '_', file]);
          if (r.status === 0) cleared = true;
          else if (r.error || r.status !== 10) throw new Error(shortOutput(r.stderr) || 'Failed to remove credential under lock');
        } else if (fs.existsSync(file)) {
          fs.rmSync(file, { force: true });
          cleared = true;
        }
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
