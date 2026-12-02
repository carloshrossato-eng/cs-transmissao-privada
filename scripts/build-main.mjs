import { build } from 'esbuild';
import path from 'node:path';
import { aliases, root } from './aliases.mjs';

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: 'linked',
  external: ['electron', 'bufferutil', 'utf-8-validate'],
  alias: aliases,
  logLevel: 'info',
};

await build({
  ...common,
  entryPoints: [path.join(root, 'apps/sender/src/main/main.ts')],
  outfile: path.join(root, 'dist/main/main.cjs'),
});
await build({
  ...common,
  entryPoints: [path.join(root, 'apps/sender/src/preload/preload.ts')],
  outfile: path.join(root, 'dist/main/preload.cjs'),
});
