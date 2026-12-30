# agx

Inspect and manage Pi, OpenCode, Codex, Claude Code, and agy from one terminal on
**Linux (incl. WSL), macOS, and Windows**. Each tool keeps its own configuration, history,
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

Inspection reads filesystem metadata and package manifests only. It does not launch vendor
binaries, contact a provider, or read vendor credential files.

## Deploy

| Platform | Command | Default entry |
| --- | --- | --- |
| Linux / WSL | `npm run deploy:ubuntu` | `~/.agx/bin/agx` |
| macOS | `npm run deploy:macos` | `~/.agx/bin/agx` |
| Windows | `npm run deploy:windows` | `%USERPROFILE%\.agx\bin\agx.cmd` |

Set `AGX_HOME` to a dedicated directory to override `~/.agx`. Launchers and scheduled
updates use the installation they belong to. Deployment stages dependencies before
replacing the manager library and stops if it cannot identify the existing library.

On first use, invoke the full entry path in the table with `init` to configure PATH.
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

Tools: `pi`, `opencode`, `codex`, `claude`, `agy`. Providers: `deepseek`, `none`.
Exit codes: `0` success, `1` operational failure, `2` invalid usage, `130` cancelled prompt.

## Platform backends

| Capability | Linux / WSL | macOS | Windows |
| --- | --- | --- | --- |
| Credentials (no plaintext) | `secret-tool` → `systemd-creds` | macOS Keychain (`security -i`) | Windows DPAPI (`.dpapi`) |
| Launchers | `/bin/sh` + native symlink | `/bin/sh` + native symlink | `.cmd` + `.ps1` shims |
| PATH setup | `.profile` / `.bashrc` / `.zshrc` / Fish | Same + `.bash_profile` / `.zprofile` | User `PATH` |
| Process-in-use check | `/proc` | `lsof -t +D` | `Get-CimInstance Win32_Process` |
| Auto-updates | `systemd --user` timer → `crontab` | `launchd` LaunchAgent → `crontab` | Task Scheduler (`AgxUpdate`) |

## License

[MIT](LICENSE). Vendor tools and services have their own terms.
