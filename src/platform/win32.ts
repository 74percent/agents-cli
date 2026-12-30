import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import {
  assertManagedLauncher,
  cleanSecretEnv,
  ensureFileContent,
  findExecutable,
  isOwnedWindowsLauncher,
  nowIso,
  pruneBackupsForPrefix,
  sanitizeDetail,
  shortOutput,
} from '../core/system.js';
import { appendLog } from '../core/state.js';
import { NoSecureStoreError } from './linux.js';

const TASK_NAME = 'AgxUpdate';
const psQ = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const findPs = (pathEnv?: string) =>
  findExecutable('powershell.exe', pathEnv, 'win32') || findExecutable('pwsh.exe', pathEnv, 'win32');
const runPs = (ps: string, script: string, input?: string, timeout = 20_000) =>
  spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input, encoding: 'utf8', timeout, maxBuffer: 10 * 1024 * 1024,
    env: cleanSecretEnv(process.env), stdio: ['pipe', 'pipe', 'pipe'],
  });

const cmdShim = (tool: string | null) => `@ECHO off
REM managed by agx
SETLOCAL
FOR %%I IN ("%~dp0..") DO SET "AGX_HOME=%%~fI"
SET "AGX_NODE=node"
where /Q node 2>NUL || (
  IF EXIST "%LOCALAPPDATA%\\pi-node\\current\\node.exe" (SET "AGX_NODE=%LOCALAPPDATA%\\pi-node\\current\\node.exe") ^
  ELSE IF EXIST "%ProgramFiles%\\nodejs\\node.exe" (SET "AGX_NODE=%ProgramFiles%\\nodejs\\node.exe") ^
  ELSE (ECHO agx: Node.js ^>= 22.19.0 is required 1>&2 & EXIT /B 127)
)
"%AGX_NODE%" ${tool ? `"%~dp0..\\lib\\launcher.js" ${tool} %*` : `"%~dp0..\\lib\\cli.js" %*`}
EXIT /B %ERRORLEVEL%
`;

const ps1Shim = (tool: string | null) => `# managed by agx
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = @((Join-Path $env:LOCALAPPDATA 'pi-node\\current\\node.exe'), (Join-Path $env:ProgramFiles 'nodejs\\node.exe')) | Where-Object { Test-Path $_ } | Select-Object -First 1 }
if (-not $node) { [Console]::Error.WriteLine('agx: Node.js >= 22.19.0 is required'); exit 127 }
$target = Join-Path $PSScriptRoot ${tool ? `'..\\lib\\launcher.js'` : `'..\\lib\\cli.js'`}
$prefix = ${tool ? `@('${tool}')` : `@()`}
$previousRoot = $env:AGX_HOME
try {
  $env:AGX_HOME = Split-Path -Parent $PSScriptRoot
  if ($MyInvocation.ExpectingInput) { $input | & $node $target @prefix @args } else { & $node $target @prefix @args }
  $statusCode = $LASTEXITCODE
} finally {
  $env:AGX_HOME = $previousRoot
}
exit $statusCode
`;

const normalizeWinPath = (p: string): string =>
  p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

const stripOuterQuotes = (v: string): string =>
  (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))))
    ? v.slice(1, -1)
    : v;

function splitWinArgs(commandLine: string): string[] {
  const args: string[] = [];
  const re = /(?:[^\s"']|"(?:\\"|[^"])*"|'[^']*')+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(commandLine)) !== null) {
    args.push(m[0]);
  }
  return args;
}

export function matchesWindowsProcessPath(
  proc: { exe?: string | null; commandLine?: string | null },
  targetDir: string,
): boolean {
  const target = normalizeWinPath(path.win32.resolve(targetDir));
  const targetSep = target + '\\';
  const inside = (candidate: string) => {
    const n = normalizeWinPath(stripOuterQuotes(candidate).replace(/\\"/g, '"'));
    return n === target || n.startsWith(targetSep);
  };
  if (proc.exe && inside(proc.exe)) return true;
  if (proc.commandLine) {
    for (const arg of splitWinArgs(proc.commandLine)) {
      if (inside(arg)) return true;
      const eq = arg.indexOf('=');
      if (eq > 0 && inside(arg.slice(eq + 1))) return true;
    }
  }
  return false;
}

export function createWin32Platform(layout: AppLayout): PlatformDriver {
  let cachedDpapi: boolean | undefined;
  const dpapiOk = (): boolean => {
    if (cachedDpapi !== undefined) return cachedDpapi;
    const ps = findPs(layout.env.PATH);
    if (!ps) return (cachedDpapi = false);
    const r = runPs(ps, `Add-Type -AssemblyName System.Security | Out-Null; $b=[Text.Encoding]::UTF8.GetBytes('p'); $e=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($e,$null,'CurrentUser'))`, undefined, 10_000);
    return (cachedDpapi = !r.error && r.status === 0 && (r.stdout || '').trim() === 'p');
  };

  const backupUserPath = (value: string) => {
    try {
      fs.mkdirSync(layout.backupsDir, { recursive: true });
      fs.writeFileSync(path.join(layout.backupsDir, `win32-user-path.bak-${Date.now()}`), value, 'utf8');
      pruneBackupsForPrefix(layout.backupsDir, 'win32-user-path');
    } catch { /* ignore */ }
  };

  return {
    name: 'win32',
    capabilities: { manage: true, credentials: true, schedule: true, nativeBash: false },
    credentials: {
      status: () => dpapiOk()
        ? { available: true, backend: 'windows-dpapi', detail: `Using Windows DPAPI (${layout.credentialFile()})` }
        : { available: false, backend: null, detail: 'Windows DPAPI is unavailable. Refusing plaintext storage' },
      displayLocation: (id = 'deepseek') => layout.credentialFile(id),
      read(id = 'deepseek') {
        const file = layout.credentialFile(id);
        if (!fs.existsSync(file)) return null;
        const ps = findPs(layout.env.PATH);
        if (!ps) throw Object.assign(new Error('PowerShell is unavailable to decrypt DPAPI credential'), { code: 'CRED_READ_FAILED' });
        const r = runPs(ps, `Add-Type -AssemblyName System.Security | Out-Null; $e=[IO.File]::ReadAllBytes(${psQ(file)}); [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($e,$null,'CurrentUser'))`, undefined, 15_000);
        if (r.error || r.status !== 0) throw Object.assign(new Error(`Unable to decrypt the stored ${id} key`), { code: 'CRED_READ_FAILED' });
        const v = (r.stdout || '').replace(/[\r\n]+$/, '');
        return v ? { key: v, backend: 'windows-dpapi' } : null;
      },
      save(key, id = 'deepseek') {
        if (!dpapiOk()) throw new NoSecureStoreError(this.status().detail);
        const ps = findPs(layout.env.PATH)!;
        fs.mkdirSync(layout.credsDir, { recursive: true });
        const target = layout.credentialFile(id);
        const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
        const r = runPs(ps, `Add-Type -AssemblyName System.Security | Out-Null; $s=[Console]::In.ReadToEnd().TrimEnd([char]13,[char]10); $e=[Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,'CurrentUser'); [IO.File]::WriteAllBytes(${psQ(tmp)},$e)`, key, 15_000);
        if (r.error || r.status !== 0 || !fs.existsSync(tmp)) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
          throw new Error(shortOutput(r.stderr) || 'DPAPI encryption failed');
        }
        fs.renameSync(tmp, target);
        return { backend: 'windows-dpapi' };
      },
      remove(id = 'deepseek') {
        const file = layout.credentialFile(id);
        if (!fs.existsSync(file)) return false;
        fs.rmSync(file, { force: true });
        return true;
      },
    },
    processes: {
      findUsingPath(dir) {
        const ps = findPs(layout.env.PATH);
        if (!ps) return [];
        const r = runPs(ps, `Get-CimInstance Win32_Process -EA SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { [PSCustomObject]@{ pid = $_.ProcessId; exe = $_.ExecutablePath; commandLine = $_.CommandLine } } | ConvertTo-Json -Compress`, undefined, 15_000);
        if (r.error || !r.stdout?.trim()) return [];
        let parsed: Array<{ pid?: number; exe?: string | null; commandLine?: string | null }>;
        try {
          const raw = JSON.parse(r.stdout.trim()) as unknown;
          parsed = Array.isArray(raw) ? raw : [raw as { pid?: number; exe?: string | null; commandLine?: string | null }];
        } catch {
          return [];
        }
        return parsed.flatMap((proc) => {
          const pid = Number(proc.pid);
          if (!Number.isInteger(pid) || pid <= 0) return [];
          return matchesWindowsProcessPath(proc, dir) ? [{ pid, exe: proc.exe || 'unknown' }] : [];
        });
      },
    },
    shims: {
      writeCoreLaunchers() {
        ensureFileContent(path.join(layout.binDir, 'agx.cmd'), cmdShim(null), 0o644, { backupsDir: layout.backupsDir });
        ensureFileContent(path.join(layout.binDir, 'agx.ps1'), ps1Shim(null), 0o644, { backupsDir: layout.backupsDir });
        ensureFileContent(path.join(layout.libDir, 'run-update.cmd'), `@ECHO off\nREM managed by agx\nSETLOCAL\nFOR %%I IN ("%~dp0..") DO SET "AGX_HOME=%%~fI"\nSET "PATH=${layout.binDir};%LOCALAPPDATA%\\pi-node\\current;%ProgramFiles%\\nodejs;%PATH%"\nSET "AGX_NODE=node"\nwhere /Q node 2>NUL || (\n  IF EXIST "%LOCALAPPDATA%\\pi-node\\current\\node.exe" (SET "AGX_NODE=%LOCALAPPDATA%\\pi-node\\current\\node.exe") ^\n  ELSE IF EXIST "%ProgramFiles%\\nodejs\\node.exe" (SET "AGX_NODE=%ProgramFiles%\\nodejs\\node.exe") ^\n  ELSE (ECHO agx: Node.js ^>= 22.19.0 is required 1>&2 & EXIT /B 127)\n)\n"%AGX_NODE%" "${path.join(layout.libDir, 'cli.js')}" update --scheduled\nEXIT /B %ERRORLEVEL%\n`, 0o644, { backupsDir: layout.backupsDir });
      },
      writeToolLauncher(tool) {
        const c1 = ensureFileContent(path.join(layout.binDir, `${tool.name}.cmd`), cmdShim(tool.name), 0o644, { backupsDir: layout.backupsDir });
        const c2 = ensureFileContent(path.join(layout.binDir, `${tool.name}.ps1`), ps1Shim(tool.name), 0o644, { backupsDir: layout.backupsDir });
        return c1 || c2;
      },
      bindNativeSymlink(tool, target) {
        const cmdEntry = path.join(layout.binDir, `${tool.name}.cmd`);
        const ps1Entry = path.join(layout.binDir, `${tool.name}.ps1`);
        for (const e of [cmdEntry, ps1Entry]) {
          if (fs.lstatSync(e, { throwIfNoEntry: false }) && !isOwnedWindowsLauncher(e)) assertManagedLauncher(e);
        }
        const c1 = ensureFileContent(cmdEntry, `@ECHO off\nREM managed by agx\n"${target}" %*\nEXIT /B %ERRORLEVEL%\n`, 0o644, { backupsDir: layout.backupsDir });
        const c2 = ensureFileContent(ps1Entry, `# managed by agx\n$t=${psQ(target)}\nif ($MyInvocation.ExpectingInput) { $input | & $t @args } else { & $t @args }\nexit $LASTEXITCODE\n`, 0o644, { backupsDir: layout.backupsDir });
        return c1 || c2;
      },
    },
    profile: {
      ensurePath() {
        const ps = findPs(layout.env.PATH);
        if (!ps) return false;
        const get = runPs(ps, "[Environment]::GetEnvironmentVariable('Path', 'User')");
        if (get.error || get.status !== 0) return false;
        const cur = (get.stdout || '').replace(/[\r\n]+$/, '');
        const parts = cur.split(';').map((p) => p.trim()).filter(Boolean);
        const norm = (p: string) => path.resolve(p).toLowerCase();
        if (parts.some((p) => norm(p) === norm(layout.binDir))) {
          if (!(process.env.PATH || '').split(';').some((p) => p && norm(p) === norm(layout.binDir))) {
            process.env.PATH = `${layout.binDir};${process.env.PATH || ''}`;
          }
          return false;
        }
        backupUserPath(cur + '\n');
        const set = runPs(ps, `[Environment]::SetEnvironmentVariable('Path', ${psQ([layout.binDir, ...parts].join(';'))}, 'User')`);
        if (set.error || set.status !== 0) return false;
        process.env.PATH = `${layout.binDir};${process.env.PATH || ''}`;
        return true;
      },
      backupShellProfiles() {
        const ps = findPs(layout.env.PATH);
        if (!ps) return;
        const get = runPs(ps, "[Environment]::GetEnvironmentVariable('Path', 'User')");
        if (!get.error && get.status === 0) backupUserPath(get.stdout || '');
      },
    },
    scheduler: {
      register(intervalHours = 24) {
        const ps = findPs(layout.env.PATH);
        if (!ps) return { ok: false, type: 'none', action: 'Not registered', detail: 'PowerShell is unavailable' };
        const hours = Math.max(1, Math.round(intervalHours));
        const r = runPs(ps, `$ErrorActionPreference='Stop'; $a=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "'+${psQ(path.join(layout.libDir, 'run-update.cmd'))}+'"'); $t1=New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME; $t2=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Hours ${hours}); $s=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries; Register-ScheduledTask -TaskName ${psQ(TASK_NAME)} -Action $a -Trigger @($t1,$t2) -Settings $s -Force | Out-Null`, undefined, 25_000);
        if (r.error || r.status !== 0) {
          const detail = shortOutput(r.stderr || r.stdout) || 'Register-ScheduledTask failed';
          appendLog(layout, `Windows Scheduled Task registration failed: ${sanitizeDetail(detail)}`);
          return { ok: false, type: 'none', action: 'Failed', detail, updatedAt: nowIso() };
        }
        appendLog(layout, `Windows Scheduled Task registered: ${TASK_NAME}`);
        return { ok: true, type: 'schtasks', unit: TASK_NAME, action: 'Registered/updated', detail: `Check at logon and every ${hours} hours (Task Scheduler)`, updatedAt: nowIso() };
      },
    },
  };
}
