# agx

Manage agy, Claude Code, Codex, OpenCode, and Pi on Linux, macOS, and Windows.
Inspect launchers, find a tool’s settings and sessions, and update
the tools you manage. Each CLI keeps its own configuration and data.

[Quick start](#quick-start) · [Commands](#commands) · [Troubleshooting](docs/ISSUES.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

## Quick start

Use **Node.js 22.19.0 or newer** with npm on Linux, macOS, or Windows.
Run setup as the user who will use the tools.

**Before the first npm release**, download the agx package from a trusted
source and run this command in the directory containing the archive.

```sh
npx -y ./74percent-agx-1.0.0.tgz init
```

Once the package is published, the same setup works directly from npm.

```sh
npx -y @74percent/agx@latest init
```

Enter your [DeepSeek API key](#optional-deepseek-setup) at the hidden prompt,
or add `--provider none` to use the tools with their own authentication.
Add `--dry-run` to preview setup without deploying agx.

Setup installs agx under `~/.agx`, checks enabled tools, configures PATH,
and schedules daily tool updates. Open a new terminal and run

```sh
agx list
agx info codex
agx doctor
```

Rerun the one-line setup with a newer package to upgrade agx itself.
Daily commands use the installed copy and work independently of the npm cache.
See [Contributing](CONTRIBUTING.md#development) to build from source.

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
During setup, `agx init` shows the current step and elapsed time. Claude Code
downloads show a percentage when the size is known. Redirected stderr gets one
line per step. Previews may query release services. They skip installation, credential prompts,
and scheduling. `--no-schedule` leaves any existing schedule in place.

Use `agx --help` for syntax and `agx --version` for the manager version.
Exit codes are `0` for success, `1` for operational errors, `2` for invalid
usage, and `130` for a cancelled key prompt.

## What agx manages

| Tool | Installation and updates | Effect of `agx remove` |
| --- | --- | --- |
| `agy` | Vendor installer and vendor updates | Keep the native installation |
| `claude` | Native Claude Code release verified against the official SHA-256 manifest | Keep the native installation |
| `codex` | npm · `@openai/codex` | Run npm uninstall |
| `opencode` | npm · `@opencode/cli` | Run npm uninstall |
| `pi` | npm · `@earendil-works/pi-coding-agent` | Run npm uninstall |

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
