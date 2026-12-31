import path from 'node:path';
import type { ToolAdapter } from '../core/contracts.js';
import { parseJsonLines, pathEntry, readJsonLoose, sourceEnvOr } from '../core/system.js';
import { leadingCommand, hasFlag, inspectNpmTool, npmBinPath } from './index.js';

const MANAGEMENT_SUBCOMMANDS = new Set(['upgrade', 'update', 'uninstall', 'service', 'auth', 'debug', 'completion']);

interface OpenCodeEvent {
  type?: string;
  error?: { message?: string; type?: string };
  part?: { text?: string };
  properties?: { info?: { role?: string; modelID?: string; variant?: string } };
}

export const opencodeAdapter: ToolAdapter = {
  name: 'opencode',
  title: 'OpenCode',
  kind: 'npm',
  pkg: '@opencode/cli',
  legacyPkg: 'opencode-ai',
  binName: 'opencode',
  versionArgs: ['--version'],

  resolveBin: layout => npmBinPath(layout, 'opencode', 'opencode'),
  installDir: layout => layout.appDir('opencode'),
  inspect: layout => inspectNpmTool(opencodeAdapter, layout),

  describePaths(layout, cwd) {
    const cfgDir = layout.opencodeConfigDir();
    const dataDir = layout.opencodeDataDir();
    const cacheDir = layout.opencodeCacheDir();
    const stateDir = layout.opencodeStateDir();
    const cwdPath = path.resolve(cwd || process.cwd());
    const xdgCfgSrc = sourceEnvOr(layout.env, 'OPENCODE_CONFIG_DIR', sourceEnvOr(layout.env, 'XDG_CONFIG_HOME'));
    const xdgDataSrc = sourceEnvOr(layout.env, 'XDG_DATA_HOME');
    const xdgCacheSrc = sourceEnvOr(layout.env, 'XDG_CACHE_HOME');
    const xdgStateSrc = sourceEnvOr(layout.env, 'XDG_STATE_HOME');
    const list = [];
    if (layout.env.OPENCODE_CONFIG) {
      list.push(
        pathEntry('User settings', 'Settings override', layout.env.OPENCODE_CONFIG, {
          source: 'environment variable OPENCODE_CONFIG',
        }),
      );
    }
    const db = layout.env.OPENCODE_DB || 'opencode.db';
    list.push(
      pathEntry('User settings', 'Settings (JSON)', path.join(cfgDir, 'opencode.json'), { source: xdgCfgSrc }),
      pathEntry('User settings', 'Settings (JSONC)', path.join(cfgDir, 'opencode.jsonc'), { source: xdgCfgSrc }),
      pathEntry('User settings', 'Config directory', cfgDir, { source: xdgCfgSrc }),
      pathEntry('Data and sessions', 'Data directory', dataDir, { source: xdgDataSrc }),
      pathEntry('Data and sessions', 'Database', db === ':memory:' ? null : path.resolve(dataDir, db), {
        source: sourceEnvOr(layout.env, 'OPENCODE_DB', xdgDataSrc),
        note: db === ':memory:' ? 'In-memory database' : '',
      }),
      pathEntry('Data and sessions', 'Logs', path.join(dataDir, 'log'), { source: xdgDataSrc }),
      pathEntry('Data and sessions', 'Repository data', path.join(dataDir, 'repos'), { source: xdgDataSrc }),
      pathEntry('Logs and cache', 'Cache', cacheDir, { source: xdgCacheSrc }),
      pathEntry('Logs and cache', 'State', stateDir, { source: xdgStateSrc }),
      pathEntry('Skills and extensions', 'Skills', path.join(cfgDir, 'skills'), { source: xdgCfgSrc }),
      pathEntry('Skills and extensions', 'Plugins', path.join(cfgDir, 'plugins'), { source: xdgCfgSrc }),
      pathEntry('Skills and extensions', 'Agents', path.join(cfgDir, 'agents'), { source: xdgCfgSrc }),
      pathEntry('Skills and extensions', 'Commands', path.join(cfgDir, 'commands'), { source: xdgCfgSrc }),
      pathEntry('Project settings', 'Project settings (JSON)', path.join(cwdPath, 'opencode.json'), {
        source: 'project directory',
      }),
      pathEntry('Project settings', 'Project settings (JSONC)', path.join(cwdPath, 'opencode.jsonc'), {
        source: 'project directory',
      }),
      pathEntry('Project settings', 'Project directory', path.join(cwdPath, '.opencode'), {
        source: 'project directory',
      }),
      pathEntry('MCP', 'MCP settings', path.join(cfgDir, 'opencode.json'), {
        source: xdgCfgSrc,
        note: 'MCP settings are in the main config',
      }),
    );
    return list;
  },

  notes: () => [],
  isManagementCommand: args => {
    const cmd = leadingCommand(args);
    return Boolean(cmd && MANAGEMENT_SUBCOMMANDS.has(cmd));
  },

  applyAntiAutoUpdateEnv(env) {
    if (!env.OPENCODE_DISABLE_AUTOUPDATE) env.OPENCODE_DISABLE_AUTOUPDATE = '1';
  },

  prepareProviderLaunch({ args, env, layout, provider, key }) {
    if (provider.envKey && !env[provider.envKey]) env[provider.envKey] = key;
    if (!env.OPENCODE_CONFIG_CONTENT && !env.OPENCODE_CONFIG) {
      let obj = readJsonLoose<Record<string, unknown>>(path.join(layout.assetsDir, 'opencode-defaults.json'));
      if (obj) {
        if (env.AGX_VERIFY_NO_TOOLS === '1') {
          obj = structuredClone(obj);
          const agents = (obj.agents as Record<string, Record<string, unknown>>) || {};
          agents.build = agents.build || {};
          agents.build.permissions = [{ action: '*', resource: '*', effect: 'deny' }];
          obj.agents = agents;
        }
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify(obj);
      }
    }
    const out = [...args];
    if (!hasFlag(args, ['--standalone', '--server'])) {
      out.unshift('--standalone');
    }
    return { args: out, env };
  },

  createVerifyPlan: () => ({
    args: ['run', '--format', 'json', 'Reply with the single word OK.'],
    cleanup: () => {},
  }),

  parseVerifyOutput(stdout) {
    const events = parseJsonLines<OpenCodeEvent>(stdout);
    let text = '';
    let model: string | null = null;
    let effort: string | null = null;
    for (const ev of events) {
      const info = ev.properties?.info;
      if (ev.type === 'message.updated' && info?.role === 'assistant') {
        if (typeof info.modelID === 'string') model = info.modelID;
        if (typeof info.variant === 'string') effort = info.variant;
      }
      if (ev.type === 'error') {
        return { ok: false, detail: ev.error?.message || ev.error?.type || 'OpenCode returned an error' };
      }
      if (ev.type === 'text' && typeof ev.part?.text === 'string') {
        text += ev.part.text;
      }
    }
    if (!text.trim()) return { ok: false, detail: 'No assistant text' };
    return { ok: true, model, text: text.trim(), effort };
  },
};
