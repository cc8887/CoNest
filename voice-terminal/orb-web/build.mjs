import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const fromHere = path => fileURLToPath(new URL(path, import.meta.url));
const assets = fromHere('../app/src/main/assets/orb/');
await mkdir(`${assets}/licenses`, { recursive: true });
await build({
  entryPoints: [fromHere('./main.tsx')],
  outfile: `${assets}/orb.js`,
  bundle: true,
  minify: true,
  jsx: 'automatic',
  target: 'chrome80',
  define: { 'process.env.NODE_ENV': '"production"' },
});
for (const [name, path] of [
  ['VoiceOrbs-LICENSE', './vendor/LICENSE'],
  ['React-LICENSE', './node_modules/react/LICENSE'],
  ['ReactDOM-LICENSE', './node_modules/react-dom/LICENSE'],
  ['Scheduler-LICENSE', './node_modules/scheduler/LICENSE'],
  ['Paper-Shaders-LICENSE', './node_modules/@paper-design/shaders/LICENSE'],
  ['Paper-Shaders-NOTICE', './node_modules/@paper-design/shaders/NOTICE'],
]) {
  await copyFile(fromHere(path), `${assets}/licenses/${name}.txt`);
}
