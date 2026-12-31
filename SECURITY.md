# Security reporting

For an issue that could expose secrets or cause data loss, use GitHub's **Report a
vulnerability** option in the repository's Security tab if available. If private reporting
is unavailable, ask the maintainers for a private contact channel without posting sensitive details.

Include the affected revision, platform, and a minimal reproduction with synthetic data.
Keep private paths, logs, configuration files, and session content out of public issues.
If a secret was exposed, revoke it with its provider.

## Trust boundaries

Installation and updates run third-party software under the current user account.
Review the tool sources and use a trusted registry. Launchers inherit the current user
environment. Treat project settings and plugins as code running with your permissions.
Use a disposable environment when testing installation, removal, and updates.

Review `agx doctor --json` and `agx info` output for personal paths before sharing it.
Never paste secrets into a command line, public issue, or screenshot.
