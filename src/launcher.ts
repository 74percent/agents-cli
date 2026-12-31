import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createLayout } from './core/paths.js';
import { loadState } from './core/state.js';
import { isolatedEnv, safeRm, spawnInteractive } from './core/system.js';
import { createPlatform } from './platform/index.js';
import { adapterByName, anyConfigArg, isInfoOnlyArgs } from './adapters/index.js';
import { providerById } from './providers.js';

const warn = (msg: string) => process.stderr.write(`[agx] ${msg}\n`);

export async function runLaunchedTool(toolName: string, userArgs: string[] = process.argv.slice(3)): Promise<number> {
  const layout = createLayout();
  const platform = createPlatform(layout);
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
  if (adapter.kind === 'native' || !adapter.prepareProviderLaunch)
    return spawnInteractive(binPath, userArgs, env, { onWarn: warn });

  const infoOnly = isInfoOnlyArgs(userArgs);
  const redirected = !infoOnly ? adapter.redirectUpdateCommand?.(userArgs) : null;
  if (redirected) return spawnInteractive(layout.managedBin('agx'), redirected, env, { onWarn: warn });
  if (infoOnly) {
    adapter.applyAntiAutoUpdateEnv(env);
    const isolated = isolatedEnv(env);
    try {
      return await spawnInteractive(binPath, userArgs, isolated.env, { onWarn: warn });
    } finally {
      safeRm(isolated.home);
    }
  }
  if (adapter.isManagementCommand(userArgs)) {
    adapter.applyAntiAutoUpdateEnv(env);
    return spawnInteractive(binPath, userArgs, env, { onWarn: warn });
  }

  adapter.applyAntiAutoUpdateEnv(env);
  let stateProvider: string | null = null;
  let stateModel: string | null = null;
  let stateEffort: string | null = null;
  try {
    const s = loadState(layout);
    stateProvider = s.provider;
    stateModel = s.defaultModel;
    stateEffort = s.reasoningEffort;
  } catch {
    /* fall back to existing vendor config */
  }

  const provider = providerById(stateProvider);
  if (!provider || !provider.requiresCredential) return spawnInteractive(binPath, userArgs, env, { onWarn: warn });

  const unsafe = provider.detectUnsafeOverride({
    toolName: adapter.name,
    args: userArgs,
    env,
    layout,
    cwd: process.cwd(),
    anyConfigArg,
  });
  let key: string | null = null;
  if (unsafe) {
    warn(`Disabled ${provider.title} credentials and defaults: ${unsafe}`);
  } else if (adapter.hasExistingVendorCredentials?.(env)) {
    return spawnInteractive(binPath, userArgs, env, { onWarn: warn });
  } else if (provider.envKey && env[provider.envKey]) {
    key = env[provider.envKey] || null;
  } else if (platform.capabilities.credentials) {
    try {
      key = platform.credentials.read(provider.id)?.key || null;
    } catch (err) {
      warn(`Credential lookup failed: ${(err as Error).message}`);
    }
  }
  if (!key) {
    warn(`No ${provider.title} credential. Using the existing configuration for ${adapter.title}. Run agx init.`);
    return spawnInteractive(binPath, userArgs, env, { onWarn: warn });
  }

  const prepared = adapter.prepareProviderLaunch({
    args: userArgs,
    env,
    layout,
    provider: {
      ...provider,
      defaultModel: stateModel || provider.defaultModel,
      defaultEffort: stateEffort || provider.defaultEffort,
    },
    key,
  });
  return spawnInteractive(binPath, prepared.args, prepared.env, { onWarn: warn });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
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
