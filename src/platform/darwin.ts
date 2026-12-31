import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import {
  cleanSecretEnv,
  ensureFileContent,
  findExecutable,
  NoSecureStoreError,
  nowIso,
  sanitizeDetail,
  shortOutput,
} from '../core/system.js';
import { appendLog } from '../core/state.js';
import { createPosixProfile, createPosixShims, findProcessesUsingPathLsof, registerCronFallback } from './posix.js';

const SERVICE = 'agx';
const LABEL = 'com.agx.update';
const xml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const q = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function createDarwinPlatform(layout: AppLayout): PlatformDriver {
  const secBin = () =>
    fs.existsSync('/usr/bin/security') ? '/usr/bin/security' : findExecutable('security', layout.env.PATH, 'darwin');
  const sec = (bin: string, args: string[], input?: string) =>
    spawnSync(bin, args, {
      input,
      encoding: 'utf8',
      timeout: 15_000,
      env: cleanSecretEnv(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  return {
    name: 'darwin',
    capabilities: { manage: true, credentials: true, schedule: true, nativeBash: true },
    credentials: {
      status: () =>
        secBin()
          ? { available: true, backend: 'macos-keychain', detail: `Using macOS Keychain (service=${SERVICE})` }
          : { available: false, backend: null, detail: 'macOS Keychain (/usr/bin/security) is unavailable' },
      displayLocation: (id = 'deepseek') => `macOS Keychain(service=${SERVICE}, account=${id}-api-key)`,
      read(id = 'deepseek') {
        const bin = secBin();
        if (!bin) return null;
        const r = sec(bin, ['find-generic-password', '-s', SERVICE, '-a', `${id}-api-key`, '-w']);
        if (r.status === 44) return null;
        if (r.error || r.status !== 0)
          throw Object.assign(new Error(shortOutput(r.stderr) || 'Keychain lookup failed'), {
            code: 'CRED_READ_FAILED',
          });
        const v = (r.stdout || '').trim();
        return v ? { key: v, backend: 'macos-keychain' } : null;
      },
      save(key, id = 'deepseek') {
        if (/[\r\n]/.test(key) || /[\r\n]/.test(id)) {
          throw new Error('Credential value must not contain newline characters');
        }
        const bin = secBin();
        if (!bin) throw new NoSecureStoreError(this.status().detail);
        const r = sec(
          bin,
          ['-i'],
          `add-generic-password -U -s ${q(SERVICE)} -a ${q(`${id}-api-key`)} -l ${q(`agx ${id} API Key`)} -w ${q(key)}\n`,
        );
        if (r.error || r.status !== 0) throw new Error(shortOutput(r.stderr) || 'Keychain save failed');
        return { backend: 'macos-keychain' };
      },
      remove(id = 'deepseek') {
        const bin = secBin();
        if (!bin) throw new Error('macOS Keychain (/usr/bin/security) is unavailable');
        const r = sec(bin, ['delete-generic-password', '-s', SERVICE, '-a', `${id}-api-key`]);
        if (r.status === 44) return false;
        if (r.error || r.status !== 0) {
          throw new Error(shortOutput(r.stderr) || `macOS Keychain delete failed (exit ${r.status ?? r.signal})`);
        }
        return true;
      },
    },
    processes: { findUsingPath: dir => findProcessesUsingPathLsof(dir, layout.env.PATH) },
    shims: createPosixShims(layout),
    profile: createPosixProfile(layout),
    scheduler: {
      register(intervalHours = 24) {
        const plist = path.join(layout.launchAgentsDir(), `${LABEL}.plist`);
        const runUpdate = path.join(layout.libDir, 'run-update.sh');
        const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(LABEL)}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(runUpdate)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${Math.max(3600, Math.round(intervalHours * 3600))}</integer>
  <key>StandardOutPath</key><string>${xml(path.join(layout.logsDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(layout.logsDir, 'launchd.err.log'))}</string>
</dict></plist>
`;
        let changed = false;
        try {
          fs.mkdirSync(layout.launchAgentsDir(), { recursive: true });
          fs.mkdirSync(layout.logsDir, { recursive: true, mode: 0o700 });
          changed = ensureFileContent(plist, content, 0o644);
        } catch (err) {
          appendLog(layout, `Writing launchd plist failed: ${sanitizeDetail((err as Error).message)}`);
          return registerCronFallback(layout);
        }
        const launchctl = findExecutable('launchctl', layout.env.PATH, 'darwin');
        if (!launchctl) return registerCronFallback(layout);
        const run = (args: string[]) =>
          spawnSync(launchctl, args, { env: cleanSecretEnv(layout.env), encoding: 'utf8', timeout: 15_000 });
        const uid = typeof process.getuid === 'function' ? process.getuid() : null;
        if (uid !== null) {
          const domain = `gui/${uid}`;
          if (changed) run(['bootout', `${domain}/${LABEL}`]);
          if (run(['print', `${domain}/${LABEL}`]).status !== 0 || changed) {
            const boot = run(['bootstrap', domain, plist]);
            if (boot.error || boot.status !== 0) return { ...registerCronFallback(layout), updatedAt: nowIso() };
          }
        } else {
          if (changed) run(['unload', plist]);
          const load = run(['load', '-w', plist]);
          if (load.error || load.status !== 0) return { ...registerCronFallback(layout), updatedAt: nowIso() };
        }
        const action = changed ? 'Registered/updated' : 'Reused';
        appendLog(layout, `launchd agent ${action}: ${LABEL}`);
        return {
          ok: true,
          type: 'launchd',
          unit: `${LABEL}.plist`,
          action,
          detail: `Check on login and every ${intervalHours} hours (launchd)`,
          updatedAt: nowIso(),
        };
      },
    },
  };
}
