# Troubleshooting

## A download was interrupted

agx retries interrupted downloads, timeouts, and temporary HTTP errors after
2 seconds and then 5 seconds. Each attempt starts from the beginning. A size
or checksum mismatch stops the installation. agx never retries model requests.

If setup still fails, open a new terminal and run the suggested command, such
as `agx install claude`. Setup skips model checks for failed installations.

## AI recovery

Check `agx auth status` for the preference and saved key. Recovery needs
both, with DeepSeek active. It skips known restrictions such as a busy tool,
a version mismatch or uncertain ownership. It never repeats npm operations or
edits files. Transient staged checks and launcher writes are retried once
locally before AI is used. AI returns only read-only guidance. If a decision is
unavailable or a local check still fails, follow the original error and inspect
`agx info <tool>` or `agx doctor`. An interrupted uninstall stays pending until
you retry `agx remove <tool>`.

## Previous installations

Explicit setup and installation can replace verified user-owned global
npm packages and recognized Pi and OpenCode copies. A working managed
launcher must report the expected version before external cleanup.
Unknown packages and layouts stay in place. External native Claude files
are outside agx ownership. Inspect them with `agx info claude`.

## Reading the installation report

`Restart required` means the current PATH does not yet select the configured
launcher. Start a new terminal and run `agx doctor`. For a conflict check
`agx info <tool>`. `Mismatch` means the launcher reported a different
version. Run `agx install <tool>` to repair it. `No key` skips connectivity.
`Cached` reuses a previous success. If a check fails, verify the credential
store with `agx auth status` and retry the affected install.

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

## A version is missing or outdated

Read-only inspection uses npm manifests and the last recorded native version.
Use `agx update <tool> --dry-run` to preview a managed update. Close active
sessions before retrying a deferred update.

agy updates itself. A full `agx update` keeps its current executable across
PATH changes and looks for a replacement if it disappears. Run `agx install agy`
to check the new version. On musl Linux the vendor installer is unsupported.

If an update reports an incomplete rollback, keep the backup at the path in the
error message. Check the active installation with `agx info <tool>` before retrying.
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

A fresh `Connected` result confirms a CLI response. It cannot guarantee the
model or reasoning effort if the CLI omits those fields. A cached result
does not test the current network. A missing key skips the check.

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
It leaves other installations and unverified binaries in place.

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
