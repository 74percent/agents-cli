import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MODEL = 'deepseek-flash';
export const DEFAULT_EFFORT = 'high';
export const UPDATE_INTERVAL_HOURS = 24;

export function homeDir() {
  return os.homedir();
}

export function managedRoot() {
  return path.join(homeDir(), '.agents', 'cli');
}

export function binDir() {
  return path.join(managedRoot(), 'bin');
}

export function libDir() {
  return path.join(managedRoot(), 'lib');
}

export function assetsDir() {
  return path.join(libDir(), 'assets');
}

export function appsDir() {
  return path.join(managedRoot(), 'apps');
}

export function configDir() {
  return path.join(managedRoot(), 'config');
}

export function credsDir() {
  return path.join(managedRoot(), 'credentials');
}

export function stateFile() {
  return path.join(managedRoot(), 'state.json');
}

export function logsDir() {
  return path.join(managedRoot(), 'logs');
}

export function stagingDir() {
  return path.join(managedRoot(), 'staging');
}

export function backupsDir() {
  return path.join(managedRoot(), 'backups');
}

export function lockDir() {
  return path.join(managedRoot(), 'lock');
}

export function piAgentDir() {
  return process.env.PI_CODING_AGENT_DIR || path.join(homeDir(), '.pi', 'agent');
}

export function opencodeConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  return path.join(xdg || path.join(homeDir(), '.config'), 'opencode');
}

export function opencodeDataDir() {
  const xdg = process.env.XDG_DATA_HOME;
  return path.join(xdg || path.join(homeDir(), '.local', 'share'), 'opencode');
}

export function opencodeCacheDir() {
  const xdg = process.env.XDG_CACHE_HOME;
  return path.join(xdg || path.join(homeDir(), '.cache'), 'opencode');
}

export function opencodeStateDir() {
  const xdg = process.env.XDG_STATE_HOME;
  return path.join(xdg || path.join(homeDir(), '.local', 'state'), 'opencode');
}

export function codexHome() {
  return process.env.CODEX_HOME || path.join(homeDir(), '.codex');
}

export function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homeDir(), '.claude');
}

export function claudeVendorEntry() {
  return path.join(homeDir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
}

export function claudeVersionsDir() {
  return path.join(homeDir(), '.local', 'share', 'claude', 'versions');
}

export function claudeCacheDir() {
  return path.join(homeDir(), '.cache', 'claude');
}

export function claudeStateDir() {
  return path.join(homeDir(), '.local', 'state', 'claude');
}

export function agyHome() {
  return path.join(homeDir(), '.gemini', 'antigravity-cli');
}

export function geminiHome() {
  return path.join(homeDir(), '.gemini');
}

export function vendorAgyCandidates() {
  const h = homeDir();
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
    candidates.push(path.join(local, 'agy', 'bin', 'agy.exe'));
  } else {
    candidates.push(path.join(h, '.local', 'bin', 'agy'));
    candidates.push(path.join(h, 'bin', 'agy'));
    candidates.push('/usr/local/bin/agy');
    candidates.push('/opt/antigravity/agy');
  }
  return candidates;
}

export function managedBin(toolName) {
  return path.join(binDir(), toolName);
}

export function appDir(toolName) {
  return path.join(appsDir(), toolName);
}
