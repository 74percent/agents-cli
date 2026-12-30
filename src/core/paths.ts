import os from 'node:os';
import path from 'node:path';
import type { AppLayout, ShellProfile } from './contracts.js';

export const DEFAULT_PROVIDER = 'deepseek';
export const DEFAULT_MODEL = 'deepseek-flash';
export const DEFAULT_EFFORT = 'high';
export const UPDATE_INTERVAL_HOURS = 24;

export interface LayoutOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | string;
}

/**
 * Resolve all managed and vendor filesystem paths from explicit home/env inputs.
 * Supports Linux, macOS, and Windows uniformly.
 */
export function createLayout({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
}: LayoutOptions = {}): AppLayout {
  const root = env.AGX_HOME
    ? path.resolve(env.AGX_HOME)
    : path.join(home, '.agx');

  const bin = path.join(root, 'bin');
  const lib = path.join(root, 'lib');
  const assets = path.join(lib, 'assets');
  const apps = path.join(root, 'apps');
  const config = path.join(root, 'config');
  const creds = path.join(root, 'credentials');
  const state = path.join(root, 'state.json');
  const logs = path.join(root, 'logs');
  const staging = path.join(root, 'staging');
  const backups = path.join(root, 'backups');
  const lock = path.join(root, 'lock');

  const isWin = platform === 'win32';
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

  const xdgConfig = env.XDG_CONFIG_HOME || (isWin ? appData : path.join(home, '.config'));
  const xdgData = env.XDG_DATA_HOME || (isWin ? localAppData : path.join(home, '.local', 'share'));
  const xdgCache = env.XDG_CACHE_HOME || (isWin ? path.join(localAppData, 'cache') : path.join(home, '.cache'));
  const xdgState = env.XDG_STATE_HOME || (isWin ? path.join(localAppData, 'state') : path.join(home, '.local', 'state'));

  return {
    home,
    env,
    platform,
    managedRoot: root,
    binDir: bin,
    libDir: lib,
    assetsDir: assets,
    appsDir: apps,
    configDir: config,
    credsDir: creds,
    stateFile: state,
    logsDir: logs,
    stagingDir: staging,
    backupsDir: backups,
    lockDir: lock,
    managedBin: (toolName: string) => path.join(bin, isWin ? `${toolName}.cmd` : toolName),
    managedBinVariants: (toolName: string) =>
      isWin
        ? [path.join(bin, `${toolName}.cmd`), path.join(bin, `${toolName}.ps1`)]
        : [path.join(bin, toolName)],
    appDir: (toolName: string) => path.join(apps, toolName),
    credentialFile: (providerId: string = DEFAULT_PROVIDER) =>
      path.join(creds, isWin ? `${providerId}.dpapi` : `${providerId}.cred`),
    piAgentDir: () => env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'),
    opencodeConfigDir: () =>
      env.OPENCODE_CONFIG_DIR
        ? path.resolve(env.OPENCODE_CONFIG_DIR)
        : path.join(xdgConfig, 'opencode'),
    opencodeDataDir: () => path.join(xdgData, 'opencode'),
    opencodeCacheDir: () => path.join(xdgCache, 'opencode'),
    opencodeStateDir: () => path.join(xdgState, 'opencode'),
    codexHome: () => env.CODEX_HOME || path.join(home, '.codex'),
    claudeHome: () => env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
    claudeVendorEntry: () =>
      path.join(home, '.local', 'bin', isWin ? 'claude.exe' : 'claude'),
    claudeVersionsDir: () => path.join(home, '.local', 'share', 'claude', 'versions'),
    claudeCacheDir: () => path.join(home, '.cache', 'claude'),
    claudeStateDir: () => path.join(home, '.local', 'state', 'claude'),
    agyHome: () => path.join(home, '.gemini', 'antigravity-cli'),
    geminiHome: () => path.join(home, '.gemini'),
    vendorAgyCandidates: () => {
      if (isWin) {
        return [
          path.join(localAppData, 'agy', 'bin', 'agy.exe'),
          path.join(localAppData, 'Programs', 'agy', 'agy.exe'),
        ];
      }
      return [
        path.join(home, '.local', 'bin', 'agy'),
        path.join(home, 'bin', 'agy'),
        '/usr/local/bin/agy',
        '/opt/antigravity/agy',
        ...(platform === 'darwin' ? ['/opt/homebrew/bin/agy'] : []),
      ];
    },
    systemdUserDir: () => path.join(home, '.config', 'systemd', 'user'),
    launchAgentsDir: () => path.join(home, 'Library', 'LaunchAgents'),
    shellProfiles: (): ShellProfile[] => {
      const profiles: ShellProfile[] = [
        { file: path.join(home, '.profile'), kind: 'posix' },
        { file: path.join(home, '.bashrc'), kind: 'posix' },
        { file: path.join(home, '.zshrc'), kind: 'posix' },
        { file: path.join(home, '.config', 'fish', 'config.fish'), kind: 'fish' },
      ];
      if (platform === 'darwin') {
        profiles.splice(
          1,
          0,
          { file: path.join(home, '.bash_profile'), kind: 'posix' },
          { file: path.join(home, '.zprofile'), kind: 'posix' },
        );
      }
      return profiles;
    },
  };
}

export function getLayout(): AppLayout {
  return createLayout();
}
