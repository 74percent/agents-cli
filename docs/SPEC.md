# agx behavior specification

## Purpose

agx is a small, cross-platform manager for local coding CLIs on Linux, macOS
and Windows. It gives each user one way to install, inspect, update and remove
tools while keeping each tool's native commands, settings and sessions.

## Problems agx solves

- **Setting up a new machine.** Build from the repository and run `init` to
  install the enabled tools, put their launchers on PATH and schedule
  updates.
- **Taking over existing installations.** Reuse working installs, migrate
  verified copies and explain what stays. A user should be able to tell which
  executable the shell will run and why.
- **Finding files and fixing one tool.** Show versions, launchers, settings
  and session paths. Let users repair or remove one tool without reinstalling
  the others or losing their data.

## Installation

agx is distributed as source. Build it once from the repository and deploy
the manager to `~/.agx`, then initialize the tools:

```sh
git clone https://github.com/74percent/agents-cli.git
cd agents-cli
npm ci --ignore-scripts
npm run build
npm run deploy        # copies the manager into ~/.agx
~/.agx/bin/agx init
```

Upgrading repeats the same steps. The manager under `~/.agx/lib` is replaced
only by an explicit build and deploy; it is never updated by `agx update`.

## Design principles

These five principles govern every decision. When a proposed feature
conflicts with one of them, the feature yields.

### 1. Small and beautiful

- Maintain one active version per tool. Follow the latest compatible stable
  release. Leave version pinning and side-by-side switching out of scope.
- Prefer an existing command and a sensible default to a new flag, prompt,
  dependency or background service.
- Keep the CLI surface minimal: the documented commands and options only. No
  plugins, interactive UI or hidden modes.
- Share lifecycle logic. Keep vendor rules in adapters and system-specific
  behavior in platform integrations.
- Solve recurring correctness and safety problems with deterministic logic.
  A failure is either retried once locally or reported with a concrete next
  step; agx never invents a repair.

### 2. Clean by default

- **Repeatable setup.** Running `init` twice must not add duplicate PATH
  entries, shell profile blocks, launchers or scheduled tasks.
- **Clean upgrades.** Remove temporary files and obsolete copies owned by
  agx once the replacement is verified. Keep files needed for recovery
  until the operation can finish safely. Report pending cleanup.
- **Precise removal.** Use the owning package manager to remove packages it
  owns: npm for agx-managed npm prefixes, Homebrew on macOS, apt on Ubuntu
  and winget on Windows. Never delete files owned by another package manager
  directly. Remove only verified program files and launchers. Leave unknown
  files intact and explain what was retained.
- **No data migration.** Keep agx state under `~/.agx` and vendor data in
  its original locations. Preserve settings, extensions, sessions and other
  user data untouched.
- **No litter.** Transient work, locks and rollback data stay under
  `~/.agx/tmp` and are swept when no longer needed. Scheduled output writes
  to the rotating update log; no unrotated launcher log files are created.
  Temporary files created outside `~/.agx` are removed in the same
  operation.

### 3. Cross-platform

Use the same commands, options, exit codes and recovery steps on Linux,
macOS and Windows. For example, `agx info codex` answers the same questions
on every system and shows the paths that apply there.

Each invocation manages only the current user on the current operating
system. Detect local capabilities, whether running natively, in WSL or in a
container. Never reach into a host or another system to change its tools,
PATH, or scheduled tasks. Report unavailable capabilities explicitly and
keep independent operations available. Platform differences live in
`src/platform`, never as assumptions in shared logic.

### 4. npm first, official fallback

Use the vendor's maintained official npm package whenever one exists. Use
the vendor's own installer or release only when no official npm package
exists or the vendor no longer maintains it. A recommended native installer
alone does not establish that npm support has ended.

- Choose one installation channel per tool. Use it for setup, updates and
  removal. Other channels are migration sources only.
- Verify package ownership and maintenance against vendor guidance and
  release metadata before changing a channel. Keep the decision in the
  adapter. Never switch channels on a timeout, registry error or unsupported
  build. Keep a working installation available.
- Package managers are never additional installation channels. For previous
  copies, call the owning manager only: npm for agx-managed prefixes and for
  upgrading outdated global npm copies, Homebrew on macOS, apt on Ubuntu and
  winget on Windows. agx never prompts for privilege; when a system package
  manager requires privilege, use non-interactive access or report the
  failure.
- Existing npm global copies use one rule regardless of location: verify
  ownership, compare versions with the expected release, upgrade outdated
  copies with npm, and skip current or newer copies. Never uninstall them.

Claude Code, Codex, OpenCode and Pi use npm. Anthropic marks npm
installation as deprecated but continues publishing the official package
alongside native releases. Recheck release parity before changing channels.
agy uses Google's installer and the vendor `agy update` command until an official maintained npm package exists.

### 5. Default locations only

- agx supports no custom directories. No flag, environment variable or
  configuration can relocate its installation, state or data.
- The only root is `~/.agx` under the OS account home (`%USERPROFILE%\.agx`
  on Windows): launchers in `bin`, manager files in `lib`, npm prefixes in
  `apps/<tool>`, rotating logs in `logs`, transient work, locks and rollback
  data in `tmp`, and persisted preferences, enrollment, ownership evidence
  and update status in `state.json`.
- Each tool's settings, sessions and other data stay in the tool's own
  configuration and default locations. Follow the vendor's environment and
  file overrides when locating them; agx never relocates, mirrors or
  rewrites vendor data.
- External installations are separate from manager state. Inspect current
  vendor locations, including vendor settings overrides, without moving
  data.
- Start with defaults when the state file is absent. Validate settings and
  enrollment before making changes. Leave unreadable or invalid files
  intact.

## Commands

- `list`, `info` and `doctor` inspect the system without changing it. Show
  tools alphabetically. Report when another executable takes precedence on
  PATH.
- `init` sets up the manager, enabled tools, PATH and daily updates.
  `init --no-schedule` leaves any existing schedule in place.
  `install <tool>` installs, repairs or re-enables just that tool. After a
  successful install it ensures `~/.agx/bin` is configured on PATH and
  repairs the marked PATH block if an official installer changed shell
  profiles, keeping `~/.agx/bin` first.
- Reuse a healthy, current installation. Verify replacements before switching.
  A failed download must leave the working program available.
- `update` checks managed tools only. For native tools it runs the vendor
  `agy update` command and verifies the reported version. Neither manual nor
  scheduled updates migrate external copies or re-enable removed tools.
  Scheduled updates skip a busy update lock and record the deferral in the
  rotating update log.
- `remove <tool>` opts the tool out before uninstalling it. Repeating the
  command completes interrupted work or reports that nothing remains to do.
- `--dry-run` may read release metadata. It must not change installations,
  profiles or schedules. Describe conditional cleanup as such.
- Exit codes: `0` for success, `1` for operational errors, `2` for invalid
  usage.

## Verification

Installation is complete only when the managed launcher can report the
expected version. Check PATH separately against the invoking environment.
Distinguish a pending terminal restart, a missing entry and a conflicting
command.

## Migration

Only explicit setup and installation migrate previous copies. `update` and
scheduled updates never migrate external installations. Before upgrading or
removing a recognized copy, verify that the managed launcher reports the
expected version; skip migration for failed, skipped and deferred installs.
Never remove project dependencies, system packages or unrecognized commands.

| Outcome | User-visible result | Effect on exit status |
| --- | --- | --- |
| Removed | Identify the previous copy that was removed | Success |
| Retained | Explain why the copy stays in place, without a retry prompt | Success |
| Failed | Identify the failed operation and how to retry it | Error |

An operational error takes precedence over successful outcomes. A busy
installation, failed launcher check or interrupted uninstall needs attention.
An unknown layout, unsupported path or different standalone build does not.
Only explicitly recognized preservation cases count as retained. Unexpected
errors fail the operation. Report both outcomes if verified files were removed
and other files were retained.

### npm copies

Existing global npm copies use the same rule under and outside the user home:
verify package ownership, compare the version with the expected release,
upgrade outdated copies with npm, and skip current or newer copies. Never
uninstall them. All npm tools share this ownership rule. An external native
Claude command is never a managed fallback.

### Official installer layouts

- Recognize only the current Pi package and the verified official layout.
  Retain unknown trees and installations outside the home directory.
- Remove a verified Claude native installer entry and its version files only
  after validating the versioned layout. Leave unknown layouts intact.
- For matching standalone OpenCode builds, remove the verified alias before
  the program. Leave unverifiable aliases intact and report them.
- agy updates through the vendor `agy update` command. Remove its binary only
  when agx recorded creating it and its identity and digest still match.
  Otherwise unbind it.

### System package managers

If the owning package manager is unavailable or removal fails, report
Retained or Failed using the outcome rules above.

- On macOS, identify Homebrew casks and formulae by resolving a conflicting
  or vendor executable into the brew prefix. After the managed launcher
  reports the expected version, uninstall the old copy with
  `brew uninstall --cask` or `brew uninstall --formula`. Never remove
  Homebrew files directly. agy installs its vendor copy first and uninstalls
  the Homebrew copy only after that installation verifies.
- On Ubuntu/Debian, identify apt-owned executables with `dpkg-query -S` and
  uninstall the package with `apt-get remove -y` (through non-interactive
  sudo when not root). Never delete apt-owned files directly.
- On Windows, identify user-scoped winget packages under the winget package
  root and uninstall them non-interactively with
  `winget uninstall --id <id> --exact`. If winget rejects a portable package
  as modified (for example after the tool updated itself), retry the
  uninstall once with `--force` after the managed launcher verifies. Never
  delete winget-owned files directly.

## Acceptance

Use one local launcher probe for setup, installation, updates and doctor.
Only probe enrolled tools with recognized launchers. Never run an external
PATH candidate for diagnosis. A failed launcher check blocks migration
cleanup for that tool. Removal never depends on external cleanup. Report
each tool and separate runtime and command resolution totals. A restart is
advisory. Broken launchers and active conflicts must not produce a ready
message. Doctor and updates execute managed launchers only for version
probes; previews never execute the tools.

## Downloads

Retry transient GET failures at most twice, after two and five seconds.
Give each attempt a fresh timeout, normally 30 seconds for metadata and
10 minutes for a file. Omitted and undefined timeouts are equivalent.
Use `Request timed out` for metadata and `Download timed out` for files.
Non-GET operations are never retried.
