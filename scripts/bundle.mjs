import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

// Both entry points must keep working after npm clears its exec cache.
const { metafile } = await build({
  entryPoints: ['src/cli.ts', 'src/launcher.ts'],
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22.19',
  format: 'esm',
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  metafile: true,
});

const packages = new Set(
  Object.keys(metafile.inputs)
    .filter(file => file.startsWith('node_modules/'))
    .map(file => file.split('/')[1]),
);
const notices = [...packages].sort().map(name => {
  const dir = path.join('node_modules', name);
  const license = fs.readdirSync(dir).find(file => /^licen[cs]e(\.md|\.txt)?$/i.test(file));
  if (!license) throw new Error(`Missing license for ${name}`);
  return name + '\n\n' + fs.readFileSync(path.join(dir, license), 'utf8').trim();
});
fs.writeFileSync('dist/NOTICE', notices.join('\n\n') + '\n');
