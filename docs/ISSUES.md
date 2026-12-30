# Troubleshooting

## The shell finds a different installation

Run `agx doctor` or `agx info <tool>` to compare the managed launcher against other
entries on `PATH`. Open a new terminal after `agx init` so updated profile / User `PATH`
settings take effect. Unrelated installations are left intact.

## A version is missing or outdated

Read-only inspection uses npm manifests and the last recorded native version. Run
`agx update <tool>` (or `--dry-run` first) to check for a newer compatible release.
Close active sessions before retrying a deferred update.

## Automatic updates are unavailable

- **Linux / WSL**: check `systemctl --user status agx-update.timer` or `crontab -l`.
- **macOS**: check `launchctl print gui/$(id -u)/com.agx.update` or `crontab -l`.
- **Windows**: check `Get-ScheduledTask -TaskName AgxUpdate` in PowerShell.

Logs live in `~/.agx/logs/update.log` (rotated at 5 MB × 3).

## Key prompt is skipped or credential lookup fails

- Use an interactive terminal with a working backend: `secret-tool`/`systemd-creds` on Linux,
  Keychain on macOS, or DPAPI on Windows. There is no plaintext fallback.
- Check status with `agx auth status` or clear with `agx auth remove`.
- Never pass API keys as CLI arguments.

## A tool uses a different model or account

Pi prefers `auth.json` before a managed key. Claude respects existing Anthropic credentials.
If a config overrides `baseURL`/`ANTHROPIC_BASE_URL` to a non-official DeepSeek endpoint, the
launcher refuses to inject the managed key. `agy` always uses its own vendor login.

## Removal stops with an ownership or lock error

Verify the managed prefix and launcher with `agx info <tool>`. Ownership checks reject
unexpected manifests, linked prefix directories, and unrecognized launchers. Use
`agx doctor` to check for an active lock before retrying.
