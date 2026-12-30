# Contributing

Use English for source comments, command output, tests, and documentation.
Keep changes focused and include a regression test for a behavior change.

## Local checks

Use Node.js 26 or newer and npm from the same installation.

```sh
npm ci --ignore-scripts
npm test
git diff --check
```

The portable tests cover inspection, argument handling, release selection, and the model catalog.
Linux also runs integration tests with temporary homes, local HTTP fixtures, and offline npm.
The suite requires no provider key. Run deployment and live vendor checks only in a disposable
environment. Avoid changing the home directory of an active development session.

## Design expectations

- Keep `list` and `info` read-only. Report missing or uncertain data explicitly.
- Use an official package manager for uninstalling packages. Verify ownership first.
- Preserve user configuration, credentials, history, and third-party installations.
- Test updates with an existing installation, a network failure, and an active process.
- Use platform-neutral paths in examples. Never include real logs, keys, or private configurations.

Describe observable behavior, supported platforms, and the checks you ran in your pull request.
Changes are contributed under the [MIT license](LICENSE).
