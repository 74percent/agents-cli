# Contributing to agx

Keep each change focused on one observable behavior. For a bug, include a
minimal reproduction, expected behavior, and a regression test. Report sensitive
issues through the [security policy](SECURITY.md).

Read the [behavior specification](docs/SPEC.md) before changing a command.
Update it first when changing observable behavior, then add regression tests.

## Development

Use Node.js 22.19.0 or newer and npm. Clone the project and run the checks.

```sh
git clone https://github.com/74percent/agents-cli.git
cd agents-cli
npm ci --ignore-scripts
npm run check
node tests/deploy.mjs
git diff --check
```

`npm run check` checks formatting and types, builds the CLI, and runs the tests.
The deployment check uses a temporary home and runs the deployed manager offline.
Linux also runs the full CLI integration tests with local HTTP fixtures and
offline npm; Windows and macOS run the same suite with POSIX-only shell and
symlink cases skipped, plus the platform-neutral smoke tests. The suite runs
offline with synthetic data. Before a release, run the real-machine plan in
[docs/TESTING.md](docs/TESTING.md).

### Try a local build

```sh
npm run build
node dist/cli.js init --dry-run
```

Remove `--dry-run` to install the manager and enabled tools. To deploy the
manager to `~/.agx` and put its launcher on PATH, run `npm run deploy`. To
inspect without installing, run `node dist/cli.js list` after a build.

`npm run build` produces two standalone entry points and includes their
dependency licenses in `dist/NOTICE`. The manager has no external runtime
dependencies. Review the build output before deploying.

### Release checklist

1. Merge the release changes into `main`.
2. Set the same version in `package.json` and `package-lock.json`.
3. Run `npm run check` and `node tests/deploy.mjs` on Linux, macOS, and Windows
   with Node.js 22 and 26. CI runs the same matrix.
4. Commit, tag the commit as `v<version>`, and push `main` and the tag. Do not
   publish the package to npm; it is marked private.

## Code conventions

- Use English for code, comments, terminal output, tests, and documentation.
- Use strict TypeScript and ESM. Keep the `.js` suffix on local imports.
- Run `npm run format` before submitting. Prettier handles source, scripts, and tests.
- Keep argument handling in `src/cli.ts` and lifecycle decisions in `src/services.ts`.
  Put vendor rules in `src/adapters/`, installation steps in `src/installers/`,
  and operating system integrations in `src/platform/`.
- Check the current system’s capabilities. Avoid assumptions about how it was started.
- Route host platform checks and skip presets through `tests/support.mjs`. Tests that
  simulate a POSIX platform or drive shell-script fixtures must skip on Windows;
  Windows-only tests use `skipUnlessWindows`. Fixtures must not require symlink
  privileges on Windows.
- Keep `list` and `info` read-only. Verify ownership before replacing files.
  Preserve vendor settings, sessions, and unrelated installations.

## Pull requests

Describe what changed for users and list the platforms and checks you ran.
For lifecycle changes, test interrupted operations and recovery as well as
success. Use temporary homes and synthetic data. Update the help text and
[README](README.md) together when a command changes.

Contributions are licensed under the [MIT license](LICENSE).
