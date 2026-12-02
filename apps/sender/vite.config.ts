import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { aliases, root } from '../../scripts/aliases.mjs';

export default defineConfig({
  root: path.join(root, 'apps/sender/src/renderer'),
  base: './',
  plugins: [react()],
  resolve: { alias: aliases },
  build: {
    outDir: path.join(root, 'dist/renderer'),
    emptyOutDir: true,
    target: 'chrome130',
    assetsInlineLimit: 0,
  },
});
