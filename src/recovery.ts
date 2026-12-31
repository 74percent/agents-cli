import type { AppContext, AppState, InstallOptions, ToolAdapter } from './core/contracts.js';
import { adapterByName, inspectNpmTool } from './adapters/index.js';
import { deepseekChat, deepseekProvider } from './providers.js';

type Failure = 'npm-install' | 'npm-remove' | 'stage-version' | 'launcher-write';
export type Recover = (adapter: ToolAdapter, failure: Failure) => Promise<void>;

const allowed = ['inspect', 'doctor', 'stop'];
const failures = new Set<Failure>(['npm-install', 'npm-remove', 'stage-version', 'launcher-write']);

// Read-only guidance after deterministic recovery fails. Never pass errors or tool output.
export function createRecovery(
  ctx: AppContext,
  state: AppState,
  {
    operation,
    dryRun,
    scheduled,
    progress,
  }: Pick<InstallOptions, 'dryRun' | 'scheduled' | 'progress'> & { operation?: InstallOptions['operation'] | 'remove' },
): Recover | undefined {
  if (!operation || dryRun || scheduled || state.aiRecovery !== true || state.provider !== deepseekProvider.id) return;
  const { layout, platform } = ctx;
  const os = layout.platform;
  if (!['init', 'install', 'update', 'remove'].includes(operation) || !['linux', 'darwin', 'win32'].includes(os))
    return;
  let used = false;
  return async (adapter, failure) => {
    const tool = adapter.name;
    if (
      used ||
      adapterByName(tool) !== adapter ||
      adapter.kind !== 'npm' ||
      !failures.has(failure) ||
      (operation === 'remove') !== (failure === 'npm-remove')
    )
      return;
    used = true;
    const label = `AI recovery (${tool})`;
    const report = (message: string) => console.error(`\n${label}: ${message}`);
    let action: string;
    try {
      const key = platform.credentials.read(deepseekProvider.id)?.key;
      if (!key) return;
      const { installed, healthy, bound } = inspectNpmTool(adapter, layout);
      const facts = { tool, os, operation, failure, installed, healthy, bound, allowed };
      if (progress) progress(`${label}: checking with DeepSeek`);
      else report('Checking with DeepSeek...');
      const response = await deepseekChat(
        key,
        {
          model: deepseekProvider.defaultModel,
          reasoning_effort: deepseekProvider.defaultEffort,
          thinking: { type: 'enabled' },
          max_tokens: 1024,
          stream: false,
          messages: [
            {
              role: 'system',
              content:
                'Choose one allowed action after a failed CLI operation. Checks describe the current managed installation. inspect reports local package status. doctor recommends local diagnostics. If unsure choose stop. Return only JSON like {"action":"stop"}.',
            },
            { role: 'user', content: JSON.stringify(facts) },
          ],
        },
        30_000,
        32 * 1024,
      );
      if (response.status !== 200) throw new Error();
      const content = JSON.parse(response.body.toString('utf8')).choices?.[0]?.message?.content;
      if (typeof content !== 'string') throw new Error();
      const choice = JSON.parse(content);
      if (!choice || Object.keys(choice).length !== 1 || !allowed.includes(choice.action)) throw new Error();
      action = choice.action;
    } catch {
      report('No usable decision. Run agx doctor.');
      return;
    }
    if (action === 'inspect') {
      try {
        const current = inspectNpmTool(adapter, layout);
        const status = !current.installed
          ? 'package not found'
          : !current.healthy
            ? 'program unavailable'
            : current.bound
              ? 'launcher present'
              : 'launcher missing';
        report(`Inspected managed files, ${status}. Run agx info ${tool}.`);
      } catch {
        report('Inspect could not finish. Run agx doctor.');
      }
    } else {
      report('No repair attempted. Run agx doctor.');
    }
  };
}
