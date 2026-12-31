import type { AppLayout, PlatformDriver } from '../core/contracts.js';
import { createLayout } from '../core/paths.js';
import { createLinuxPlatform } from './linux.js';
import { NoSecureStoreError } from '../core/system.js';
import { createDarwinPlatform } from './darwin.js';
import { createWin32Platform } from './win32.js';

export { NoSecureStoreError };

function createUnsupportedPlatform(layout: AppLayout): PlatformDriver {
  const osName = layout.platform;
  return {
    name: osName,
    capabilities: { manage: false, credentials: false, schedule: false, nativeBash: osName === 'darwin' },
    credentials: {
      status: () => ({ available: false, backend: null, detail: `Secure storage on ${osName} is not supported` }),
      displayLocation: () => 'Unavailable',
      read: () => null,
      save: () => {
        throw new NoSecureStoreError(`Secure storage on ${osName} is not supported`);
      },
      remove: () => false,
    },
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
