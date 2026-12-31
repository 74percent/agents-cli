import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { downloadFile } from '../dist/core/http.js';
import { createProgress } from '../dist/progress.js';

test('interactive progress refreshes in place, fits the terminal and stops cleanly', t => {
  const term = process.env.TERM;
  process.env.TERM = 'xterm';
  t.after(() => {
    if (term === undefined) delete process.env.TERM;
    else process.env.TERM = term;
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const frames = [];
  const out = { isTTY: true, columns: 80, write: s => frames.push(s) };
  const progress = createProgress(out);
  const message = '[2/5] Downloading Claude Code 2.1.358 (linux-x64)';
  progress.update(message);
  assert.match(frames[0], /Downloading Claude Code/);
  progress.update(message, 1048576);
  t.mock.timers.tick(100);
  assert.match(frames.at(-1), /1\.0 MiB/);
  assert.doesNotMatch(frames.at(-1), /%/);
  progress.update(message, 1048576, 2097152);
  t.mock.timers.tick(100);
  assert.match(frames.at(-1), /\[#####-----\] 50% 1\.0\/2\.0 MiB/);
  out.columns = 42;
  progress.update(message, 2097152, 2097152);
  assert.match(frames.at(-1), /100%/);
  assert.ok(frames.at(-1).replace('\r\x1b[2K', '').length < out.columns);
  progress.stop();
  assert.equal(frames.at(-1), '\r\x1b[2K');
  const count = frames.length;
  t.mock.timers.tick(500);
  assert.equal(frames.length, count);
});

test('redirected progress emits one plain line per stage', () => {
  const lines = [];
  const progress = createProgress({ write: s => lines.push(s) });
  progress.update('Installing Pi');
  progress.update('Downloading Claude Code');
  for (let n = 1; n <= 10; n++) progress.update('Downloading Claude Code', n, 10);
  progress.stop();
  assert.deepEqual(lines, ['Installing Pi...\n', 'Downloading Claude Code...\n']);
});

test('download progress counts file bytes and ignores compressed transfer lengths', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-progress-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'download');
  const headers = { 'content-length': '6' };
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(Buffer.from('ab'));
            stream.enqueue(Buffer.from('cdef'));
            stream.close();
          },
        }),
        { headers },
      ),
  );
  const events = [];
  const download = expectedSize =>
    downloadFile('https://example.test/tool', file, {
      expectedSize,
      onProgress: (n, size) => events.push([n, size]),
    });
  await download();
  assert.deepEqual(events.splice(0), [
    [2, 6],
    [6, 6],
  ]);
  headers['content-encoding'] = 'gzip';
  headers['content-length'] = '20';
  await download();
  assert.deepEqual(events.splice(0), [
    [2, undefined],
    [6, undefined],
  ]);
  await download(6);
  assert.deepEqual(events.splice(0), [
    [2, 6],
    [6, 6],
  ]);
  await assert.rejects(download(7), /Size mismatch/);
  assert.equal(fs.existsSync(file), false);
});
