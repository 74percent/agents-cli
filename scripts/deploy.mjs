import { withLock } from '../dist/core/lock.js';
import { loadState } from '../dist/core/state.js';
import { checkManager, deployManager } from '../dist/deploy.js';
import { createContext } from '../dist/services.js';

const ctx = createContext();
const { layout } = ctx;
if (process.platform !== 'win32') process.umask(0o077);
checkManager(ctx);
await withLock(layout, { waitMs: 0 }, () => deployManager(ctx, loadState(layout)));
console.log(`Deployed to ${layout.managedRoot}`);
console.log(`Entry: ${layout.managedBin('agx')}`);
