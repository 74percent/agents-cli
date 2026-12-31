# Contributing to agx

Keep each change focused on one observable behavior. For a bug, include a
minimal reproduction, expected behavior, and a regression test. Report sensitive
issues through the [security policy](SECURITY.md).

## Development

Use Node.js 22.19.0 or newer and npm. From the repository root, run

```sh
npm ci --ignore-scripts
npm run check
node tests/deploy.mjs
git diff --check
```

`npm run check` checks formatting and types, builds the CLI, and runs the tests.
The deployment check uses a temporary home and needs npm registry access.
Linux also runs integration tests with local HTTP fixtures and offline npm.
The suite needs no provider key. Run live installations and scheduler changes
only in a disposable account.

## Code conventions

- Use English for code, comments, terminal output, tests, and documentation.
- Use strict TypeScript and ESM. Keep the `.js` suffix on local imports.
- Run `npm run format` before submitting. Prettier handles source, scripts, and tests.
- Keep argument handling in `src/cli.ts` and lifecycle decisions in `src/services.ts`.
  Put vendor rules in `src/adapters/`, installation steps in `src/installers/`,
  and operating system integrations in `src/platform/`.
- Check the current system’s capabilities. Avoid assumptions about how it was started.
- Keep `list` and `info` read-only. Verify ownership before replacing files.
  Preserve vendor settings, credentials, sessions, and unrelated installations.

## Pull requests

Describe what changed for users and list the platforms and checks you ran.
For lifecycle changes, test interrupted operations and recovery as well as
success. Use temporary homes and synthetic data. Update the help text and
[README](README.md) together when a command changes.

Contributions are licensed under the [MIT license](LICENSE).
