// Regressão do "502 Bad Gateway": encerrar ENQUANTO o link ainda abre não pode deixar cloudflared vivo.
import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { root } from './aliases.mjs';

const count = () =>
  (execFileSync('tasklist', ['/FI', 'IMAGENAME eq cloudflared.exe', '/NH'], { encoding: 'latin1' }).match(/cloudflared/gi) ?? []).length;
const before = count();
const app = await electron.launch({ args: ['.'], cwd: root });
const win = await app.firstWindow();
await win.waitForSelector('.source', { timeout: 20_000 });
await win.locator('.source', { hasText: 'Tela cheia' }).first().click();

for (let i = 1; i <= 3; i++) {
  await win.getByRole('button', { name: 'Iniciar sessão' }).click();
  await new Promise((r) => setTimeout(r, 3000 + i * 1500)); // ainda "Abrindo link…"
  await win.getByRole('button', { name: 'Encerrar' }).click();
  await new Promise((r) => setTimeout(r, 500));
}
// tempo para qualquer túnel "atrasado" terminar de subir (e ser derrubado)
await new Promise((r) => setTimeout(r, 25_000));
const during = count();
const link = await win.locator('input.link').count();
await app.close();
await new Promise((r) => setTimeout(r, 1500));
console.log(`[race] cloudflared antes=${before} depois de 3 cancelamentos=${during} link na tela=${link} após fechar=${count()}`);
process.exit(during === before && link === 0 ? 0 : 1);
