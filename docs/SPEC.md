# agx behavior specification

## Purpose

agx is a small, cross-platform manager for coding agent CLIs on Linux,
macOS and Windows. It gives each user one way to install, inspect, update
and remove tools while keeping each agent's native commands, settings and
sessions.

## Problems agx solves

- **Setting up a new machine.** Clone the repository, build it once, and run
  `init` to install the enabled tools, put their launchers on PATH and
  schedule updates. DeepSeek setup is optional.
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

**Small. Clean. Cross-platform.**

### Small by design

- Maintain one active version per tool. Follow the latest compatible stable
  release. Leave version pinning and side-by-side switching out of scope.
- Prefer an existing command and a sensible default to a new flag, prompt,
  dependency or background service.
- Share lifecycle logic. Keep vendor rules in adapters and system-specific
  behavior in platform integrations.
- Solve recurring correctness and safety problems with deterministic logic.
  A failure is either retried once locally or reported with a concrete next
  step; agx never invents a repair.

### Clean by default

- **Repeatable setup.** Running `init` twice must not add duplicate PATH
  entries, shell profile blocks, launchers or scheduled tasks.
- **Clean upgrades.** Remove temporary files and obsolete copies owned by
  agx once the replacement is verified. Keep files needed for recovery
  until the operation can finish safely. Report pending cleanup.
- **Precise removal.** Use the package manager for packages it owns. Remove
  only verified program files and launchers. Leave unknown files intact
  and explain what was retained.
- **No data migration.** Keep agx state under `~/.agx` and vendor data in
  its original locations. Preserve settings, extensions, sessions and
  credentials. Only explicit credential actions change saved provider keys.

### Cross-platform by design

Use the same commands, options, exit codes and recovery steps on Linux,
macOS and Windows. For example, `agx info codex` answers the same questions
on every system and shows the paths that apply there.

Each invocation manages only the current user on the current operating
system. Detect local capabilities, whether running natively, in WSL or in a
container. Never reach into a host or another system to change its tools,
PATH, credentials or scheduled tasks. Report unavailable capabilities
explicitly and keep independent operations available.

### Verified by default

Installation is complete only when the managed launcher can report the
expected version. Check PATH separately against the invoking environment.
Distinguish a pending terminal restart, a missing entry and a conflicting
command. Never infer login or model access from a version string.

### npm first

Use the vendor's maintained npm package whenever one exists. Use the
vendor's own installer or release only when no official npm package exists
or the vendor has discontinued it. A recommended native installer alone
does not establish that npm support has ended.

- Choose one installation channel per tool. Use it for setup, updates and
  removal. Other channels are migration sources only.
- Verify package ownership and maintenance against vendor guidance and
  release metadata before changing a channel. Keep the decision in the
  adapter. Never switch channels on a timeout, registry error or unsupported
  build. Keep a working installation available.
- Use npm to uninstall npm packages. Do not add other system package
  managers or require administrator access.

Claude Code, Codex, OpenCode and Pi use npm. Anthropic marks npm
installation as deprecated but continues publishing the official package
alongside native releases. Recheck release parity before changing channels.
agy uses Google's installer until an official maintained npm package exists.

## Fixed layout and scope

Manage a single current installation per tool. The only root is `~/.agx`
under the OS account home. No environment variable, flag or configuration
can relocate it. Store entry points in `bin`, manager files in `lib`, npm
prefixes in `apps/<tool>`, protected credentials in `credentials` as needed,
rotating logs in `logs` and transient work, locks and rollback data in `tmp`.
Persist preferences, enrollment, ownership evidence, verification and update
status in `state.json`. Inspect the installed package on disk for its version.

Start with defaults when the state file is absent. Validate settings and
enrollment before making changes. Leave unreadable or invalid files intact.
External installations are separate from manager state. Inspect current
vendor locations, including vendor settings overrides. Never relocate data.

## Commands

- `list`, `info` and `doctor` inspect the system without changing it. Show tools
  alphabetically. Report when another executable takes precedence on PATH.
- `init` sets up the manager, enabled tools, PATH and daily updates.
  `install <tool>` installs, repairs or re-enables just that tool.
- Reuse a healthy, current installation. Verify replacements before switching.
  A failed download must leave the working program available.
- `update` checks managed tools only. Neither manual nor scheduled updates
  migrate external copies, re-enable removed tools or run CLI connectivity
  tests.
- `remove <tool>` opts the tool out before uninstalling it. Repeating the
  command completes interrupted work or reports that nothing remains to do.
- `--dry-run` may read release metadata. It must not change installations,
  profiles, schedules or credentials. Describe conditional cleanup as such.

## Migration

Only explicit setup and installation can clean up a previous copy. First
verify that the managed launcher reports the expected version. Skip cleanup
for failed, skipped and deferred installs. Never remove project dependencies,
system packages or unrecognized commands.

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
Success exits with `0`, operational errors with `1`, invalid usage with `2`
and a cancelled key prompt with `130`.

- Use npm to uninstall verified user packages. Check the package name, bin
  map and every affected launcher. Recognize equivalent home paths without
  following linked installation directories outside the allowed tree.
- All npm tools use the same ownership rules. An external native Claude
  command is never a managed fallback. Leave it and its data alone.
- Recognize only the current Pi package and the verified official layout.
  Retain unknown trees and installations outside the home directory.
- For matching standalone OpenCode builds, remove the verified alias before
  the program. Leave unverifiable aliases intact and report them.
- agy uses vendor updates. Remove its binary only when agx recorded creating
  it and its identity and digest still match. Otherwise unbind it.

## Acceptance

Use one local launcher probe for setup, installation, updates and doctor.
Only probe enrolled tools with recognized launchers. Never run an external
PATH candidate for diagnosis. A failed launcher check blocks cleanup for
that tool. Uninstall never depends on external cleanup. Report each tool
and separate runtime, command resolution and connectivity totals.
A restart is advisory. Broken launchers, active conflicts and failed model
checks must not produce a ready message. Doctor and updates stay offline
with respect to CLI connectivity. Previews never execute the tools.

## Model checks and downloads

For DeepSeek, default to `deepseek-flash` with `high` effort. With a saved
key, test connectivity via the managed CLI on init and install. Label a
matching successful check Cached. Invalidate on replacement, version,
credential or provider settings changes. Reuse sends no model request. Distinguish
configured values from values reported by the tool. agy uses vendor login.

Retry transient GET failures at most twice, after two and five seconds.
Give each attempt a fresh timeout, normally 30 seconds for metadata and
10 minutes for a file. Omitted and undefined timeouts are equivalent.
Use `Request timed out` for metadata and `Download timed out` for files.
Never retry model calls.
