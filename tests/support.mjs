import fs from 'node:fs';
import process from 'node:process';

export const onWindows = process.platform === 'win32';
export const onLinux = process.platform === 'linux';

// Skip presets describe whether a test can run on this host.
// POSIX-targeted fixtures depend on symlinks and /bin/sh; Windows has separate platform tests.
export const skipOnWindows = { skip: onWindows };
export const skipUnlessWindows = { skip: !onWindows };
export const skipUnlessPosix = { skip: onWindows };
export const skipUnlessLinux = { skip: !onLinux };
export const skipUnlessLinuxWithBash = { skip: !onLinux || !fs.existsSync('/bin/bash') };

// Provide a node executable for fixture child processes without assuming symlink privilege on Windows.
export function provideHostExecutable(source, dest) {
  if (onWindows) {
    fs.copyFileSync(source, dest);
    return;
  }
  fs.symlinkSync(source, dest);
}
