import path from 'node:path';
import type { AppLayout, ToolAdapter } from '../core/contracts.js';
import { isExecutableFile, pathEntry, sourceEnvOr } from '../core/system.js';
import { leadingCommand, inspectNpmTool, npmBinPath } from './index.js';

export function findVendorClaude(layout: AppLayout): string | null {
  const entry = layout.claudeVendorEntry();
  return isExecutableFile(entry, layout.platform) ? entry : null;
}

export const claudeAdapter: ToolAdapter = {
  name: 'claude',
  title: 'Claude Code',
  kind: 'npm',
  pkg: '@anthropic-ai/claude-code',
  binName: 'claude',
  versionArgs: ['--version'],
  findVendorEntry: findVendorClaude,
  resolveBin: layout => npmBinPath(layout, 'claude'),
  installDir: layout => layout.appDir('claude'),
  inspect: layout => inspectNpmTool(claudeAdapter, layout),

  describePaths(layout, cwd) {
    const dir = layout.claudeHome();
    const src = sourceEnvOr(layout.env, 'CLAUDE_CONFIG_DIR');
    const cwdPath = path.resolve(cwd || process.cwd());
    return [
      pathEntry('User settings', 'Settings', path.join(dir, 'settings.json'), { source: src }),
      pathEntry('User settings', 'Local settings', path.join(dir, 'settings.local.json'), { source: src }),
      pathEntry('User settings', 'Global state', path.join(layout.home, '.claude.json'), {
        source: 'default',
        note: 'Includes global state and MCP settings',
      }),
      pathEntry('User settings', 'Config directory', dir, { source: src }),
      pathEntry('Program and launchers', 'Vendor entry', layout.claudeVendorEntry(), { source: 'vendor default' }),
      pathEntry('Program and launchers', 'Vendor versions', layout.claudeVersionsDir(), { source: 'vendor default' }),
      pathEntry('Logs and cache', 'Vendor cache', layout.claudeCacheDir(), { source: 'vendor default' }),
      pathEntry('Logs and cache', 'Vendor state', layout.claudeStateDir(), { source: 'vendor default' }),
      pathEntry('Data and sessions', 'Project sessions', path.join(dir, 'projects'), { source: src }),
      pathEntry('Data and sessions', 'Sessions', path.join(dir, 'sessions'), { source: src }),
      pathEntry('Data and sessions', 'History', path.join(dir, 'history.jsonl'), { source: src }),
      pathEntry('Data and sessions', 'Telemetry', path.join(dir, 'telemetry'), { source: src }),
      pathEntry('Skills and extensions', 'Skills', path.join(dir, 'skills'), { source: src }),
      pathEntry('Skills and extensions', 'Plugins', path.join(dir, 'plugins'), { source: src }),
      pathEntry('Skills and extensions', 'Agents', path.join(dir, 'agents'), { source: src }),
      pathEntry('Skills and extensions', 'Commands', path.join(dir, 'commands'), { source: src }),
      pathEntry('MCP', 'Global MCP', path.join(layout.home, '.claude.json'), {
        source: 'default',
        note: 'MCP in global config or project .mcp.json',
      }),
      pathEntry('MCP', 'Project MCP', path.join(cwdPath, '.mcp.json'), { source: 'project directory' }),
      pathEntry('Project settings', 'Project directory', path.join(cwdPath, '.claude'), {
        source: 'project directory',
      }),
      pathEntry('Logs and cache', 'Logs', null, { source: 'unknown', unknown: true }),
    ];
  },

  notes: () => [],
  redirectUpdateCommand: args => {
    const cmd = leadingCommand(args);
    return cmd === 'update' || cmd === 'upgrade' ? ['update', 'claude'] : null;
  },

  applyAntiAutoUpdateEnv(env) {
    if (!env.DISABLE_AUTOUPDATER) env.DISABLE_AUTOUPDATER = '1';
  },
};
