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
    // WebView de TV Box que nunca foi atualizada (Chrome 6x/7x) também precisa rodar a página
    target: ['chrome61', 'safari13', 'firefox68'],
    cssTarget: ['chrome61', 'safari13', 'firefox68'],
    // sem inline de assets (CSP: nada de data: em scripts)
    assetsInlineLimit: 0,
  },
});
