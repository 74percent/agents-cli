# Real-machine test plan

This plan validates agx on real macOS, Ubuntu and Windows systems using short,
repeatable checks. Fresh installs from a completely empty environment are not
part of this simplified real-machine plan; deployment is covered by
`tests/deploy.mjs`. Edge cases such as concurrency, lock recovery, corrupt
state, Unicode paths, download retries and failure injection are covered by
unit tests.

## Scope and environments

| Platform | Environment | Package manager tested |
| --- | --- | --- |
| macOS | Apple Silicon only, latest stable release | Homebrew casks and formulae |
| Linux | Ubuntu LTS 22.04 or newer, regular user (native or WSL2) | apt / dpkg |
| Windows | Windows 11 current release, regular user | winget |

- Use one Node.js version `>= 22.19.0` per machine. A Node 22/26 matrix is
  covered by unit tests and CI.
- Record OS version and architecture, Node/npm versions, npm global prefix,
  and installed Homebrew/apt/winget packages.
- Do not create snapshots or extra users for every case. Remove tool
  installations and re-download as needed. Never modify tool configuration,
  session or credential files.

## About `dpkg-query`

`dpkg-query` is the Debian/Ubuntu command for querying installed `.deb`
packages. `dpkg-query -S <file>` reports which package owns a file.
agx uses it to detect apt-owned old CLI binaries and then runs
`apt-get remove -y <package>`. Ubuntu repositories usually do not package
these agent CLIs, so apt testing uses a real package if available, otherwise
a local `.deb` fixture that provides `/usr/bin/<tool>`.

## Fast reset between cases

Remove program installations and agx state only.

### Preserve

- `~/.codex/` (settings, sessions, `auth.json`)
- `~/.claude/` and `~/.claude.json`
- `~/.pi/`
- OpenCode configuration and data directories
- `~/.gemini/` (agy settings and sessions)
- User project directories

### Reset

| Source | Action |
| --- | --- |
| agx | Delete `~/.agx`; ensure `~/.agx/bin` is not first on the current shell PATH (start a new terminal or run `hash -r`). |
| npm | `npm uninstall -g <package>` or remove the package from its prefix. |
| macOS Homebrew | `brew uninstall --cask <name>` or `brew uninstall --formula <name>`. |
| Ubuntu apt | `sudo apt-get remove -y <package>`. |
| Windows winget | `winget uninstall --id <id> --exact`. |
| Official installers | Remove official default layouts such as `~/.local/bin/{agy,claude}`, `~/.local/share/claude/versions`, `~/.pi/agent/install`, `~/.opencode/bin`, and agy's `%LOCALAPPDATA%` directories. |

Before each case record which tools exist, their versions and paths, and
whether `~/.agx` exists.

## B. Existing npm global copies (all platforms)

The same rule applies under and outside the user home.

- **B1 Old copy**: install an older version with
  `npm install -g <package>@<older-version>`. `agx init` or
  `agx install <tool>` reports an upgrade and upgrades the copy with npm; it is
  never uninstalled.
- **B2 Current copy**: install the current version and run `agx init`. agx
  reports no upgrade and leaves the copy unchanged.
- **B3 External prefix**: repeat B1 with a writable npm prefix outside home
  (`/opt/homebrew`, `/usr/local`, `%LOCALAPPDATA%` or similar). The same rule
  applies.

## C. Existing system package manager copies

- **C1 macOS Homebrew**: install a real cask and formula where available
  (`brew install --cask <name>`, `brew install <formula>`). `agx init --dry-run`
  shows `Would uninstall Homebrew ...`; `agx init` or `agx install <tool>`
  calls `brew uninstall --cask/--formula <name>` after the managed launcher
  verifies. agy uses the vendor installer first, then removes the brew cask.
- **C2 Ubuntu apt**: install a real apt package if available, otherwise build
  a local `.deb` fixture that provides `/usr/bin/<tool>` returning the
  expected version:
  ```sh
  dpkg-deb --build fixture-pkg agx-fixture-claude.deb
  sudo apt install ./agx-fixture-claude.deb
  ```
  `agx init --dry-run` shows `Would uninstall apt package ...`; `agx init`
  removes it through `sudo -n apt-get remove -y <package>`. Non-apt files in
  `/usr/local/bin` are retained.
- **C3 Windows winget**: install a user-scoped winget package where one exists;
  otherwise use a test copy under
  `%LOCALAPPDATA%\Microsoft\WinGet\Packages\<Id>_...` with a `WinGet\Links`
  entry. `agx init --dry-run` shows `Would uninstall winget package ...`;
  `agx init` calls `winget uninstall --id <Id> --exact`. Non-winget programs
  are retained.

## D. Official installer layouts

| Tool | Install on real machine | Expected after `init` / `install` |
| --- | --- | --- |
| `agy` | Official `install.sh` (Linux/macOS) or `install.ps1` (Windows) | Healthy vendor copy is reused; when migrating from Homebrew, the vendor copy is installed and verified before removing the brew cask |
| `claude` | Official native install script (Linux/macOS/Windows) | Verified versioned layout (entry plus versions directory) is removed; unknown layouts are retained |
| `pi` | Official releases layout or installer | Verified `releases-v1` layout and launchers are removed; configuration and sessions remain |
| `opencode` | Official standalone install | Verified executable and alias are removed |
| `codex` | npm only | Follows the npm upgrade/skip rule |

Verify that dry-run changes nothing, cleanup follows the rule, configuration
checksums are unchanged, and non-official layouts are retained.

## E. Mixed sources (once per platform)

Prepare an old npm global copy of one tool, a system package manager copy of
another, and an official installer copy of another. Run
`agx init --dry-run` then `agx init`. Expected: npm copies are upgraded or
skipped and never uninstalled; package manager copies are removed through
their owning command; verified official layouts are cleaned up; in a new
terminal all `command -v` paths select `~/.agx/bin`.

## F. Simple command regression (all platforms)

| ID | Check | Expected |
| --- | --- | --- |
| F1 | `list`, `info`, `doctor` | Read-only and complete output |
| F2 | `info <tool> --json` with vendor path env vars set | Reported paths follow the tool's environment overrides |
| F3 | `init/install/update/remove --dry-run` | No file, state, PATH or schedule changes |
| F4 | `install <tool>` and reinstall | Managed version verifies and launcher works |
| F5 | `update` and `update <tool>` | Managed npm tools check npm releases; agy runs vendor `agy update`; no external migration |
| F6 | `remove <tool>` | Only agx-owned files and launchers are removed; user data remains |
| F7 | Invalid options and unknown commands | Exit code 2 |
| F8 | Scheduled update script | Runs `agx update` with all reported PATH checks OK |

## Execution status checklist

### macOS (Apple Silicon)

Run on macOS 27.3.1 arm64, Node 26.15.1, Homebrew 7.0, npm 11:
existing environment had Homebrew casks for claude/codex/agy and npm global pi.

- [x] B1 Old npm copy upgraded
- [x] B2 Current npm copy skipped
- [x] B3 External npm prefix
- [x] C1 Homebrew cask migration (claude-code, codex, antigravity-cli)
- [x] C1 Homebrew formula migration (opencode formula)
- [ ] C2 apt (requires Ubuntu)
- [ ] C3 winget (requires Windows)
- [x] D Claude native layout
- [ ] D Pi official layout (skipped: existing npm pi preserved per instruction)
- [x] D OpenCode standalone layout
- [x] D agy official installer migration
- [x] E Mixed sources (brew formula opencode + npm old codex + official agy installed; earlier run also verified Homebrew casks + npm + official agy)
- [x] F1 Read-only commands
- [x] F2 Vendor path override
- [x] F3 Dry-run no changes
- [x] F4 Install and reinstall one tool
- [x] F5 Update
- [x] F6 Remove and keep user data
- [x] F7 Invalid usage exit code 2
- [x] F8 Scheduled update script

### Ubuntu

Run on Ubuntu 26.04.1 LTS x64 under WSL2 with Node.js 26.15.1, npm 11.21.3
and apt 3.2.0 as the regular user. `sudo -n apt-get` was enabled temporarily
for the apt case and removed afterwards.

- [x] B npm copies (B1 old 0.179.0 upgraded with npm; B2 current 0.180.0
      unchanged; B3 `/usr/local/agx-test-prefix` copy upgraded)
- [x] C2 apt (`agx-fixture-codex` `.deb` providing `/usr/bin/codex` removed
      through `sudo -n apt-get remove -y`; non-apt `/usr/local/bin/codex`
      retained)
- [x] D Official installer layouts (agy vendor copy reused; Claude native
      entry and versions removed; Pi `releases-v1` layout removed while
      settings, sessions and `bin/rg`/`bin/fd` stayed; OpenCode standalone
      executable and alias removed; unrecognized layouts retained by dry run)
- [x] E Mixed sources (old global codex + apt claude fixture + standalone
      OpenCode: dry run previewed every action and changed nothing; `init`
      migrated all three; a new login shell selected `~/.agx/bin` for all
      five; repeated `init` was idempotent)
- [x] F Command regression (F1-F8; F4 reported `Restart required` from a
      terminal without `~/.agx/bin`; the scheduled script logged
      `Runtime: OK, PATH: OK` for all managed npm tools)

### Windows

Run on Windows 11 x64, Node 26.15.1, npm 11.21.3, winget 1.29.280:
existing environment had the agy vendor install, winget Claude Code 2.1.356,
standalone Codex 0.180.0 and official Pi 1.12.0.

- [x] B npm copies (B1 global codex 0.179.0 upgraded with npm; B2 current
      0.180.0 skipped; B3 `%USERPROFILE%\agx-test-prefix` copy upgraded;
      global copies never uninstalled)
- [x] C3 winget (real `Anthropic.ClaudeCode` 2.1.356 removed through
      `winget uninstall` after the managed launcher verified; required app
      execution alias detection and a `--force` retry for the self-updated
      portable package)
- [x] D Official installer layouts (agy vendor copy reused and bound; Claude
      native layout verified with a local layout fixture because claude.ai
      was unreachable; Pi `releases-v1` layout verified on a clone under
      `PI_CODING_AGENT_DIR` because the running session held the real install;
      standalone OpenCode layout verified with a binary matching the managed
      package digest; unknown Claude layout retained — two layouts used
      fixtures/clones instead of fresh official downloads)
- [x] E Mixed sources (old global codex + winget Claude Code + official Pi
      layout: dry run previewed every action and changed nothing; `init`
      migrated all three; a refreshed PATH selected `~/.agx/bin` for all five;
      repeated `init` was idempotent with only state timestamps changing)
- [x] F Command regression (F1-F8; `doctor` in a refreshed PATH reported
      `Runtime OK, PATH OK` for all five; `run-update.cmd` logged
      `Runtime: OK, PATH: OK`; `remove opencode` then `install opencode`
      passed on repeated attempts)

## Pass criteria

- Exit codes: `0` success, `1` operational error, `2` invalid usage.
- All five tools start through `~/.agx/bin` and report the expected version.
- A new terminal selects `~/.agx/bin` first on PATH.
- Repeated `init` creates no duplicate PATH, profile, launcher or task entries.
- Dry run makes no changes.
- npm copies: outdated copies upgraded, current copies skipped, none
  uninstalled.
- System package manager copies are removed only through their owning command.
- agy updates run through the vendor `agy update` command and are verified
  against the reported version; failures keep the current installation.
- Verified official layouts are cleaned up or retained with a reason when
  unrecognized.
- Configuration and user data checksums are unchanged.
- `~/.agx/tmp` contains no leftover staging, lock or installation rollback
  entries (bounded PATH/profile backups in `tmp/rollback` are kept by design).
- No test-only fixtures, temporary package-manager rules, temporary npm
  prefixes, `.deb` packages or backups of a previous `~/.agx` remain on the
  machine; keep only the logs needed for the results record.

## Execution order

For each platform:

1. Prepare npm copies and run B; package manager copies and run C; official
   installer copies and run D.
2. Prepare the mixed environment and run E.
3. Run section F.
4. Run one cycle: `init`, `list`/`info`/`doctor`, `update`, `remove <tool>`,
   `install <tool>`.
5. Save logs and update the checklist above.
6. Delete test-only fixtures (local `.deb` packages, temporary npm prefixes,
   temporary sudoers rules) and any backup of the previous `~/.agx`. Keep only
   the logs needed for the results record.

## Results record

| Field | Value |
| --- | --- |
| Case ID | B1, C2, D, E, F1, ... |
| Platform and architecture | |
| Initial installation source | none / npm / brew-apt-winget / official / mixed |
| Commands executed | |
| Exit codes | |
| Output summary | |
| Matches expected result | yes / no |
| Leftover files, PATH or schedule | |
| Data checksum result | |
| Issue and reproduction steps | |

### Ubuntu WSL2 run

| Field | Value |
| --- | --- |
| Case ID | B1, B2, B3, C2, D, E, F1-F8 |
| Platform and architecture | Ubuntu 26.04.1 LTS x64 on WSL2; Node.js 26.15.1; npm 11.21.3; apt 3.2.0 |
| Initial installation source | none / npm global (nvm prefix and `/usr/local/agx-test-prefix`) / apt fixture / vendor native agy / native Claude / Pi `releases-v1` / standalone OpenCode / mixed |
| Commands executed | `agx init [--dry-run] [--no-schedule]`, `agx install <tool> [--dry-run]`, `agx update [tool] [--dry-run]`, `agx remove <tool> [--dry-run]`, `agx list [--paths]`, `agx info <tool> [--json]`, `agx doctor [--json]`, `~/.agx/lib/run-update.sh`, invalid-usage forms |
| Exit codes | `0` for valid commands including dry runs; `2` for invalid options, missing or unknown tools and extra positionals |
| Output summary | All five launchers verified and selected through `~/.agx/bin` in a new login shell. npm copies were upgraded or skipped and never uninstalled. The apt fixture was removed by `sudo -n apt-get remove -y`. Native Claude, Pi and OpenCode layouts were removed only after verification; unknown layouts were reported as Retained. Repeated `init` reused everything without profile, launcher or task changes |
| Matches expected result | yes |
| Leftover files, PATH or schedule | `~/.agx/tmp` contains only the empty `rollback` directory: no staging, lock or installation rollback entries. One agx PATH block per profile. The systemd user timer `agx-update.timer` was reused and active. Probe temporary directories were removed |
| Data checksum result | Claude, Codex, Pi and OpenCode configuration and session files were unchanged across every case. The only data-directory change was `~/.local/share/opencode/log/opencode.log`, appended by the `@opencode/cli` npm postinstall script itself during installation, not by an agx probe |
| Issue and reproduction steps | 1. Managed `codex --version` and `codex --help` printed `WARNING: proceeding, even though we could not create PATH aliases: ... CODEX_HOME resolves to "/tmp/agx-probe-..."` to stderr, because info-only launcher runs used an isolated HOME under the system temporary directory without a `.codex` directory. Fixed by placing probe homes under `~/.agx/tmp` and letting the Codex adapter create `.codex` in the probe home; the launcher regression test covers it. 2. WSL note: the Windows-side Pi entry at `/mnt/c/<user>/.pi/agent/bin/pi` is on PATH through WSL interop and is reported as `Retained unverified entry`; it is left intact, and `~/.agx/bin` still takes precedence |

### Windows run

| Field | Value |
| --- | --- |
| Case ID | B1, B2, B3, C3, D, E, F1-F8 |
| Platform and architecture | Windows 11 x64; Node.js 26.15.1; npm 11.21.3; winget 1.29.280 |
| Initial installation source | agy vendor installer / winget `Anthropic.ClaudeCode` 2.1.356 / standalone Codex 0.180.0 / official Pi `releases-v1` 1.12.0 / mixed |
| Commands executed | `agx init [--dry-run]`, `agx install <tool> [--dry-run]`, `agx update [tool] [--dry-run]`, `agx remove <tool> [--dry-run]`, `agx list [--paths]`, `agx info <tool> [--json]`, `agx doctor [--json]`, `~/.agx/lib/run-update.cmd`, invalid-usage forms |
| Exit codes | `0` for valid commands and dry runs; `2` for invalid options, missing or unknown tools and extra positionals; `1` while a migration failure or PATH conflict remains |
| Output summary | All five launchers verified and selected through `~/.agx/bin` in a refreshed terminal PATH. Global npm copies were upgraded or skipped and never uninstalled. The winget package was removed with `winget uninstall`. Verified Claude, Pi and OpenCode layouts were removed; unknown and in-use layouts were reported as Retained. Repeated `init` reused everything without duplicate PATH, launcher or task entries; the scheduled task `AgxUpdate` was reused |
| Matches expected result | yes |
| Leftover files, PATH or schedule | `~/.agx/tmp` contains only the PATH rollback backup `win32-user-path.bak-*` kept by design; no staging, lock or installation rollback entries remain. One `~/.agx/bin` entry in the user PATH. Task Scheduler task `AgxUpdate` registered once at logon and every 24 hours. Test fixtures (global npm copy, `agx-test-prefix`, `~/.pi-verify`) removed. The real `~/.pi/agent/install` is retained because the test session runs from it; `~/.agx/bin` still takes precedence |
| Data checksum result | Claude, Codex, Pi and Gemini settings, sessions and credentials were unchanged across every case (9110-file baseline), except the active Pi session log growing and Codex runtime temp files rotating. `~/.local/share/opencode` and `~/.local/state/opencode` runtime data created by the tool remain |
| Issue and reproduction steps | 1. `winget.exe` is a WindowsApps app execution alias whose `statSync` fails with `EACCES`, so `findExecutable` reported winget unavailable. Fixed by adding a path scan with `lstatSync` fallback in `src/installers/winget.ts`. 2. `winget uninstall` rejected `--accept-package-agreements` (install-only flag). Removed it. 3. Winget portable packages modified by self-update (`claude.exe` 2.1.356 -> 2.1.358) fail uninstall with `Unable to remove Portable package as it has been modified`; retry once with `--force` after the managed launcher verified. 4. On Windows, renaming a freshly verified staged tree into `~/.agx/apps/<tool>` transiently failed with `EPERM` (antivirus/indexer scan); added bounded retry on `EPERM`/`EBUSY`/`EACCES` in `replaceInstallation`. 5. No official Claude installer network access and Pi install in use, so those two layouts were validated with fixtures/clones as noted above. 6. Local unit tests originally failed on Windows accounts without symlink privilege because `tests/migration.test.mjs` created a `node.exe` symlink and two POSIX-only cases lacked Windows skips. Fixed through `tests/support.mjs` (copy fallback and shared platform skip presets): `npm run check` now passes with 100 tests, 79 passed, 0 failed, 21 platform skips; `node tests/deploy.mjs` passes |
