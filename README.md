# agx

Inspect and manage Pi, OpenCode, Codex, Claude Code, and agy from one terminal on
**Linux, macOS, and Windows**. Each tool keeps its own configuration, history,
and data directories.

Requires Node.js 22.19 or newer and npm. Written in strict TypeScript (`src/` → `dist/`).

## Build and inspect

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
node dist/cli.js list
node dist/cli.js info codex --json
node dist/cli.js doctor
```

`list` and `info` inspect files and package manifests. `doctor` also checks the operating
system's credential services. These commands do not launch vendor tools, contact a
provider, or read vendor credentials.

## Deploy

Run `npm run deploy` on Linux, macOS, or Windows. agx uses the current operating
system's tools and services. The entry point is `~/.agx/bin/agx` on Linux and macOS
or `%USERPROFILE%\.agx\bin\agx.cmd` on Windows.

agx always uses `~/.agx` under the current user profile. Deployment, launchers and
scheduled updates share this location. Vendor configuration and data stay in their
original locations. Deployment stages dependencies and checks the existing library
before replacing it.

On first use, invoke the full entry path above with `init` to configure PATH.
Open a new terminal to use the short command. `--dry-run` may contact release services
but skips vendor execution, credential prompts, installation, and scheduling.

```sh
agx init
agx list
```

For tool management without configuring an API key:

```sh
agx init --provider none
agx init --no-key --no-schedule
```

## Commands

| Command | Purpose |
| --- | --- |
| `agx init [--no-key] [--no-schedule] [--provider <id>] [--dry-run]` | Optional provider setup, install/repair enabled tools, register updates |
| `agx list [--paths] [--json]` | Show versions, status, conflicts, and last update results |
| `agx info <tool> [--json]` | Inspect one tool, its launcher, PATH conflicts, and updater |
| `agx install <tool> [--dry-run]` | Install, repair, or re-enable one tool |
| `agx update [tool] [--dry-run]` | Check one or all managed installations |
| `agx remove <tool> [--dry-run]` | Uninstall a managed npm package or unbind a native tool |
| `agx auth <status\|set\|remove> [--provider <id>]` | Manage stored provider credentials |
| `agx doctor [--json]` | Diagnose platform, Node.js, PATH conflicts, lock, backups, and scheduler |

A managed tool stays enrolled if its binary disappears or a repair fails. The next
scheduled update retries the repair. Use `agx remove <tool>` to opt out and
`agx install <tool>` to re-enable it. The JSON output of `list` and `info` reports
`managed` separately from `installed`. If removal is interrupted, `removalPending`
remains true. Both `init` and automatic updates skip the tool until you retry
`agx remove <tool>` or successfully run `agx install <tool>`. agx reads older state files and writes
schema version 3 on the next change. It checks installation and launcher status
directly on disk.

agx checks an existing Claude entry against the official release manifest before
managing it. If verification fails, the entry stays in place. An adopted release
file remains on disk when agx later switches the launcher to a newer version.

After a Claude upgrade, agx retries cleanup of busy older releases on later updates,
including checks that reuse the current version. It only removes recorded files
whose content still matches the expected checksum.

Tools: `pi`, `opencode`, `codex`, `claude`, `agy`. Providers: `deepseek`, `none`.
Exit codes: `0` success, `1` operational failure, `2` invalid usage, `130` cancelled prompt.

agx keeps the current agy executable across PATH changes. If it disappears, a
full update looks for a replacement. The version stays unknown until
`agx install agy` checks the replacement. `agx remove agy` only unbinds it.

On Linux the agy installer requires glibc, Bash, and either curl or wget. On
musl systems, agx reports that agy is unsupported and continues managing the other tools.

## Platform backends

| Capability | Linux | macOS | Windows |
| --- | --- | --- | --- |
| Credentials (no plaintext) | Secret Service → `systemd-creds --user` | macOS Keychain (`security -i`) | Windows DPAPI (`.dpapi`) |
| Launchers | `/bin/sh` + native symlink | `/bin/sh` + native symlink | `.cmd` + `.ps1` shims |
| PATH setup | `.profile` / `.bashrc` / `.zshrc` / Fish | Same + `.bash_profile` / `.zprofile` | User `PATH` |
| Process-in-use check | `/proc` | `lsof -t +D` | `Get-CimInstance Win32_Process` |
| Auto-updates | `systemd --user` timer → `crontab` | `launchd` LaunchAgent → `crontab` | Task Scheduler (`AgxUpdate`) |

### DeepSeek credentials

Run `agx auth status` to check where agx stores the key. Use `agx auth set` to enter
it interactively and `agx auth remove` to clear it. agx never falls back to plaintext.

For a new key on Linux, agx prefers an unlocked, persistent Secret Service keyring.
If no persistent keyring is available, agx tests whether `systemd-creds --user` can
encrypt and decrypt data.

A locked keyring needs to be unlocked before you retry. agx keeps using the original
store for keys it saves, even if another backend becomes available later. See
[credential troubleshooting](docs/ISSUES.md#key-prompt-is-skipped-or-credential-lookup-fails)
for prerequisites and recovery steps.

### Model checks

When you save a new DeepSeek key during `agx init`, agx tests connectivity through
each enabled, supported CLI. The defaults are `deepseek-flash` and `high`. Each field
is labeled `reported` when the CLI returns it or `configured` when agx displays the
requested value. A successful response alone cannot confirm the reasoning effort.

## License

[MIT](LICENSE). Vendor tools and services have their own terms.
