import fs from 'node:fs';
import path from 'node:path';
import type { ToolAdapter } from '../core/contracts.js';
import { findDbFiles, parseJsonLines, pathEntry, sourceEnvOr, tomlValue } from '../core/system.js';
import { anyConfigArg, leadingCommand, hasFlag, inspectNpmTool, npmBinPath } from './index.js';

const MANAGEMENT_SUBCOMMANDS = new Set([
  'login',
  'logout',
  'update',
  'app',
  'completion',
  'mcp',
  'plugin',
  'debug',
  'doctor',
  'sandbox',
]);

interface CodexEvent {
  type?: string;
  payload?: { model?: string; effort?: string };
  message?: string;
  error?: { message?: string };
  item?: { type?: string; text?: string; content?: Array<{ text?: string }> };
}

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
  isManagementCommand: args => {
    const cmd = leadingCommand(args);
    return Boolean(cmd && MANAGEMENT_SUBCOMMANDS.has(cmd));
  },
  applyAntiAutoUpdateEnv: () => {},

  prepareProviderLaunch({ args, env, layout, provider, key }) {
    if (provider.envKey && !env[provider.envKey]) env[provider.envKey] = key;
    const explicitModel = hasFlag(args, ['-m', '--model']) || Boolean(anyConfigArg(args, k => k === 'model'));
    const explicitEffort = Boolean(anyConfigArg(args, k => k === 'model_reasoning_effort'));
    const explicitProvider = Boolean(anyConfigArg(args, k => k === 'model_provider'));
    const explicitCatalog = Boolean(anyConfigArg(args, k => k === 'model_catalog_json'));
    const cfg: string[] = [];
    const add = (k: string, v: unknown) => cfg.push('-c', `${k}=${tomlValue(v)}`);
    if (!explicitProvider) add('model_provider', provider.id);
    if (!explicitModel && provider.defaultModel) add('model', provider.defaultModel);
    if (!explicitEffort && provider.defaultEffort) add('model_reasoning_effort', provider.defaultEffort);
    if (!explicitCatalog) {
      const catalog = path.join(layout.assetsDir, 'codex-deepseek-models.json');
      if (fs.existsSync(catalog)) add('model_catalog_json', catalog);
    }
    add(`model_providers.${provider.id}.name`, provider.id);
    if (provider.baseUrl) add(`model_providers.${provider.id}.base_url`, provider.baseUrl);
    add(`model_providers.${provider.id}.wire_api`, 'responses');
    if (provider.envKey) add(`model_providers.${provider.id}.env_key`, provider.envKey);
    return { args: [...cfg, ...args], env };
  },

  createVerifyPlan: () => ({
    args: [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--web-search',
      'disabled',
      '--json',
      'Reply with the single word OK.',
    ],
    cleanup: () => {},
  }),

  parseVerifyOutput(stdout) {
    const events = parseJsonLines<CodexEvent>(stdout);
    let text = '';
    let failure: string | null = null;
    let sawTurnCompleted = false;
    let model: string | null = null;
    let effort: string | null = null;
    for (const ev of events) {
      const type = ev.type || '';
      if (type === 'error') failure = ev.message || 'Codex returned an error';
      if (type === 'turn.failed') failure = ev.error?.message || failure || 'Codex turn failed';
      if (type === 'turn.completed') sawTurnCompleted = true;
      if (type === 'turn_context') {
        if (typeof ev.payload?.model === 'string') model = ev.payload.model;
        if (typeof ev.payload?.effort === 'string') effort = ev.payload.effort;
      }
      if (type === 'item.completed' && ev.item) {
        if (typeof ev.item.text === 'string' && ev.item.type !== 'reasoning') text += ev.item.text;
        if (Array.isArray(ev.item.content)) {
          for (const c of ev.item.content) {
            if (typeof c?.text === 'string') text += c.text;
          }
        }
      }
    }
    if (failure) return { ok: false, detail: failure };
    if (!sawTurnCompleted || !text.trim()) {
      return { ok: false, detail: 'Codex did not return a completed turn' };
    }
    return { ok: true, model, text: text.trim().slice(0, 200), effort };
  },
};
