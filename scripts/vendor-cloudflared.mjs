// Copia o cloudflared.exe oficial instalado (winget) para vendor/, para ser empacotado com o app.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { root } from './aliases.mjs';

const candidates = [
  process.env.CLOUDFLARED_PATH,
  'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  'C:\\Program Files\\cloudflared\\cloudflared.exe',
].filter(Boolean);
let src = candidates.find((p) => existsSync(p));
if (!src) {
  try {
    src = execFileSync('where', ['cloudflared'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  } catch {
    /* não achou */
  }
}
if (!src || !existsSync(src)) {
  console.error('cloudflared não encontrado. Instale com: winget install --id Cloudflare.cloudflared');
  process.exit(1);
}
const dest = path.join(root, 'vendor', 'cloudflared.exe');
mkdirSync(path.dirname(dest), { recursive: true });
copyFileSync(src, dest);
const sha = createHash('sha256').update(readFileSync(dest)).digest('hex');
const version = execFileSync(dest, ['--version'], { encoding: 'utf8' }).trim();
console.log(`cloudflared copiado: ${version}\nSHA-256: ${sha}`);
