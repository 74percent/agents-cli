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
| Linux | Ubuntu LTS 22.04 or 24.04, regular user | apt / dpkg |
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
| F5 | `update` and `update <tool>` | Managed tools check for updates without migrating external copies |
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

- [ ] B npm copies
- [ ] C2 apt
- [ ] D Official installer layouts
- [ ] E Mixed sources
- [ ] F Command regression

### Windows

- [ ] B npm copies
- [ ] C3 winget
- [ ] D Official installer layouts
- [ ] E Mixed sources
- [ ] F Command regression

## Pass criteria

- Exit codes: `0` success, `1` operational error, `2` invalid usage.
- All five tools start through `~/.agx/bin` and report the expected version.
- A new terminal selects `~/.agx/bin` first on PATH.
- Repeated `init` creates no duplicate PATH, profile, launcher or task entries.
- Dry run makes no changes.
- npm copies: outdated copies upgraded, current copies skipped, none
  uninstalled.
- System package manager copies are removed only through their owning command.
- Verified official layouts are cleaned up or retained with a reason when
  unrecognized.
- Configuration and user data checksums are unchanged.
- `~/.agx/tmp` contains no leftover staging, lock or rollback entries.

## Execution order

For each platform:

1. Prepare npm copies and run B; package manager copies and run C; official
   installer copies and run D.
2. Prepare the mixed environment and run E.
3. Run section F.
4. Run one cycle: `init`, `list`/`info`/`doctor`, `update`, `remove <tool>`,
   `install <tool>`.
5. Save logs and update the checklist above.

## Results record

| Field | Value |
| --- | --- |
| Case ID | A1, B1, C2, ... |
| Platform and architecture | |
| Initial installation source | none / npm / brew-apt-winget / official / mixed |
| Commands executed | |
| Exit codes | |
| Output summary | |
| Matches expected result | yes / no |
| Leftover files, PATH or schedule | |
| Data checksum result | |
| Issue and reproduction steps | |
