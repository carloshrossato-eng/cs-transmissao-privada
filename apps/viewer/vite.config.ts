import { defineConfig } from 'vite';
import path from 'node:path';
import { aliases, root } from '../../scripts/aliases.mjs';

export default defineConfig({
  root: path.join(root, 'apps/viewer'),
  base: '/',
  resolve: { alias: aliases },
  build: {
    outDir: path.join(root, 'dist/viewer'),
    emptyOutDir: true,
    assetsDir: 'assets',
    target: 'es2022',
    // sem inline de assets (CSP: nada de data: em scripts)
    assetsInlineLimit: 0,
  },
});
