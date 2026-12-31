import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import { createLayout } from '../core/paths.js';
import { createLinuxPlatform } from './linux.js';
import { createDarwinPlatform } from './darwin.js';
import { createWin32Platform } from './win32.js';

function createUnsupportedPlatform(layout: AppLayout): PlatformDriver {
  const osName = layout.platform;
  return {
    name: osName,
    capabilities: { manage: false, schedule: false, nativeBash: osName === 'darwin' },
    processes: { findUsingPath: () => [] },
    shims: { writeCoreLaunchers: () => {}, writeToolLauncher: () => false, bindNative: () => {} },
    profile: { ensurePath: () => false, backupShellProfiles: () => {} },
    scheduler: {
      register: () => ({
        ok: false,
        type: 'unsupported',
        action: 'Unsupported',
        detail: `Scheduling on ${osName} is not supported`,
      }),
    },
  };
}

export function createPlatform(layout: AppLayout = createLayout()): PlatformDriver {
  if (layout.platform === 'linux') return createLinuxPlatform(layout);
  if (layout.platform === 'darwin') return createDarwinPlatform(layout);
  if (layout.platform === 'win32') return createWin32Platform(layout);
  return createUnsupportedPlatform(layout);
}
