# agx

agx is a small, cross-platform manager for coding agent CLIs. Use the same
commands on Linux, macOS and Windows to manage agy, Claude Code, Codex,
OpenCode and Pi. Keep using each agent with its own settings and sessions.

[npm](https://www.npmjs.com/package/@74percent/agx) · [Why agx?](#why-agx) · [Commands](#commands) · [Troubleshooting](docs/ISSUES.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

## Quick start

On Linux, macOS, or Windows, use **Node.js 22.19.0 or newer** with npm.
Run this command as your regular user.

```sh
npx -y @74percent/agx@latest init
```

Enter your [DeepSeek API key](#optional-deepseek-setup) at the hidden prompt.
To keep each tool’s own authentication, append `--provider none`.
To preview changes first, append `--dry-run`.

Setup installs agx under `~/.agx`, checks enabled tools, configures PATH,
and schedules daily tool updates. On Linux, agy needs glibc, Bash, and curl or wget.

Open a new terminal and run `agx list` to check your tools. Use `agx info claude`
to locate a launcher, settings, and sessions. If your shell finds a different
installation, run `agx doctor`. If a download fails, retry just that tool with
`agx install <tool>`, for example `agx install claude`.

## Why agx?

Each agent has its own installer, update process and data directories.
agx gives you one place to answer the questions that come up when you use
several of them.

| Question | Command |
| --- | --- |
| What will change if I already have tools installed? | `agx init --dry-run` |
| Which versions are installed, and where are they? | `agx list --paths` |
| Where does Codex keep my settings and sessions? | `agx info codex` |
| Why does my shell launch a different copy of Claude? | `agx doctor` |
| How do I repair just Pi? | `agx install pi` |

### Small, consistent and clean

- **Cross-platform.** The same commands work on Linux, macOS and Windows.
  Each run manages only the current user and system. Inside WSL or a
  container, the host stays untouched.
- **Small by design.** One active version per tool, automatic update checks
  and no version switcher. Run `claude` or `codex` directly as usual.
- **Clean by default.** Rerun setup without accumulating PATH entries or
  scheduled tasks. Remove a tool without losing settings or sessions.
  agx reports any previous copy it cannot safely remove.

## Moving existing tools to agx

Run `agx init --dry-run` to preview a migration. Both `init` and
`install <tool>` check for previous installations. A working installation
in the target location is reused or upgraded. Before removing a recognized
copy, agx checks that the managed launcher reports the expected version.

agx uses `npm uninstall --global` for verified user packages. It also recognizes
Pi's release directory and matching standalone OpenCode binaries. Unrecognized
commands and shared installations stay in place. A retained copy alone
does not cause setup to fail. See
[migration details](docs/ISSUES.md#previous-installations) for limits and recovery.
Updates never migrate external installations.

## Updates

- **Tools** update daily by default. Run `agx update` to check now or
  `agx update codex` to update one tool. agy handles its own updates.
- **agx** upgrades when you rerun the Quick start command. Use the same provider
  option as before. Once installed, agx runs independently of the npm cache.

## Commands

| Command | What it does |
| --- | --- |
| `agx list [--paths] [--json]` | Show versions, status, PATH conflicts, and last update results |
| `agx info <tool> [--json]` | Locate the launcher, executable, settings, sessions, and logs |
| `agx doctor [--json]` | Check PATH, credential services, recorded schedule, and locks |
| `agx init [--provider <id>] [--no-key] [--no-schedule]` | Set up agx, enabled tools, and provider defaults |
| `agx install <tool>` | Install, repair, or re-enable one tool |
| `agx update [tool]` | Check one managed tool or all managed tools |
| `agx remove <tool>` | Uninstall one managed tool and keep user data |
| `agx auth <status\|set\|remove> [--provider <id>]` | Check, replace, or clear a saved key |

Add `--dry-run` to `init`, `install`, `update`, or `remove` to preview changes.
Previews may query release services. They skip installation, credential prompts,
and scheduling. `agx init --no-schedule` leaves any existing schedule in place.

Use `agx --help` for syntax and `agx --version` for the manager version.
Exit codes are `0` for success, `1` for operational errors, `2` for invalid
usage, and `130` for a cancelled key prompt.

## What agx manages

| Tool | Installation and updates | Effect of `agx remove` |
| --- | --- | --- |
| `agy` | Vendor installer and vendor updates | Remove the verified agx-installed executable |
| `claude` | Native Claude Code release verified against the official SHA-256 manifest | Remove the managed entry and verified version files |
| `codex` | npm · `@openai/codex` | Run npm uninstall |
| `opencode` | npm · `@opencode/cli` | Run npm uninstall |
| `pi` | npm · `@earendil-works/pi-coding-agent` | Run npm uninstall |

agx keeps one active installation per managed tool. It checks the npm `latest`
tag and skips prereleases and incompatible builds. It stages replacements and
defers updates when it detects an active process. Unrelated installations stay in
place.

`agx remove <tool>` removes the launcher, uninstalls files owned by agx, and
opts the tool out of setup and updates. Settings, sessions, and credentials
stay in place. Run `agx install <tool>` to opt back in.

Preview with `agx remove claude --dry-run`. If agx only linked an existing
installation, removal keeps it and reports `Unbound`. See
[removal troubleshooting](docs/ISSUES.md#removing-a-tool).

In JSON output, `installed` describes files on disk and `managed` describes
enrollment. `removalPending` marks an interrupted removal. See
[troubleshooting](docs/ISSUES.md) for missing versions and repair steps.

## Optional DeepSeek setup

Run `agx init` in an interactive terminal to enter a DeepSeek key at the hidden
prompt. Defaults are `deepseek-flash` and `high` reasoning effort. Validation
and connectivity checks send requests that may incur API charges.
With a saved key, `agx install <tool>` checks only that tool. It skips agy and
shows the saved model status without a new request when the previous check
passed and the installation and configuration are unchanged.
Automatic updates never run model checks.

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
