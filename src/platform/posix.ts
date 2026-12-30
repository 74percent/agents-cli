import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, SchedulerResult } from '../core/contracts.js';
import {
  assertManagedLauncher,
  backupFile,
  cleanSecretEnv,
  ensureFileContent,
  findExecutable,
  isOwnedNativeSymlink,
  sanitizeDetail,
  shortOutput,
} from '../core/system.js';
import { appendLog } from '../core/state.js';

export const PATH_MARKER_START = '# >>> agx PATH >>>';
export const PATH_MARKER_END = '# <<< agx PATH <<<';
const CRON_MARKER = '# agx-update';

export const quotePosix = (value: string): string => `'${String(value).replace(/'/g, `'\\''`)}'`;

const EXTRA_NODE_BIN_DIRS = [
  '"$HOME/.local/share/pi-node/current/bin"',
  '"$HOME"/.nvm/versions/node/*/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
];

function shellNodeLookup(): string {
  const candidates = EXTRA_NODE_BIN_DIRS.map((d) => `${d}/node`).join(' ');
  return `is_node_supported() {
  _v=$("$1" -v 2>/dev/null) || return 1
  _v=\${_v#v}; _major=\${_v%%.*}; _rest=\${_v#*.}; _minor=\${_rest%%.*}
  case "$_major$_minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$_major" -gt 22 ] || { [ "$_major" -eq 22 ] && [ "$_minor" -ge 19 ]; }
}
NODE=$(command -v node 2>/dev/null)
[ -n "$NODE" ] && ! is_node_supported "$NODE" && NODE=""
if [ -z "$NODE" ]; then
  for c in ${candidates}; do
    [ -x "$c" ] && is_node_supported "$c" && NODE="$c" && break
  done
fi
[ -n "$NODE" ] || { echo "agx: Node.js >= 22.19.0 is required" >&2; exit 127; }`;
}

function buildShellLauncher(toolName: string | null): string {
  const target = toolName ? `"$dir/../lib/launcher.js" ${toolName} "$@"` : `"$dir/../lib/cli.js" "$@"`;
  return `#!/bin/sh\n# managed by agx\nself=$0\ncase "$self" in */*) ;; *) self=$(command -v -- "$self" 2>/dev/null) || exit 127 ;; esac\ndir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd) || exit 1\nexport AGX_HOME="$(CDPATH= cd -- "$dir/.." && pwd)"\n${shellNodeLookup()}\nexec "$NODE" ${target}\n`;
}

function buildRunUpdateScript(layout: AppLayout): string {
  return `#!/bin/sh\n# managed by agx\nexport AGX_HOME=${quotePosix(layout.managedRoot)}\nPATH=${quotePosix(layout.binDir)}:"$HOME/.local/share/pi-node/current/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"\nexport PATH\n${shellNodeLookup()}\nexport PATH="$(dirname -- "$NODE"):$PATH"\nexec "$NODE" ${quotePosix(path.join(layout.libDir, 'cli.js'))} update --scheduled\n`;
}

function buildPathBlock(binDir: string, kind: 'posix' | 'fish'): string {
  if (kind === 'fish') {
    const q = JSON.stringify(binDir);
    return `${PATH_MARKER_START}\nif not contains -- ${q} $PATH\n    set -gx PATH ${q} $PATH\nend\n${PATH_MARKER_END}\n`;
  }
  return `${PATH_MARKER_START}
_agx_bin=${quotePosix(binDir)}
_agx_old_ifs=$IFS; IFS=:; _agx_path=""
for _agx_p in $PATH; do
  [ -z "$_agx_p" ] || [ "$_agx_p" = "$_agx_bin" ] && continue
  _agx_path="\${_agx_path:+$_agx_path:}$_agx_p"
done
IFS=$_agx_old_ifs
PATH="$_agx_bin\${_agx_path:+:$_agx_path}"
export PATH
unset _agx_bin _agx_old_ifs _agx_path _agx_p
${PATH_MARKER_END}
`;
}

export function createPosixShims(layout: AppLayout) {
  return {
    writeCoreLaunchers() {
      ensureFileContent(path.join(layout.binDir, 'agx'), buildShellLauncher(null), 0o755, { backupsDir: layout.backupsDir });
      ensureFileContent(path.join(layout.libDir, 'run-update.sh'), buildRunUpdateScript(layout), 0o755, { backupsDir: layout.backupsDir });
    },
    writeToolLauncher: (tool: { name: string }) =>
      ensureFileContent(layout.managedBin(tool.name), buildShellLauncher(tool.name), 0o755, { backupsDir: layout.backupsDir }),
    bindNativeSymlink(tool: { name: string }, target: string) {
      const entry = layout.managedBin(tool.name);
      const existing = fs.lstatSync(entry, { throwIfNoEntry: false });
      if (existing) {
        if (isOwnedNativeSymlink(entry, target)) return false;
        assertManagedLauncher(entry, { isNative: true, expectedTarget: target });
      }
      const tmp = `${entry}.tmp-${process.pid}-${Date.now()}`;
      try {
        fs.rmSync(tmp, { force: true });
        fs.symlinkSync(target, tmp);
        fs.renameSync(tmp, entry);
        return true;
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        appendLog(layout, `Creating ${tool.name} launcher failed: ${sanitizeDetail((err as Error).message)}`);
        return false;
      }
    },
  };
}

export function createPosixProfile(layout: AppLayout) {
  return {
    ensurePath() {
      let changed = false;
      for (const { file, kind } of layout.shellProfiles()) {
        if (!fs.existsSync(file)) continue;
        let content: string;
        try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
        if (content.includes(PATH_MARKER_START)) continue;
        backupFile(file, layout.backupsDir);
        const sep = content.endsWith('\n') ? '\n' : '\n\n';
        fs.writeFileSync(file, `${content}${sep}${buildPathBlock(layout.binDir, kind)}`);
        changed = true;
      }
      const cur = process.env.PATH || '';
      if (!cur.split(path.delimiter).includes(layout.binDir)) process.env.PATH = `${layout.binDir}${path.delimiter}${cur}`;
      return changed;
    },
    backupShellProfiles() {
      for (const { file } of layout.shellProfiles()) {
        if (fs.existsSync(file)) backupFile(file, layout.backupsDir);
      }
    },
  };
}

export function registerCronFallback(layout: AppLayout): SchedulerResult {
  const cron = findExecutable('crontab', layout.env.PATH, layout.platform);
  if (!cron) return { ok: false, type: 'none', action: 'Not registered', detail: 'Native scheduler and crontab are unavailable' };
  const get = spawnSync(cron, ['-l'], { encoding: 'utf8', timeout: 10_000, env: { ...cleanSecretEnv(layout.env), LC_ALL: 'C' } });
  if (get.error || (get.status !== 0 && !(get.status === 1 && /no crontab for/i.test(get.stderr || '')))) {
    return { ok: false, type: 'none', action: 'Failed', detail: 'Cannot safely read the existing crontab.' };
  }
  const current = get.status === 0 ? get.stdout : '';
  const cmd = quotePosix(path.join(layout.libDir, 'run-update.sh'));
  const lines = [`@reboot ${cmd} ${CRON_MARKER}`, `0 4 * * * ${cmd} ${CRON_MARKER}`];
  const entries = current.split('\n');
  if (lines.every((l) => entries.includes(l))) return { ok: true, type: 'cron', action: 'Reused', detail: 'Update schedule already present in crontab' };
  const existing = entries.filter((l) => !l.endsWith(` ${CRON_MARKER}`)).join('\n');
  const next = existing + (existing && !existing.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n';
  const r = spawnSync(cron, ['-'], { input: next, encoding: 'utf8', timeout: 10_000, env: cleanSecretEnv(layout.env) });
  if (r.error || r.status !== 0) return { ok: false, type: 'none', action: 'Failed', detail: shortOutput(r.stderr || 'crontab write failed') };
  return { ok: true, type: 'cron', action: 'Registered', detail: 'Registered crontab (@reboot and daily at 04:00)' };
}

export function findProcessesUsingPathLsof(dir: string, pathEnv: string = process.env.PATH || '') {
  const lsof = findExecutable('lsof', pathEnv);
  if (!lsof) return [];
  const r = spawnSync(lsof, ['-t', '+D', path.resolve(dir)], {
    encoding: 'utf8', timeout: 10_000, env: cleanSecretEnv(process.env), stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.error || !r.stdout) return [];
  const seen = new Set<number>();
  return r.stdout.split(/\r?\n/).flatMap((line) => {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || seen.has(pid)) return [];
    seen.add(pid);
    return [{ pid, exe: 'in-use' }];
  });
}
