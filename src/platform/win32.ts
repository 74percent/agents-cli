import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import {
  assertManagedLauncher,
  checkLayoutDirectory,
  cleanSecretEnv,
  ensureFileContent,
  findExecutable,
  isOwnedWindowsLauncher,
  NoSecureStoreError,
  nowIso,
  pathKey,
  pruneBackupsForPrefix,
  sanitizeDetail,
  shortOutput,
  writeFileAtomic,
} from '../core/system.js';
import { appendLog } from '../core/state.js';

const TASK_NAME = 'AgxUpdate';
const psQ = (v: string) => `'${String(v).replace(/'/g, "''")}'`;
const findPs = (pathEnv?: string) =>
  findExecutable('powershell.exe', pathEnv, 'win32') || findExecutable('pwsh.exe', pathEnv, 'win32');
const UTF8_PREAMBLE =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$OutputEncoding=[Text.UTF8Encoding]::new($false);';
const runPs = (ps: string, script: string, input?: string, timeout = 20_000) =>
  spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', `${UTF8_PREAMBLE}${script}`], {
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 10 * 1024 * 1024,
    env: cleanSecretEnv(process.env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
const DPAPI_SETUP = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; ";
const DPAPI_PROTECT = '[Security.Cryptography.ProtectedData]::Protect($bytes,$null,"CurrentUser")';
const DPAPI_UNPROTECT = '[Security.Cryptography.ProtectedData]::Unprotect($blob,$null,"CurrentUser")';
const cmdShim = (tool: string | null, scheduled = false) =>
  `@ECHO off
REM managed by agx
SETLOCAL
${scheduled ? 'SET "PATH=%~dp0..\\bin;%LOCALAPPDATA%\\pi-node\\current;%ProgramFiles%\\nodejs;%PATH%"\n' : ''}SET "AGX_NODE=node"
where /Q node 2>NUL || (
  IF EXIST "%LOCALAPPDATA%\\pi-node\\current\\node.exe" (SET "AGX_NODE=%LOCALAPPDATA%\\pi-node\\current\\node.exe") ^
  ELSE IF EXIST "%ProgramFiles%\\nodejs\\node.exe" (SET "AGX_NODE=%ProgramFiles%\\nodejs\\node.exe") ^
  ELSE (ECHO agx: Node.js ^>= 22.19.0 is required 1>&2 & EXIT /B 127)
)
"%AGX_NODE%" ${scheduled ? '"%~dp0cli.js" update --scheduled' : tool ? `"%~dp0..\\lib\\launcher.js" ${tool} %*` : '"%~dp0..\\lib\\cli.js" %*'}
EXIT /B %ERRORLEVEL%
`.replace(/\n/g, '\r\n');

const ps1Shim = (tool: string | null) => `# managed by agx
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = @((Join-Path $env:LOCALAPPDATA 'pi-node\\current\\node.exe'), (Join-Path $env:ProgramFiles 'nodejs\\node.exe')) | Where-Object { Test-Path $_ } | Select-Object -First 1 }
if (-not $node) { [Console]::Error.WriteLine('agx: Node.js >= 22.19.0 is required'); exit 127 }
$target = Join-Path $PSScriptRoot ${tool ? `'..\\lib\\launcher.js'` : `'..\\lib\\cli.js'`}
$prefix = ${tool ? `@('${tool}')` : `@()`}
if ($MyInvocation.ExpectingInput) { $input | & $node $target @prefix @args } else { & $node $target @prefix @args }
exit $LASTEXITCODE
`;

const normalizeWinPath = (p: string): string => {
  const slashes = p.replace(/\//g, '\\');
  return path.win32.normalize(slashes).replace(/\\+$/, '').toLowerCase();
};

/** Parse a Windows command line following CommandLineToArgvW rules (apostrophes are literal). */
function splitWinArgs(commandLine: string): string[] {
  const args: string[] = [];
  let i = 0;
  const n = commandLine.length;
  while (i < n) {
    while (i < n && (commandLine[i] === ' ' || commandLine[i] === '\t')) i++;
    if (i >= n) break;
    let arg = '';
    let inQuotes = false;
    while (i < n) {
      const ch = commandLine[i];
      if (ch === '\\') {
        let bs = 0;
        while (i < n && commandLine[i] === '\\') {
          bs++;
          i++;
        }
        if (i < n && commandLine[i] === '"') {
          arg += '\\'.repeat(Math.floor(bs / 2));
          if (bs % 2 === 1) {
            arg += '"';
            i++;
          } else {
            inQuotes = !inQuotes;
            i++;
          }
        } else {
          arg += '\\'.repeat(bs);
        }
        continue;
      }
      if (ch === '"') {
        if (inQuotes && i + 1 < n && commandLine[i + 1] === '"') {
          arg += '"';
          i += 2;
          continue;
        }
        inQuotes = !inQuotes;
        i++;
        continue;
      }
      if (!inQuotes && (ch === ' ' || ch === '\t')) break;
      arg += ch;
      i++;
    }
    args.push(arg);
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
    const slashes = candidate.replace(/\//g, '\\');
    if (!path.win32.isAbsolute(slashes)) return false;
    const n = normalizeWinPath(slashes);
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

export function prependWindowsPath(current: string, bin: string): string {
  const key = pathKey(bin, 'win32');
  // Keep quoting, empty entries and embedded semicolons in unrelated directories.
  const entries = current ? current.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/) : [];
  const matches = (dir: string) => Boolean(dir.trim()) && pathKey(dir, 'win32') === key;
  const entry = entries.length && matches(entries[0]) ? entries[0] : bin.includes(';') ? `"${bin}"` : bin;
  return [entry, ...entries.filter(dir => !matches(dir))].join(';');
}

export function createWin32Platform(layout: AppLayout): PlatformDriver {
  let dpapiReady: boolean | undefined;
  const dpapiOk = (): boolean => {
    const ps = findPs(layout.env.PATH);
    if (!ps) return false;
    if (dpapiReady !== undefined) return dpapiReady;
    const r = runPs(
      ps,
      DPAPI_SETUP + `$bytes=[byte[]]@(42); $blob=${DPAPI_PROTECT}; [Console]::Write((${DPAPI_UNPROTECT})[0])`,
      undefined,
      10_000,
    );
    return (dpapiReady = !r.error && r.status === 0 && r.stdout.trim() === '42');
  };
  const dpapiFile = (id: string) => {
    const file = layout.credentialFile(id);
    checkLayoutDirectory(layout, layout.credsDir);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw new Error('Expected a regular DPAPI credential file.');
    return file;
  };
  const dpapiTransform = (script: string, input: string, trimOutput: boolean): string => {
    const ps = findPs(layout.env.PATH);
    if (!ps) throw new NoSecureStoreError('Windows DPAPI requires PowerShell.');
    const r = runPs(ps, DPAPI_SETUP + '$inputText=[Console]::In.ReadToEnd(); ' + script, input);
    const out = trimOutput ? (r.stdout || '').trim() : r.stdout || '';
    if (r.error || r.status !== 0 || !out)
      throw new Error('Windows DPAPI failed. Check the Windows account and PowerShell access.');
    return out;
  };

  const backupUserPath = (value: string) => {
    try {
      fs.mkdirSync(layout.backupsDir, { recursive: true });
      fs.writeFileSync(path.join(layout.backupsDir, `win32-user-path.bak-${Date.now()}`), value, 'utf8');
      pruneBackupsForPrefix(layout.backupsDir, 'win32-user-path');
    } catch {
      throw new Error('Could not back up the Windows user PATH. Left it unchanged.');
    }
  };

  return {
    name: 'win32',
    capabilities: { manage: true, credentials: true, schedule: true, nativeBash: false },
    credentials: {
      status: () =>
        dpapiOk()
          ? { available: true, backend: 'windows-dpapi', detail: `Using Windows DPAPI (${layout.credentialFile()})` }
          : { available: false, backend: null, detail: 'Windows DPAPI is unavailable. Refusing plaintext storage.' },
      displayLocation: (id = 'deepseek') => layout.credentialFile(id),
      read(id = 'deepseek') {
        const file = dpapiFile(id);
        if (!fs.existsSync(file)) return null;
        const input = fs.readFileSync(file).toString('base64');
        const key = dpapiTransform(
          `$blob=[Convert]::FromBase64String($inputText.Trim()); [Console]::Write([Text.Encoding]::UTF8.GetString(${DPAPI_UNPROTECT}))`,
          input,
          false,
        );
        return { backend: 'windows-dpapi', key };
      },
      save(key, id = 'deepseek') {
        const file = dpapiFile(id);
        if (!dpapiOk()) throw new NoSecureStoreError(this.status().detail);
        const output = dpapiTransform(
          `$bytes=[Text.Encoding]::UTF8.GetBytes($inputText); [Console]::Write([Convert]::ToBase64String(${DPAPI_PROTECT}))`,
          key,
          true,
        );
        const blob = Buffer.from(output, 'base64');
        if (!blob.length || blob.toString('base64') !== output) throw new Error('Invalid Windows DPAPI response.');
        fs.mkdirSync(layout.credsDir, { recursive: true, mode: 0o700 });
        writeFileAtomic(file, blob, 0o600);
        return { backend: 'windows-dpapi' };
      },
      remove(id = 'deepseek') {
        const file = dpapiFile(id);
        if (!fs.existsSync(file)) return false;
        fs.unlinkSync(file);
        return true;
      },
    },
    processes: {
      findUsingPath(dir) {
        const ps = findPs(layout.env.PATH);
        if (!ps) return [];
        const r = runPs(
          ps,
          `Get-CimInstance Win32_Process -EA SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { [PSCustomObject]@{ pid = $_.ProcessId; exe = $_.ExecutablePath; commandLine = $_.CommandLine } } | ConvertTo-Json -Compress`,
          undefined,
          15_000,
        );
        if (r.error || !r.stdout?.trim()) return [];
        let parsed: Array<{ pid?: number; exe?: string | null; commandLine?: string | null }>;
        try {
          const raw = JSON.parse(r.stdout.trim()) as unknown;
          parsed = Array.isArray(raw)
            ? raw
            : [raw as { pid?: number; exe?: string | null; commandLine?: string | null }];
        } catch {
          return [];
        }
        return parsed.flatMap(proc => {
          const pid = Number(proc.pid);
          if (!Number.isInteger(pid) || pid <= 0) return [];
          return matchesWindowsProcessPath(proc, dir) ? [{ pid, exe: proc.exe || 'unknown' }] : [];
        });
      },
    },
    shims: {
      writeCoreLaunchers() {
        for (const file of [...layout.managedBinVariants('agx'), path.join(layout.libDir, 'run-update.cmd')]) {
          assertManagedLauncher(file);
        }
        ensureFileContent(path.join(layout.binDir, 'agx.cmd'), cmdShim(null), 0o644);
        ensureFileContent(path.join(layout.binDir, 'agx.ps1'), ps1Shim(null), 0o644);
        ensureFileContent(path.join(layout.libDir, 'run-update.cmd'), cmdShim(null, true), 0o644);
      },
      writeToolLauncher(tool) {
        for (const file of layout.managedBinVariants(tool.name)) assertManagedLauncher(file);
        const c1 = ensureFileContent(path.join(layout.binDir, `${tool.name}.cmd`), cmdShim(tool.name), 0o644);
        const c2 = ensureFileContent(path.join(layout.binDir, `${tool.name}.ps1`), ps1Shim(tool.name), 0o644);
        return c1 || c2;
      },
      bindNative(name, target, _previous, commit) {
        const [cmd, ps1] = layout.managedBinVariants(name);
        const files: Array<[string, string]> = [
          [cmd, `@ECHO off\nREM managed by agx\n"${target}" %*\nEXIT /B %ERRORLEVEL%\n`],
          [
            ps1,
            `# managed by agx\n$t=${psQ(target)}\nif ($MyInvocation.ExpectingInput) { $input | & $t @args } else { & $t @args }\nexit $LASTEXITCODE\n`,
          ],
        ];
        for (const [file] of files) assertManagedLauncher(file);
        const undo: Array<() => void> = [];
        try {
          for (const [file, content] of files) {
            const old = assertManagedLauncher(file) && fs.readFileSync(file);
            if (!ensureFileContent(file, content, 0o644)) continue;
            undo.push(() => {
              if (!isOwnedWindowsLauncher(file) || fs.readFileSync(file, 'utf8') !== content) return;
              if (old) writeFileAtomic(file, old);
              else fs.unlinkSync(file);
            });
          }
          commit();
        } catch (err) {
          const rollbackErrors: string[] = [];
          for (const restore of undo.reverse()) {
            try {
              restore();
            } catch (re) {
              rollbackErrors.push((re as Error).message);
            }
          }
          if (rollbackErrors.length) {
            throw new Error(`${(err as Error).message} (rollback failed: ${rollbackErrors.join('; ')})`);
          }
          throw err;
        }
      },
    },
    profile: {
      ensurePath() {
        const ps = findPs(layout.env.PATH);
        if (!ps) throw new Error('PowerShell is required to configure the Windows user PATH.');
        const get = runPs(ps, "[Environment]::GetEnvironmentVariable('Path', 'User')");
        if (get.error || get.status !== 0) throw new Error('Could not read the Windows user PATH.');
        const cur = (get.stdout || '').replace(/[\r\n]+$/, '');
        const next = prependWindowsPath(cur, layout.binDir);
        if (next !== cur) {
          backupUserPath(cur + '\n');
          const set = runPs(ps, `[Environment]::SetEnvironmentVariable('Path', ${psQ(next)}, 'User')`);
          if (set.error || set.status !== 0) throw new Error('Could not update the Windows user PATH.');
        }
        layout.env.PATH = prependWindowsPath(layout.env.PATH || '', layout.binDir);
        return next !== cur;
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
        const r = runPs(
          ps,
          `
$ErrorActionPreference='Stop'
$a=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/d /c "'+${psQ(path.join(layout.libDir, 'run-update.cmd'))}+'"')
$t1=New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$t2=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Hours ${hours})
$s=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName ${psQ(TASK_NAME)} -Action $a -Trigger @($t1,$t2) -Settings $s -Force | Out-Null
`,
          undefined,
          25_000,
        );
        if (r.error || r.status !== 0) {
          const detail = shortOutput(r.stderr || r.stdout) || 'Register-ScheduledTask failed';
          appendLog(layout, `Windows Scheduled Task registration failed: ${sanitizeDetail(detail)}`);
          return { ok: false, type: 'none', action: 'Failed', detail, updatedAt: nowIso() };
        }
        appendLog(layout, `Windows Scheduled Task registered: ${TASK_NAME}`);
        return {
          ok: true,
          type: 'schtasks',
          unit: TASK_NAME,
          action: 'Registered/updated',
          detail: `Check at logon and every ${hours} hours (Task Scheduler)`,
          updatedAt: nowIso(),
        };
      },
    },
  };
}
