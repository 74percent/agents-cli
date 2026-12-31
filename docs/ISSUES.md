# Troubleshooting

## A download was interrupted

agx retries interrupted downloads, timeouts, and temporary HTTP errors after
2 seconds and then 5 seconds. Each attempt starts from the beginning. A size
or checksum mismatch stops the installation.

If setup still fails, open a new terminal and run the suggested command, such
as `agx install claude`. Setup skips cleanup for failed installations.

## Previous installations

Explicit setup and installation can upgrade or remove recognized previous
copies. A working managed launcher must report the expected version first.
`agx update` and scheduled updates never migrate external installations.

- Existing global npm copies use one rule under and outside your home:
  outdated copies are upgraded with npm; current or newer copies are
  skipped. They are never uninstalled.
- Homebrew casks and formulae on macOS are removed with `brew uninstall
  --cask` or `brew uninstall --formula`.
- apt packages on Ubuntu/Debian are identified with `dpkg-query -S` and
  removed with `apt-get remove -y` (using non-interactive sudo when not root).
- winget packages on Windows are removed with `winget uninstall --id <id>
  --exact`. If winget reports a portable package as modified (for example after
  the tool self-updated), agx retries once with `--force` after the managed
  launcher verifies.
- Recognized Pi, standalone OpenCode and Claude native layouts are removed
  only after their files are verified.
- Unknown layouts and unverified copies stay in place and are reported.

agx never deletes files owned by another package manager directly. System
package managers are called non-interactively; agx never prompts for
credentials. If upgrade or cleanup fails, the migration reports the failure
and keeps the old copy. Check the package and retry with `agx init` or
`agx install <tool>`. If a system package manager needs privileges that
non-interactive access cannot provide, run the reported command manually.

## Reading the installation report

`Restart required` means the current PATH does not yet select the configured
launcher. Start a new terminal and run `agx doctor`. For a conflict check
`agx info <tool>`. `Mismatch` means the launcher reported a different
version. Run `agx install <tool>` to repair it.

## The shell finds a different installation

Open a new terminal after `agx init`. Compare `agx info codex` with
`command -v codex` in a POSIX shell or `Get-Command codex -All` in PowerShell.
If `agx doctor` reports that an entry bypasses the launcher, run `agx init` again
and open a new terminal. On Linux and macOS, setup moves its marked block after
other profile commands and puts `~/.agx/bin` first. On Windows it reorders the
user PATH only. System PATH entries, aliases, and shell functions may still take
precedence. Check the command in the affected shell. agx leaves vendor files intact.
Lower-priority commands appear under `Other entries` in `agx info <tool>`.
They do not trigger a PATH warning. In WSL, Windows tools on the interop PATH
(for example `/mnt/c/.../bin/pi`) appear under `Other entries` or as retained
unverified entries. agx leaves host files untouched and still selects
`~/.agx/bin`.

Rerun `agx init` or `agx install <tool>` after an official installer adds
its own PATH line to a shell profile; agx moves its marked block back to the
end and keeps `~/.agx/bin` first.

If PowerShell blocks a script, use `agx.cmd` explicitly. Before PATH setup,
run `& "$HOME\.agx\bin\agx.cmd" list` in PowerShell.

## A version is missing or outdated

Read-only inspection uses npm manifests and the last recorded native version.
Use `agx update <tool> --dry-run` to preview a managed update. Close active
sessions before retrying a deferred update.

`agx update` runs the vendor `agy update` command for agy and verifies the
reported version. `agx update agy` updates only agy; a full `agx update` also
keeps its current executable across PATH changes and refreshes the launcher
binding. If the vendor updater fails, the current installation is kept. On
musl Linux the vendor installer is unsupported.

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

## An update stops with an ownership or lock error

If a launcher is unrecognized, agx leaves it in place. Check the file before moving
or renaming it. Updates share a lock with other mutations. Scheduled updates
skip a busy lock and write a deferred entry to `~/.agx/logs/update.log`.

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
