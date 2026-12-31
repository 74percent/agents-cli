import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createLayout } from './core/paths.js';
import { isolatedEnv, safeRm, spawnInteractive } from './core/system.js';
import { adapterByName, isInfoOnlyArgs } from './adapters/index.js';

const warn = (msg: string) => process.stderr.write(`[agx] ${msg}\n`);

export async function runLaunchedTool(toolName: string, userArgs: string[] = process.argv.slice(3)): Promise<number> {
  const layout = createLayout();
  const adapter = adapterByName(toolName);
  if (!adapter) {
    warn(`Unknown tool: ${toolName}`);
    return 2;
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  const binPath = adapter.resolveBin(layout);
  if (!binPath || !fs.existsSync(binPath)) {
    warn(`${adapter.title} is missing. Run agx install ${adapter.name}`);
    return 127;
  }
  if (adapter.kind === 'native') return spawnInteractive(binPath, userArgs, env, { onWarn: warn });

  const infoOnly = isInfoOnlyArgs(userArgs);
  if (!infoOnly) {
    const redirected = adapter.redirectUpdateCommand?.(userArgs);
    if (redirected) return spawnInteractive(layout.managedBin('agx'), redirected, env, { onWarn: warn });
  }
  adapter.applyAntiAutoUpdateEnv(env, layout);
  if (infoOnly) {
    const isolated = isolatedEnv(env, 'agx-probe-', layout.stagingDir);
    try {
      adapter.prepareProbeHome?.(isolated.home);
      return await spawnInteractive(binPath, userArgs, isolated.env, { onWarn: warn });
    } finally {
      safeRm(isolated.home);
    }
  }
  return spawnInteractive(binPath, userArgs, env, { onWarn: warn });
}

function isEntryPoint(): boolean {
  try {
    if (!process.argv[1]) return false;
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const toolName = process.argv[2];
  if (!toolName) {
    warn('Usage: launcher.js <tool> [args...]');
    process.exit(2);
  }
  runLaunchedTool(toolName)
    .then(c => process.exit(c))
    .catch(e => {
      warn((e as Error)?.message || String(e));
      process.exit(1);
    });
}
