import fs from 'node:fs';
import path from 'node:path';
import type { ToolAdapter } from '../core/contracts.js';
import { findDbFiles, pathEntry, sourceEnvOr } from '../core/system.js';
import { inspectNpmTool, npmBinPath } from './index.js';

export const codexAdapter: ToolAdapter = {
  name: 'codex',
  title: 'Codex',
  kind: 'npm',
  pkg: '@openai/codex',
  binName: 'codex',
  versionArgs: ['--version'],

  resolveBin: layout => npmBinPath(layout, 'codex', 'codex'),
  installDir: layout => layout.appDir('codex'),
  inspect: layout => inspectNpmTool(codexAdapter, layout),

  describePaths(layout, cwd) {
    const dir = layout.codexHome();
    const src = sourceEnvOr(layout.env, 'CODEX_HOME');
    const cwdPath = path.resolve(cwd || process.cwd());
    const list = [
      pathEntry('User settings', 'Settings', path.join(dir, 'config.toml'), { source: src }),
      pathEntry('User settings', 'Model catalog', path.join(dir, 'models.json'), { source: src }),
      pathEntry('User settings', 'Config directory', dir, { source: src }),
      pathEntry('Data and sessions', 'Sessions', path.join(dir, 'sessions'), { source: src }),
      pathEntry('Data and sessions', 'Input history', path.join(dir, 'history.jsonl'), { source: src }),
      pathEntry('Data and sessions', 'Credentials', path.join(dir, 'auth.json'), {
        source: src,
        note: 'path only, contents not read',
      }),
      pathEntry('Logs and cache', 'Logs', path.join(dir, 'log'), { source: src }),
      pathEntry('Skills and extensions', 'Skills', path.join(dir, 'skills'), { source: src }),
      pathEntry('Skills and extensions', 'Plugins', path.join(dir, 'plugins'), { source: src }),
      pathEntry('Skills and extensions', 'Prompt templates', path.join(dir, 'prompts'), { source: src }),
      pathEntry('MCP', 'MCP settings', path.join(dir, 'config.toml'), {
        source: src,
        note: 'MCP settings are in config.toml',
      }),
      pathEntry('Project settings', 'Project directory', path.join(cwdPath, '.codex'), { source: 'project directory' }),
    ];
    for (const db of findDbFiles(dir, { maxDepth: 3 })) {
      list.push(
        pathEntry('Data and sessions', 'SQLite (discovered)', db, {
          source: src,
          note: 'path only, contents not read',
        }),
      );
    }
    return list;
  },

  notes: () => [],
  applyAntiAutoUpdateEnv: () => {},
  prepareProbeHome(home) {
    // Codex warns unless the default CODEX_HOME directory exists outside the system temporary directory.
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  },
};
