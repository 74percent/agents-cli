# agx

Manage Pi, OpenCode, Codex, Claude Code, and agy on Linux, macOS, and Windows.
Inspect launchers, find a tool’s settings and sessions, and update
the tools you manage. Each CLI keeps its own configuration and data.

[Quick start](#quick-start) · [Commands](#commands) · [Troubleshooting](docs/ISSUES.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

## Quick start

You need **Node.js 22.19.0 or newer** and **npm**. Run the following commands
as the user who will run the tools. No API key is required for inspection.

```sh
git clone https://github.com/74percent/agents-cli.git
cd agents-cli
npm ci --ignore-scripts
npm run build
node dist/cli.js list
node dist/cli.js info codex
```

`list` and `info` inspect local files without starting vendor programs. A PATH
conflict means agx found another entry for the same command. Use `info` to see
the paths side by side.

### Install the manager

```sh
npm run deploy
```

This installs agx under `~/.agx` in your user profile. It leaves tool installation
and PATH setup to `init`. Run the first command below to preview the changes.
Run the second to install enabled tools, configure PATH, and register daily updates.

**Linux and macOS**

```sh
~/.agx/bin/agx init --provider none --dry-run
~/.agx/bin/agx init --provider none
```

**Windows PowerShell**

```powershell
& "$HOME\.agx\bin\agx.cmd" init --provider none --dry-run
& "$HOME\.agx\bin\agx.cmd" init --provider none
```

Open a new terminal. Use the familiar tool commands for everyday work.

```sh
agx list
agx info codex
agx update --dry-run
agx doctor
```

To enable [DeepSeek](#optional-deepseek-setup) during setup, omit `--provider none`.
To upgrade agx itself, update your checkout, run `npm ci --ignore-scripts`,
then run `npm run deploy` again.

## Commands

| Command | What it does |
| --- | --- |
| `agx list [--paths] [--json]` | Show versions, status, PATH conflicts, and last update results |
| `agx info <tool> [--json]` | Locate the launcher, executable, settings, sessions, and logs |
| `agx doctor [--json]` | Check PATH, credential services, recorded schedule, and locks |
| `agx init [--provider <id>] [--no-key] [--no-schedule]` | Set up enabled tools and optional provider defaults |
| `agx install <tool>` | Install, repair, or re-enable one tool |
| `agx update [tool]` | Check one managed tool or all managed tools |
| `agx remove <tool>` | Uninstall a managed npm package or unbind a native tool |
| `agx auth <status\|set\|remove> [--provider <id>]` | Check, replace, or clear a saved key |

Add `--dry-run` to `init`, `install`, `update`, or `remove` to preview changes.
Previews may query release services. They skip installation, credential prompts,
and scheduling. `--no-schedule` leaves any existing schedule in place.

Use `agx --help` for syntax and `agx --version` for the manager version.
Exit codes are `0` for success, `1` for operational errors, `2` for invalid
usage, and `130` for a cancelled key prompt.

## What agx manages

| Tool | Installation and updates | Effect of `agx remove` |
| --- | --- | --- |
| `pi` | npm · `@earendil-works/pi-coding-agent` | Run npm uninstall |
| `opencode` | npm · `@opencode/cli` | Run npm uninstall |
| `codex` | npm · `@openai/codex` | Run npm uninstall |
| `claude` | Native Claude Code release verified against the official SHA-256 manifest | Keep the native installation |
| `agy` | Vendor installer and vendor updates | Keep the native installation |

agx keeps one active installation per managed tool. It checks the npm `latest`
tag and skips prereleases and incompatible builds. It stages replacements and
defers updates when it detects an active process. Unrelated installations stay in
place. On Linux, the agy installer needs glibc, Bash, and curl or wget.

Removal drops the agx launcher and opts the tool out of future setup and updates.
Settings, sessions, and credentials remain in place. Run `agx install <tool>`
to opt back in. If removal stops midway, retry `agx remove <tool>`.

In JSON output, `installed` describes files on disk and `managed` describes
enrollment. `removalPending` marks an interrupted removal. See
[troubleshooting](docs/ISSUES.md) for missing versions and repair steps.

## Optional DeepSeek setup

Run `agx init` in an interactive terminal to enter a DeepSeek key at the hidden
prompt. Defaults are `deepseek-flash` and `high` reasoning effort. Validation
and connectivity checks send requests that may incur API charges.

- `agx init --provider none` turns off managed provider defaults and keeps the saved key.
- `agx init --no-key` skips the prompt. An existing key can still be used.
- `agx auth status` checks the store. Use `agx auth set` to replace a key or
  `agx auth remove` to delete it from the store.

agy uses its own login. Other tools may honor existing credentials or explicit
options. The setup summary labels values returned by a CLI as `reported` and
requested defaults as `configured`. A successful response alone cannot verify
the reasoning effort.

| System | Credential storage | Scheduled updates |
| --- | --- | --- |
| Linux | Secret Service or `systemd-creds --user` | systemd user timer or cron |
| macOS | Keychain | launchd or cron |
| Windows | Current-user DPAPI | Task Scheduler |

agx has no plaintext storage fallback. See [credential troubleshooting](docs/ISSUES.md#key-prompt-is-skipped-or-credential-lookup-fails)
and the [security policy](SECURITY.md) before sharing diagnostics.

## License

[MIT](LICENSE). The managed tools and services have their own terms.
