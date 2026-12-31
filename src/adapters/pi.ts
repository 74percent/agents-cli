import path from 'node:path';
import type { ToolAdapter } from '../core/contracts.js';
import { pathEntry, sourceEnvOr } from '../core/system.js';
import { inspectNpmTool, leadingCommand, npmBinPath } from './index.js';

export const piAdapter: ToolAdapter = {
  name: 'pi',
  title: 'Pi',
  kind: 'npm',
  pkg: '@earendil-works/pi-coding-agent',
  binName: 'pi',
  versionArgs: ['--version'],

  resolveBin: layout => npmBinPath(layout, 'pi', 'pi'),
  installDir: layout => layout.appDir('pi'),
  inspect: layout => inspectNpmTool(piAdapter, layout),

  describePaths(layout, cwd) {
    const dir = layout.piAgentDir();
    const src = sourceEnvOr(layout.env, 'PI_CODING_AGENT_DIR');
    const cwdPath = path.resolve(cwd || process.cwd());
    const sessionDir = layout.env.PI_CODING_AGENT_SESSION_DIR || path.join(dir, 'sessions');
    return [
      pathEntry('User settings', 'Settings', path.join(dir, 'settings.json'), { source: src }),
      pathEntry('User settings', 'Model overrides', path.join(dir, 'models.json'), { source: src }),
      pathEntry('User settings', 'MCP settings', path.join(dir, 'mcp.json'), { source: src }),
      pathEntry('User settings', 'Keybindings', path.join(dir, 'keybindings.json'), { source: src }),
      pathEntry('Data and sessions', 'Data directory', dir, { source: src }),
      pathEntry('Data and sessions', 'Sessions', sessionDir, {
        source: sourceEnvOr(layout.env, 'PI_CODING_AGENT_SESSION_DIR', src),
      }),
      pathEntry('Data and sessions', 'Credentials', path.join(dir, 'auth.json'), {
        source: src,
        note: 'path only, contents not read',
      }),
      pathEntry('Data and sessions', 'Model cache', path.join(dir, 'models-store.json'), { source: src }),
      pathEntry('Skills and extensions', 'Extensions', path.join(dir, 'extensions'), { source: src }),
      pathEntry('Skills and extensions', 'Skills', path.join(dir, 'skills'), { source: src }),
      pathEntry('Skills and extensions', 'Prompt templates', path.join(dir, 'prompts'), { source: src }),
      pathEntry('Skills and extensions', 'Themes', path.join(dir, 'themes'), { source: src }),
      pathEntry('Project settings', 'Project settings', path.join(cwdPath, '.pi', 'settings.json'), {
        source: 'project directory',
      }),
      pathEntry('Project settings', 'Project MCP', path.join(cwdPath, '.pi', 'mcp.json'), {
        source: 'project directory',
      }),
      pathEntry('Project settings', 'Project directory', path.join(cwdPath, '.pi'), { source: 'project directory' }),
      pathEntry('Logs and cache', 'Logs', null, { source: 'unknown', unknown: true }),
    ];
  },

  notes: () => [],

  redirectUpdateCommand: args => {
    const cmd = leadingCommand(args);
    return cmd === 'update' && args.length === 1 ? ['update', 'pi'] : null;
  },

  applyAntiAutoUpdateEnv(env, layout) {
    if (!env.PI_SKIP_VERSION_CHECK) env.PI_SKIP_VERSION_CHECK = '1';
    if (!env.PI_SELF_UPDATE_COMMAND) env.PI_SELF_UPDATE_COMMAND = `${layout.managedBin('agx')} update pi`;
  },
};
