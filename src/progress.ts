import type { Progress } from './core/contracts.js';

function downloadStatus(received: number, total: number | undefined, space: number): string {
  const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  const size = mib(received);
  if (!total || received > total) return ` ${size} MiB`;
  const percent = Math.floor((received / total) * 100);
  const filled = Math.floor(percent / 10);
  const bar = ` [${'#'.repeat(filled)}${'-'.repeat(10 - filled)}] ${percent}%`;
  const details = `${bar} ${size}/${mib(total)} MiB`;
  if (details.length <= space) return details;
  return bar.length <= space ? bar : ` ${percent}%`;
}

export function createProgress(out = process.stderr) {
  const interactive = out.isTTY && process.env.TERM !== 'dumb';
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  let frame = 0;
  let message = '';
  let started = 0;
  let received: number | undefined;
  let total: number | undefined;

  function render() {
    const elapsed = ` ${Math.floor((performance.now() - started) / 1000)}s`;
    const width = (out.columns || 80) - 1;
    const prefix = `${frames[frame++ % frames.length]} `;
    const available = width - prefix.length - elapsed.length;
    const label = received === undefined ? message : message.split(' (')[0];
    const download = received === undefined ? '' : downloadStatus(received, total, available - label.length);
    const text = label.slice(0, Math.max(0, available - download.length));
    out.write('\r\x1b[2K' + (prefix + text + download + elapsed).slice(0, width));
  }

  const timer = interactive ? setInterval(render, 100).unref() : undefined;
  const update: Progress = (next, bytes, size) => {
    received = bytes;
    total = size;
    if (next !== message) {
      message = next;
      started = performance.now();
      if (!interactive) out.write(message + '...\n');
      else render();
    } else if (interactive && bytes !== undefined && bytes === size) {
      render();
    }
  };
  return {
    update,
    stop() {
      clearInterval(timer);
      if (interactive) out.write('\r\x1b[2K');
    },
  };
}
