# Troubleshooting

## A download was interrupted

agx retries interrupted downloads, timeouts, and temporary HTTP errors after
2 seconds and then 5 seconds. Each attempt starts from the beginning. A size
or checksum mismatch stops the installation. agx never retries model requests.

If setup still fails, open a new terminal and run the suggested command, such
as `agx install claude`. Setup skips model checks for failed installations.

## Previous installations

Run `agx init --dry-run` to preview changes. Setup checks the active npm prefix
and user-owned npm prefixes on PATH. It matches the package and all of its
launchers, including older packages such as `opencode-ai` and
`@mariozechner/pi-coding-agent`. Linked packages, local dependencies, and
system installations are left alone.

Claude uses its verified native release. If npm also uses `~/.local/bin/claude`,
agx verifies the old link before switching it to the native release. agy uses
vendor updates. Pi's official `releases-v1` installer keeps programs under
`install` next to user data.
Only recognized releases, metadata, and launchers are removed. Standalone
OpenCode is removed only if the binary matches the managed package.
Settings, sessions, extensions and login files are left in their original locations.

A `Retained` message means setup can succeed without removing that copy.
Examples include different OpenCode builds, unknown files in a Pi release,
and a `PI_CODING_AGENT_DIR` outside your home. Pi releases may use either
the current or legacy package name. agx leaves an uncertain tree intact.

`Migration failed` means an operation needs attention. Close a busy tool,
inspect remaining entries with `agx info <tool>`, then run
`agx install <tool>` to retry. If an entry belongs to another package manager,
use that manager to remove it after confirming the managed command works.

## The shell finds a different installation

Open a new terminal after `agx init`. Compare `agx info codex` with
`command -v codex` in a POSIX shell or `Get-Command codex -All` in PowerShell.
If `agx doctor` reports that an entry bypasses the launcher, run `agx init` again
and open a new terminal. On Linux and macOS, setup moves its marked block after
other profile commands and puts `~/.agx/bin` first. On Windows it reorders the
user PATH only. System PATH entries, aliases, and shell functions may still take
precedence. Check the command in the affected shell. agx leaves vendor files intact.
Lower-priority commands appear under `Other entries` in `agx info <tool>`.
They do not trigger a PATH warning.

If PowerShell blocks a script, use `agx.cmd` explicitly. Before PATH setup,
run `& "$HOME\.agx\bin\agx.cmd" list` in PowerShell.

agx ignores the former `AGX_HOME` setting. It leaves old directories untouched.
Redeploy under the current user profile and run `~/.agx/bin/agx init` (on Windows,
`%USERPROFILE%\.agx\bin\agx.cmd init`). Check for stale PATH entries or scheduled
tasks that still refer to an older installation. On Linux and macOS,
agx replaces its marked PATH block and preserves surrounding profile text. If markers
are incomplete or duplicated, inspect the indicated file before retrying.

## A version is missing or outdated

Read-only inspection uses npm manifests and the last recorded native version.
Use `agx update <tool> --dry-run` to preview a managed update. Close active
sessions before retrying a deferred update.

agy updates itself. A full `agx update` keeps its current executable across
PATH changes and looks for a replacement if it disappears. Run `agx install agy`
to check the new version. On musl Linux the vendor installer is unsupported.

If an update reports an incomplete rollback, keep the backup at the path in the
error message. Check the active installation with `agx info <tool>` before retrying.
agx leaves unrecognized Claude launchers and changed release files in place.
If an older installation lacks a recorded checksum and its official manifest is
unavailable, retry when the service recovers or update Claude with its vendor
installer before running `agx install claude` again.

## Automatic updates are unavailable

The schedule in `agx doctor` reflects the last registration attempt. Check the
current scheduler directly.

| System | Command |
| --- | --- |
| Linux | `systemctl --user status agx-update.timer` or `crontab -l` |
| macOS | `launchctl print gui/$(id -u)/com.agx.update` or `crontab -l` |
| Windows | `Get-ScheduledTask -TaskName AgxUpdate` in PowerShell |

Logs live in `~/.agx/logs/update.log` (rotated at 5 MB × 3).

## Key prompt is skipped or credential lookup fails

Run `agx doctor` and `agx auth status` in the same terminal as the affected CLI.
`Key: not set` means agx checked the store and found no key. An unavailable store or
an unreadable key causes `agx auth status` to exit with code 1. Restore access and
retry before replacing the key.

- **Linux** needs `secret-tool` plus `busctl` or `gdbus` for Secret Service.
  Check the user D-Bus session, select a persistent default keyring, and unlock it
  in your keyring manager. A session-only keyring loses its contents on logout.
  If the default keyring is locked or its lock state cannot be read, agx stops
  credential operations until you restore access.
- **Linux without a persistent keyring** needs working `systemd-creds --user`
  encryption and decryption (systemd 256+).
- **macOS** uses the login Keychain. **Windows** uses the current user's DPAPI.

For keys saved through Secret Service, agx creates an empty
`~/.agx/credentials/deepseek.keyring` marker. It keeps agx from switching stores
while D-Bus is offline. The key stays in the keyring. `systemd-creds` stores
ciphertext in `deepseek.cred` in the same directory.

Use `agx auth set` in an interactive terminal. Never put a key in command arguments.
To manage tools without provider defaults, run `agx init --provider none`.

## A tool uses a different model or account

The `agx init` summary labels each value separately. For example,
`reported model: deepseek-flash, configured effort: high` means the CLI returned
the model but omitted the effort. `Last check passed` refers to an earlier test
when the current run skipped the credential check. If the key is unavailable,
agx displays `Unverified` even if a previous check passed.

Check Pi’s `auth.json` and any existing Anthropic credentials in the environment.
If agx detects an incompatible endpoint override, the launcher skips the managed
key and defaults. agy always uses its own vendor login.

## An update stops with an ownership or lock error

If a launcher is unrecognized, agx leaves it in place. Check the file before moving
or renaming it. Credential changes and updates share a lock. Input and remote
credential validation happen before the lock is acquired.

On macOS without `lockf`, agx uses an exclusive loopback socket for mutual exclusion.
A busy port defers the update. If only directory locking is available, agx will not
evict an existing lock, even when it appears stale.

## Removing a tool

Run `agx remove <tool> --dry-run` to see which files would be removed.
agx uses npm uninstall for managed packages. For native tools it checks the
recorded path and SHA-256 before deleting individual installation files.
It leaves other installations and unverified binaries in place. Older agy
installs without a saved checksum are only unbound. If the vendor updater
has replaced the recorded binary, agx reports the change and leaves it intact.

If an older agx release only unbound Claude, repeat `agx remove claude` to
clean up files with matching installation records. A reused release stays
in place. If the record lacks proof that agx created the entry, the entry
stays too. After an interrupted migration, removing native Claude restores
the previous shared npm command if the package can still be verified.

If Bash still tries a
removed launcher, run `hash -r` or start a new shell. Use `agx info <tool>`
to locate any remaining installation.

If a tool is busy, close it and retry the same command. Interrupted removals
stay out of scheduled updates. If a file has changed, check the reported path
and its origin before taking further action.

## Removal stops with an ownership or lock error

Verify the managed prefix and launcher with `agx info <tool>`. Ownership checks reject
unexpected manifests, linked prefix directories, and unrecognized launchers. Use
`agx doctor` to check for an active lock before retrying.
