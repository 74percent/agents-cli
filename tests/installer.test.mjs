import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');

function makeRelease(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agx installer test '));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pkg = path.join(tmp, 'pkg');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  for (const file of ['cli.js', 'launcher.js', 'NOTICE']) {
    fs.copyFileSync(path.join(root, 'dist', file), path.join(pkg, 'dist', file));
  }
  fs.copyFileSync(path.join(root, 'package.json'), path.join(pkg, 'package.json'));
  fs.cpSync(path.join(root, 'assets'), path.join(pkg, 'assets'), { recursive: true });

  const tar = path.join(tmp, 'agx.tar.gz');
  const tarResult = spawnSync('tar', ['-czf', 'agx.tar.gz', '-C', 'pkg', '.'], { cwd: tmp, encoding: 'utf8' });
  assert.equal(tarResult.status, 0, tarResult.stderr || String(tarResult.error));
  const hash = createHash('sha256').update(fs.readFileSync(tar)).digest('hex');
  const tarSum = path.join(tmp, 'agx.tar.gz.sha256');
  fs.writeFileSync(tarSum, `${hash}  agx.tar.gz\n`);

  return { tmp, pkg, tar, tarSum };
}

function findPowerShell() {
  for (const cmd of process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh', 'powershell']) {
    if (spawnSync(cmd, ['-NoProfile', '-Command', 'exit 0']).status === 0) return cmd;
  }
  return null;
}

test('curl installer verifies and extracts a release archive', t => {
  if (spawnSync('bash', ['--version']).status !== 0) {
    t.skip('bash is unavailable');
    return;
  }
  const { tmp, tar, tarSum } = makeRelease(t);
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const fakeCurl = path.join(bin, 'curl');
  fs.writeFileSync(
    fakeCurl,
    `#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
[ -n "$out" ] || exit 2
case "$url" in
  *.sha256) cp "$FAKE_CHECKSUM" "$out" ;;
  *) cp "$FAKE_ARCHIVE" "$out" ;;
esac
`,
    { mode: 0o755 },
  );
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const res = spawnSync('bash', [path.join(root, 'scripts/install.sh'), '--dry-run'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PATH: bin + path.delimiter + (process.env.PATH || ''),
      FAKE_ARCHIVE: tar,
      FAKE_CHECKSUM: tarSum,
    },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Preview only/);
});

test('PowerShell installer verifies and extracts a release archive', t => {
  const ps = findPowerShell();
  if (!ps) {
    t.skip('PowerShell is unavailable');
    return;
  }
  const { tmp, pkg } = makeRelease(t);
  const zip = path.join(tmp, 'agx.zip');
  const zipped = spawnSync(
    ps,
    [
      '-NoProfile',
      '-Command',
      'Compress-Archive -Path (Join-Path $env:AGX_PKG "*") -DestinationPath $env:AGX_ZIP -Force',
    ],
    { encoding: 'utf8', env: { ...process.env, AGX_PKG: pkg, AGX_ZIP: zip } },
  );
  assert.equal(zipped.status, 0, zipped.stderr || zipped.stdout);
  const hash = createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  const zipSum = path.join(tmp, 'agx.zip.sha256');
  fs.writeFileSync(zipSum, `${hash}  agx.zip\n`);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const script = path.join(root, 'scripts/install.ps1');
  const command = `
function Invoke-WebRequest {
  param([string]$Uri, [string]$OutFile)
  if ($Uri -like '*.sha256') { Copy-Item $env:FAKE_CHECKSUM $OutFile }
  else { Copy-Item $env:FAKE_ARCHIVE $OutFile }
}
. $env:AGX_INSTALL_SCRIPT --dry-run
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`;
  const res = spawnSync(ps, ['-NoProfile', '-Command', command], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AGX_INSTALL_SCRIPT: script,
      FAKE_ARCHIVE: zip,
      FAKE_CHECKSUM: zipSum,
    },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Preview only/);
});
