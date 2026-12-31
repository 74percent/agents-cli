# Troubleshooting

## The shell finds a different installation

Run `agx doctor` or `agx info <tool>` to compare the managed launcher against other
entries on `PATH`. Open a new terminal after `agx init` so updated profile / User `PATH`
settings take effect. Unrelated installations are left intact.

agx ignores the former `AGX_HOME` setting. It leaves old directories untouched.
Redeploy under the current user profile and run `~/.agx/bin/agx init` (on Windows,
`%USERPROFILE%\.agx\bin\agx.cmd init`). Check for stale PATH entries or scheduled
tasks that still refer to an older installation. On Linux and macOS,
agx replaces its marked PATH block and preserves surrounding profile text. If markers
are incomplete or duplicated, inspect the indicated file before retrying.

## A version is missing or outdated

Read-only inspection uses npm manifests and the last recorded native version. Run
`agx update <tool>` (or `--dry-run` first) to check for a newer compatible release.
Close active sessions before retrying a deferred update.

If an update reports an incomplete rollback, keep the backup at the path in the
error message. Check the active installation with `agx info <tool>` before retrying.
agx leaves unrecognized Claude launchers and changed release files in place.
If an older installation lacks a recorded checksum and its official manifest is
unavailable, retry when the service recovers or update Claude with its vendor
installer before running `agx install claude` again.

## Automatic updates are unavailable

- **Linux**: check `systemctl --user status agx-update.timer` or `crontab -l`.
- **macOS**: check `launchctl print gui/$(id -u)/com.agx.update` or `crontab -l`.
- **Windows**: check `Get-ScheduledTask -TaskName AgxUpdate` in PowerShell.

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
To manage tools without setting up a key, run `agx init --no-key`.

## A tool uses a different model or account

The `agx init` summary labels each value separately. For example,
`reported model: deepseek-flash, configured effort: high` means the CLI returned
the model but omitted the effort. `Last check passed` refers to an earlier test
when the current run skipped the credential check. If the key is unavailable,
agx displays `Unverified` even if a previous check passed.

Pi prefers `auth.json` before a managed key. Claude respects existing Anthropic credentials.
If a config overrides `baseURL`/`ANTHROPIC_BASE_URL` to a non-official DeepSeek endpoint, the
launcher refuses to inject the managed key. `agy` always uses its own vendor login.

## An update stops with an ownership or lock error

If a launcher is unrecognized, agx leaves it in place. Check the file before moving
or renaming it. Credential changes and updates share a lock. Input and remote
credential validation happen before the lock is acquired.

On macOS without `lockf`, agx uses an exclusive loopback socket for mutual exclusion.
A busy port defers the update. If only directory locking is available, agx will not
evict an existing lock, even when it appears stale.

## Removal stops with an ownership or lock error

Verify the managed prefix and launcher with `agx info <tool>`. Ownership checks reject
unexpected manifests, linked prefix directories, and unrecognized launchers. Use
`agx doctor` to check for an active lock before retrying.
