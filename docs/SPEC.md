# agx behavior specification

## Purpose

agx is a small, cross-platform manager for coding agent CLIs on Linux,
macOS and Windows. It gives each user one way to install, inspect, update
and remove tools while keeping each agent's native commands, settings and
sessions.

## Problems agx solves

- **Setting up a new machine.** One command installs the enabled tools, puts
  their launchers on PATH and schedules updates. DeepSeek setup is optional.
- **Taking over existing installations.** Reuse working installs, migrate
  verified copies and explain what stays. A user should be able to tell which
  executable the shell will run and why.
- **Finding files and fixing one tool.** Show versions, launchers, settings
  and session paths. Let users repair or remove one tool without reinstalling
  the others or losing their data.

## Design principles

### Cross-platform by design

Use the same commands, options, exit codes and recovery steps on Linux,
macOS and Windows. For example, `agx info codex` answers the same questions
on every system and shows the paths that apply there.

Each invocation manages only the current user on the current operating
system. Detect local capabilities, whether running natively, in WSL or in a
container. Never reach into a host or another system to change its tools,
PATH, credentials or scheduled tasks. Report unavailable capabilities
explicitly and keep independent operations available.

### Small by design

- Maintain one active version per tool. Follow the latest compatible stable
  release. Leave version pinning and side-by-side switching out of scope.
- Prefer an existing command and a sensible default to a new flag, prompt,
  dependency or background service.
- Share lifecycle logic. Keep vendor rules in adapters and system-specific
  behavior in platform integrations.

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

## Commands

- `list`, `info` and `doctor` inspect the system without changing it. Show tools
  alphabetically. Report when another executable takes precedence on PATH.
- `init` sets up the manager, enabled tools, PATH and daily updates.
  `install <tool>` installs, repairs or re-enables just that tool.
- Reuse a healthy, current installation. Verify replacements before switching.
  A failed download must leave the working program available.
- `update` checks managed tools only. Neither manual nor scheduled updates
  migrate external copies, re-enable removed tools or run model checks.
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
Success exits with `0`, operational errors with `1`, invalid usage with `2`
and a cancelled key prompt with `130`.

- Use npm to uninstall verified user packages. Check the package name, bin
  map and every affected launcher. Recognize equivalent home paths without
  following linked installation directories outside the allowed tree.
- Claude may share `~/.local/bin/claude` with npm. Keep the native command
  working if npm cleanup fails. Removing the native installation must leave
  a surviving verified npm installation usable. Stop if ownership is unclear.
- Pi may have current or legacy packages in its official release layout.
  Retain uncertain trees and installations outside the home directory.
  Never delete the agent data directory.
- Remove standalone OpenCode only when its binary matches the managed build.
  agy uses vendor updates and does not migrate external installations.

## Removal and recovery

Remove only files owned by agx. For native programs, capture file identity
when verifying the recorded digest. Recheck identity, link targets and
content after slow operations and before deletion. Stop on unexpected
changes and keep the removal pending. A reused Claude release belongs to
the user. Remove its entry only if agx recorded creating that entry.

## Model checks and downloads

For DeepSeek, default to `deepseek-flash` with `high` effort. With a saved
key, show the model status for a completed install even when reusing a
successful check. Reuse must not send another model request. Distinguish
configured values from values reported by the tool. agy uses vendor login.

Retry transient GET failures at most twice, after two and five seconds.
Give each attempt a fresh timeout, normally 30 seconds for metadata and
10 minutes for a file. Omitted and undefined timeouts are equivalent.
Identify metadata requests and downloads accurately. Never retry model calls.
