import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import { cleanSecretEnv, ensureFileContent, findExecutable, nowIso, sanitizeDetail } from '../core/system.js';
import { appendLog } from '../core/state.js';
import { createPosixProfile, createPosixShims, findProcessesUsingPathLsof, registerCronFallback } from './posix.js';

const LABEL = 'com.agx.update';
const xml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function createDarwinPlatform(layout: AppLayout): PlatformDriver {
  return {
    name: 'darwin',
    capabilities: { manage: true, schedule: true, nativeBash: true },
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
