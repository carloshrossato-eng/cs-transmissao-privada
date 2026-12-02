import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Aliases compartilhados por Vite, Vitest e esbuild. */
export const aliases = {
  '@cs/protocol': path.join(root, 'packages/protocol/src/index.ts'),
  '@cs/signaling': path.join(root, 'packages/signaling/src/index.ts'),
  '@cs/tunnel': path.join(root, 'packages/tunnel/src/index.ts'),
  '@cs/webrtc-core': path.join(root, 'packages/webrtc-core/src/index.ts'),};

export { root };
