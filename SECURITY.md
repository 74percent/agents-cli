# Security reporting

For an issue that could expose credentials or cause data loss, use GitHub's **Report a
vulnerability** option in the repository's Security tab if available. If private reporting
is unavailable, ask the maintainers for a private contact channel without posting sensitive details.

Include the affected revision, platform, and a minimal reproduction with synthetic data.
Keep API keys, private paths, logs, configuration files, and session content out of public issues.
If a credential was exposed, revoke it with its provider.

## Trust boundaries

Installation and updates run third-party software under the current user account.
Review the tool sources and use a trusted registry. Launchers can pass credentials to
child processes. Treat project settings and plugins as code running with your permissions.
Use a disposable environment when testing installation, removal, and credential handling.

The key prompt validates a new key with DeepSeek. During setup, supported CLIs
can also send short test requests. Never paste an API key into a command line,
public issue, or screenshot. Review `agx doctor --json` and `agx info` output for
personal paths before sharing it.

Optional AI recovery sends structured facts to the official DeepSeek endpoint.
The saved key is used only for authentication. Diagnostic requests exclude
paths, logs, configuration, environment values and session data. agx accepts
only a read-only diagnosis identifier. The model cannot supply commands, paths,
arguments, edits, deletion targets or a different provider.
