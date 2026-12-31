import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolAdapter } from '../core/contracts.js';
import { parseJsonLines, pathEntry, safeRm, sourceEnvOr } from '../core/system.js';
import { leadingCommand, hasFlag, inspectNpmTool, npmBinPath } from './index.js';

const MANAGEMENT_SUBCOMMANDS = new Set(['install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp']);

interface PiEvent {
  type?: string;
  message?:
    | {
        role?: string;
        stopReason?: string;
        errorMessage?: string;
        model?: string;
        provider?: string;
        thinkingLevel?: string;
        content?: Array<{ type?: string; text?: string }>;
      }
    | string;
  error?: string;
}

export const piAdapter: ToolAdapter = {
  name: 'pi',
  title: 'Pi',
  kind: 'npm',
  pkg: '@earendil-works/pi-coding-agent',
  legacyPkg: '@mariozechner/pi-coding-agent',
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

  notes(layout) {
    if (fs.existsSync(path.join(layout.piAgentDir(), 'auth.json'))) {
      return ['Pi uses auth.json credentials before a managed API key. No changes to auth.json'];
    }
    return [];
  },

  isManagementCommand: args => {
    const cmd = leadingCommand(args);
    return Boolean(cmd && MANAGEMENT_SUBCOMMANDS.has(cmd));
  },

  applyAntiAutoUpdateEnv(env) {
    if (!env.PI_SKIP_VERSION_CHECK) env.PI_SKIP_VERSION_CHECK = '1';
  },

  prepareProviderLaunch({ args, env, layout, provider, key }) {
    if (provider.envKey && !env[provider.envKey]) env[provider.envKey] = key;
    if (!env.PI_SELF_UPDATE_COMMAND) {
      env.PI_SELF_UPDATE_COMMAND = `${layout.managedBin('agx')} update pi`;
    }
    const out: string[] = [];
    if (!hasFlag(args, ['--model', '--provider']) && provider.defaultModel) {
      out.push('--provider', provider.id, '--model', provider.defaultModel);
    }
    if (!hasFlag(args, ['--thinking']) && provider.defaultEffort) {
      out.push('--thinking', provider.defaultEffort);
    }
    return { args: [...out, ...args], env };
  },

  createVerifyPlan() {
    const tempAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-pi-verify-'));
    return {
      args: [
        '--agent-dir',
        tempAgentDir,
        '--print',
        '--no-tools',
        '--no-session',
        '--no-extensions',
        '--no-mcp',
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        '--mode',
        'json',
        'Reply with the single word OK.',
      ],
      cleanup: () => safeRm(tempAgentDir),
    };
  },

  parseVerifyOutput(stdout) {
    const events = parseJsonLines<PiEvent>(stdout);
    for (const ev of events) {
      if (
        ev.type === 'message_end' &&
        ev.message &&
        typeof ev.message === 'object' &&
        ev.message.role === 'assistant'
      ) {
        const msg = ev.message;
        if (msg.stopReason === 'error' || msg.errorMessage) {
          return { ok: false, detail: String(msg.errorMessage || 'Pi returned an error').slice(0, 300) };
        }
        const content = Array.isArray(msg.content) ? msg.content : [];
        const text = content
          .map(c => (c?.type === 'text' ? c.text || '' : ''))
          .join('')
          .trim();
        if (text) {
          return {
            ok: true,
            model: msg.model || null,
            provider: msg.provider || 'deepseek',
            text,
            effort: msg.thinkingLevel || null,
          };
        }
      }
    }
    const err = events.find(e => e.type === 'error');
    const detail = err
      ? (typeof err.message === 'string' ? err.message : err.error) || 'Pi returned an error'
      : 'No assistant response';
    return { ok: false, detail };
  },
};
