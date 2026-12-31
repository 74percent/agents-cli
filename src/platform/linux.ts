import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import {
  cleanSecretEnv,
  ensureFileContent,
  findExecutable,
  nowIso,
  sanitizeDetail,
  shortOutput,
} from '../core/system.js';
import { appendLog } from '../core/state.js';
import { createPosixProfile, createPosixShims, registerCronFallback } from './posix.js';

export function createLinuxPlatform(layout: AppLayout): PlatformDriver {
  return {
    name: 'linux',
    capabilities: { manage: true, schedule: true, nativeBash: true },
    processes: {
      findUsingPath(dir) {
        const target = path.resolve(dir);
        const inside = (p: string | null) =>
          Boolean(p && (path.resolve(p) === target || path.resolve(p).startsWith(target + path.sep)));
        let pids: string[] = [];
        try {
          pids = fs.readdirSync('/proc').filter(x => /^\d+$/.test(x));
        } catch {
          return [];
        }
        const hits: Array<{ pid: number; exe: string }> = [];
        for (const pid of pids) {
          if (Number(pid) === process.pid) continue;
          let exe: string | null = null;
          let cwd: string | null = null;
          let args: string[] = [];
          try {
            exe = fs.readlinkSync(`/proc/${pid}/exe`);
          } catch {
            /* ignore */
          }
          try {
            cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
          } catch {
            /* ignore */
          }
          try {
            args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
          } catch {
            /* ignore */
          }
          const argHit = args.some(
            a => !a.startsWith('-') && inside(path.isAbsolute(a) ? a : cwd ? path.join(cwd, a) : null),
          );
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
        const svc = `[Unit]
Description=agx managed auto-update
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart="${runUpdate}"
Nice=10
`;
        const tmr = `[Unit]
Description=Check and update managed CLIs every ${intervalHours} hours

[Timer]
OnStartupSec=2min
OnUnitActiveSec=${intervalHours}h
AccuracySec=1min
RandomizedDelaySec=5min
Unit=agx-update.service

[Install]
WantedBy=timers.target
`;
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
        const run = (args: string[]) =>
          spawnSync(systemctl, args, { env: cleanSecretEnv(layout.env), encoding: 'utf8', timeout: 30_000 });
        let detail = '';
        let ok = true;
        const step = (args: string[], label: string) => {
          const r = run(args);
          if (r.error || r.status !== 0) {
            ok = false;
            detail = shortOutput(r.stderr || r.stdout) || label;
          }
        };
        step(['--user', 'daemon-reload'], 'daemon-reload failed');
        if (ok) {
          const enabled = run(['--user', 'is-enabled', 'agx-update.timer']);
          const active = run(['--user', 'is-active', 'agx-update.timer']);
          if (enabled.status !== 0 || enabled.stdout.trim() !== 'enabled')
            step(['--user', 'enable', '--now', 'agx-update.timer'], 'enable failed');
          else if (active.status !== 0 || active.stdout.trim() !== 'active')
            step(['--user', 'start', 'agx-update.timer'], 'start failed');
          else if (changed) step(['--user', 'restart', 'agx-update.timer'], 'restart failed');
        }
        if (!ok) {
          const fb = registerCronFallback(layout);
          appendLog(layout, `Update task: ${fb.detail} (${detail})`);
          return { ...fb, detail: `${fb.detail} (systemd unavailable: ${detail})`, updatedAt: nowIso() };
        }
        const action = changed ? 'Registered/updated' : 'Reused';
        appendLog(layout, `systemd user timer ${action}: agx-update.timer`);
        return {
          ok: true,
          type: 'systemd',
          unit: 'agx-update.timer',
          service: 'agx-update.service',
          action,
          detail: `Check after login and every ${intervalHours} hours`,
          updatedAt: nowIso(),
        };
      },
    },
  };
}
