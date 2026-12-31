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
  shortOutput,
} from '../core/system.js';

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
  const candidates = EXTRA_NODE_BIN_DIRS.map(d => `${d}/node`).join(' ');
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
  return `#!/bin/sh
# managed by agx
self=$0
case "$self" in */*) ;; *) self=$(command -v -- "$self" 2>/dev/null) || exit 127 ;; esac
dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd) || exit 1
${shellNodeLookup()}
exec "$NODE" ${target}
`;
}

function buildRunUpdateScript(layout: AppLayout): string {
  return `#!/bin/sh
# managed by agx
PATH=${quotePosix(layout.binDir)}:"$HOME/.local/share/pi-node/current/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export PATH
${shellNodeLookup()}
NODE_DIR=$(dirname -- "$NODE")
case ":$PATH:" in
  *":$NODE_DIR:"*) ;;
  *) PATH="$PATH:$NODE_DIR" ;;
esac
export PATH
AGX_SCHEDULED=1
export AGX_SCHEDULED
exec "$NODE" ${quotePosix(path.join(layout.libDir, 'cli.js'))} update
`;
}

function buildPathBlock(binDir: string, kind: 'posix' | 'fish'): string {
  if (kind === 'fish') {
    const q = JSON.stringify(binDir).replace(/\$/g, '\\$');
    return `${PATH_MARKER_START}
begin
    set -l _agx_path ${q}
    for _agx_dir in $PATH
        if not contains -- "$_agx_dir" ${q} ${q}/
            set -a _agx_path "$_agx_dir"
        end
    end
    set -gx PATH $_agx_path
end
${PATH_MARKER_END}
`;
  }
  // Split on colons without word splitting or expanding wildcards in user paths.
  return `${PATH_MARKER_START}
_agx_bin=${quotePosix(binDir)}
_agx_path=$_agx_bin
_agx_rest=\${PATH:+$PATH:}
while [ -n "$_agx_rest" ]; do
  _agx_dir=\${_agx_rest%%:*}
  _agx_rest=\${_agx_rest#*:}
  if [ "\${_agx_dir%/}" != "$_agx_bin" ]; then
    _agx_path="$_agx_path:$_agx_dir"
  fi
done
export PATH="$_agx_path"
unset _agx_bin _agx_path _agx_rest _agx_dir
${PATH_MARKER_END}
`;
}

function replaceSymlink(entry: string, target: string): void {
  const tmp = `${entry}.tmp-${process.pid}-${Date.now()}`;
  fs.symlinkSync(target, tmp);
  try {
    fs.renameSync(tmp, entry);
  } catch (err) {
    fs.unlinkSync(tmp);
    throw err;
  }
}

export function createPosixShims(layout: AppLayout) {
  return {
    writeCoreLaunchers() {
      assertManagedLauncher(layout.managedBin('agx'));
      assertManagedLauncher(path.join(layout.libDir, 'run-update.sh'));
      ensureFileContent(path.join(layout.binDir, 'agx'), buildShellLauncher(null), 0o755);
      ensureFileContent(path.join(layout.libDir, 'run-update.sh'), buildRunUpdateScript(layout), 0o755);
    },
    writeToolLauncher(tool: { name: string }) {
      const file = layout.managedBin(tool.name);
      assertManagedLauncher(file);
      return ensureFileContent(file, buildShellLauncher(tool.name), 0o755);
    },
    bindNative(name: string, target: string, previous: string | undefined, commit: () => void) {
      const entry = layout.managedBin(name);
      const existing = assertManagedLauncher(entry, { isNative: true, expectedTarget: previous ?? target });
      if (isOwnedNativeSymlink(entry, target)) return commit();
      const original = existing && fs.readlinkSync(entry);
      replaceSymlink(entry, target);
      try {
        commit();
      } catch (err) {
        if (isOwnedNativeSymlink(entry, target)) {
          if (original) replaceSymlink(entry, original);
          else fs.unlinkSync(entry);
        }
        throw err;
      }
    },
  };
}

function defaultProfile(layout: AppLayout): string {
  const shell = path.basename(layout.env.SHELL || (layout.platform === 'darwin' ? 'zsh' : 'sh'));
  if (shell === 'fish') return path.join(layout.home, '.config', 'fish', 'config.fish');
  if (shell === 'zsh') return path.join(layout.home, '.zshrc');
  if (shell === 'bash') return path.join(layout.home, '.bashrc');
  return path.join(layout.home, '.profile');
}

function updatePathBlock(content: string, block: string, file: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const starts = [...content.matchAll(new RegExp(`^${PATH_MARKER_START}$`, 'gm'))];
  const ends = [...content.matchAll(new RegExp(`^${PATH_MARKER_END}$`, 'gm'))];
  const next = block.trimEnd().replace(/\n/g, eol);
  if (starts.length || ends.length) {
    if (starts.length !== 1 || ends.length !== 1 || starts[0].index >= ends[0].index) {
      throw new Error(`Ambiguous agx PATH markers in ${file}. Left intact.`);
    }
    const before = content.slice(0, starts[0].index);
    const after = content.slice(ends[0].index + PATH_MARKER_END.length);
    // A vendor installer may have appended another PATH export after our block.
    if (!/^[ \t]*[^\s#]/m.test(after)) return before + next + after;
    content = before + after.replace(/^\r?\n/, '');
  }
  const separator = !content ? '' : content.endsWith('\n') ? eol : eol + eol;
  return content + separator + next + eol;
}

export function createPosixProfile(layout: AppLayout) {
  return {
    ensurePath() {
      let changed = false;
      const preferred = defaultProfile(layout);
      for (const { file, kind } of layout.shellProfiles()) {
        const st = fs.lstatSync(file, { throwIfNoEntry: false });
        const exists = Boolean(st);
        if (!exists && file !== preferred) continue;
        if (st?.isSymbolicLink() && !fs.existsSync(file)) {
          throw new Error(`Broken profile symlink at ${file}. Fix or remove it before retrying.`);
        }
        const content = exists ? fs.readFileSync(file, 'utf8') : '';
        const next = updatePathBlock(content, buildPathBlock(layout.binDir, kind), file);
        if (next === content) continue;
        if (exists && !backupFile(file, layout.backupsDir)) {
          throw new Error(`Could not back up ${file}. Left intact.`);
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, next, { flag: exists ? 'w' : 'wx', mode: 0o600 });
        changed = true;
      }
      const dirs = layout.env.PATH ? layout.env.PATH.split(':') : [];
      layout.env.PATH = [layout.binDir, ...dirs.filter(dir => dir.replace(/\/$/, '') !== layout.binDir)].join(':');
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
  if (!cron)
    return {
      ok: false,
      type: 'none',
      action: 'Not registered',
      detail: 'Native scheduler and crontab are unavailable',
    };
  const get = spawnSync(cron, ['-l'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...cleanSecretEnv(layout.env), LC_ALL: 'C' },
  });
  if (get.error || (get.status !== 0 && !(get.status === 1 && /no crontab for/i.test(get.stderr || '')))) {
    return { ok: false, type: 'none', action: 'Failed', detail: 'Cannot safely read the existing crontab.' };
  }
  const current = get.status === 0 ? get.stdout : '';
  const cmd = quotePosix(path.join(layout.libDir, 'run-update.sh'));
  const lines = [`@reboot ${cmd} ${CRON_MARKER}`, `0 4 * * * ${cmd} ${CRON_MARKER}`];
  const entries = current.split('\n');
  if (lines.every(l => entries.includes(l)))
    return { ok: true, type: 'cron', action: 'Reused', detail: 'Update schedule already present in crontab' };
  const existing = entries.filter(l => !l.endsWith(` ${CRON_MARKER}`)).join('\n');
  const next = existing + (existing && !existing.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n';
  const r = spawnSync(cron, ['-'], { input: next, encoding: 'utf8', timeout: 10_000, env: cleanSecretEnv(layout.env) });
  if (r.error || r.status !== 0)
    return { ok: false, type: 'none', action: 'Failed', detail: shortOutput(r.stderr || 'crontab write failed') };
  return { ok: true, type: 'cron', action: 'Registered', detail: 'Registered crontab (@reboot and daily at 04:00)' };
}

export function findProcessesUsingPathLsof(dir: string, pathEnv: string = process.env.PATH || '') {
  const lsof = findExecutable('lsof', pathEnv);
  if (!lsof) return [];
  const target = path.resolve(dir);
  const args = fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ? ['+D', target] : [target];
  const r = spawnSync(lsof, ['-t', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    env: cleanSecretEnv(process.env),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (r.error || !r.stdout) return [];
  const seen = new Set<number>();
  return r.stdout.split(/\r?\n/).flatMap(line => {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || seen.has(pid)) return [];
    seen.add(pid);
    return [{ pid, exe: 'in-use' }];
  });
}
