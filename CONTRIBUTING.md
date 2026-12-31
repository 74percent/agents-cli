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
The deployment check uses a temporary home and runs the packed CLI offline.
Linux also runs integration tests with local HTTP fixtures and offline npm.
The suite needs no provider key. Run live installations and scheduler changes
only in a disposable account.

### Try a local build

```sh
npm pack
npx -y ./74percent-agx-1.0.0.tgz init --provider none --dry-run
```

Remove `--dry-run` to install the manager and enabled tools. To deploy only the
manager from a checkout, run `npm run deploy`. To inspect without installing,
run `node dist/cli.js list` after a build.

`npm pack` builds two standalone entry points and includes their dependency
licenses in `dist/NOTICE`. The package has no install scripts or external runtime
dependencies. Review the file list with `npm pack --dry-run` before publishing.
For the published CLI, follow the [Quick start](README.md#quick-start).

### Releasing

Create a version tag on `main` and push it:

```sh
git tag -a v1.2.3 -m "agx 1.2.3"
git push origin v1.2.3
```

The Release workflow runs `npm run check`, packages the built CLI and assets,
writes SHA-256 checksums, and creates a GitHub Release. The curl and PowerShell
installers use the latest stable asset names (`agx.tar.gz`, `agx.zip`); pinned
installs use `AGX_VERSION` with tag-specific assets (`agx-v1.2.3.tar.gz`, `agx-v1.2.3.zip`).

### Release history

The [npm 1.0.0 package](https://www.npmjs.com/package/@74percent/agx/v/1.0.0)
was built from [`c0fde94`](https://github.com/74percent/agents-cli/commit/c0fde94b073d4cb714229992307e693d4180db4d).
The earlier Git tag `v1.0.0` predates npm packaging.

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
