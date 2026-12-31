import path from 'node:path';
import type { AppLayout, ToolAdapter } from '../core/contracts.js';
import { isExecutableFile, pathEntry, sourceEnvOr } from '../core/system.js';
import { leadingCommand, inspectNpmTool, npmBinPath } from './index.js';

const MANAGEMENT_SUBCOMMANDS = new Set([
  'auth',
  'update',
  'mcp',
  'plugin',
  'setup-token',
  'doctor',
  'install',
  'migrate-installer',
  'config',
  'logout',
  'login',
]);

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
  isManagementCommand: args => {
    const cmd = leadingCommand(args);
    return Boolean(cmd && MANAGEMENT_SUBCOMMANDS.has(cmd));
  },

  redirectUpdateCommand: args => {
    const cmd = leadingCommand(args);
    return cmd === 'update' || cmd === 'upgrade' ? ['update', 'claude'] : null;
  },

  hasExistingVendorCredentials: env => Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN),

  applyAntiAutoUpdateEnv(env) {
    if (!env.DISABLE_AUTOUPDATER) env.DISABLE_AUTOUPDATER = '1';
  },

  prepareProviderLaunch({ args, env, provider, key }) {
    const model = provider.defaultModel ? `${provider.defaultModel}[1m]` : undefined;
    if (provider.anthropicBaseUrl && !env.ANTHROPIC_BASE_URL) {
      env.ANTHROPIC_BASE_URL = provider.anthropicBaseUrl;
    }
    if (!env.ANTHROPIC_AUTH_TOKEN) env.ANTHROPIC_AUTH_TOKEN = key;
    if (model && !env.ANTHROPIC_MODEL) env.ANTHROPIC_MODEL = model;
    if (model && !env.ANTHROPIC_DEFAULT_OPUS_MODEL) env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
    if (model && !env.ANTHROPIC_DEFAULT_SONNET_MODEL) env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
    if (provider.defaultModel && !env.ANTHROPIC_DEFAULT_HAIKU_MODEL) {
      env.ANTHROPIC_DEFAULT_HAIKU_MODEL = provider.defaultModel;
    }
    if (provider.defaultModel && !env.CLAUDE_CODE_SUBAGENT_MODEL) {
      env.CLAUDE_CODE_SUBAGENT_MODEL = provider.defaultModel;
    }
    if (provider.defaultEffort && !env.CLAUDE_CODE_EFFORT_LEVEL) {
      env.CLAUDE_CODE_EFFORT_LEVEL = provider.defaultEffort;
    }
    if (!env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '786432';
    return { args, env };
  },

  createVerifyPlan: () => ({
    args: [
      '-p',
      '--bare',
      '--strict-mcp-config',
      '--no-chrome',
      '--output-format',
      'json',
      '--no-session-persistence',
      'Reply with the single word OK.',
      '--tools',
      '',
    ],
    cleanup: () => {},
  }),

  parseVerifyOutput(stdout) {
    try {
      const obj = JSON.parse(String(stdout || '').trim()) as {
        is_error?: boolean;
        subtype?: string;
        error?: string;
        message?: string;
        result?: string;
        modelUsage?: Record<string, unknown>;
        effort?: string;
      };
      if (obj.is_error === true || obj.subtype === 'error' || obj.error) {
        return {
          ok: false,
          detail: String(obj.error || obj.message || obj.result || 'Claude Code returned an error').slice(0, 300),
        };
      }
      const text = typeof obj.result === 'string' ? obj.result : '';
      const usageKeys = obj.modelUsage && typeof obj.modelUsage === 'object' ? Object.keys(obj.modelUsage) : [];
      const model = usageKeys.length ? usageKeys[0].replace(/\[.*\]$/, '') : null;
      if (!text) return { ok: false, detail: 'Claude Code did not return a result' };
      return { ok: true, model, text, effort: typeof obj.effort === 'string' ? obj.effort : null };
    } catch {
      return { ok: false, detail: 'Claude Code output is not valid JSON' };
    }
  },
};
