// Teste de ponta a ponta do app da TV Box: app real + túnel real → link enviado ao app da TV
// (rodando num emulador Android TV ou numa TV Box via adb) pelo mesmo caminho que o celular usa.
// Captura uma janela de PADRÃO DE TESTE (nunca o jogo).
//
// Uso: node scripts/smoke-tv.mjs <código-da-TV> [pasta-de-screenshots]
//   <código-da-TV> é o número depois de "?k=" que aparece embaixo do QR code.
//   ADB (opcional) = caminho do adb.exe (padrão E:\android-tools\sdk\platform-tools\adb.exe)
import { _electron as electron, chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root } from './aliases.mjs';

const pin = process.argv[2];
if (!/^\d{6}$/.test(pin ?? '')) {
  console.error('Informe o código de 6 dígitos que aparece embaixo do QR code da TV.');
  process.exit(1);
}
const shots = process.argv[3] ?? path.join(root, 'test-results');
const adb = process.env.ADB ?? 'E:\\android-tools\\sdk\\platform-tools\\adb.exe';
const log = (...a) => console.log('[smoke-tv]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PATTERN_TITLE = 'CS-TEST-PATTERN';
const tvShot = (name) => {
  const png = execFileSync(adb, ['exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(path.join(shots, name), png);
  log('tela da TV salva:', name);
};

execFileSync(adb, ['forward', 'tcp:18723', 'tcp:8723']);
// Log do app: logs/<ano-mês-dia>/<hora>.log, um arquivo por abertura; vale o mais recente
const logsRoot = path.join(process.env.APPDATA ?? '', 'cs-transmissao-privada', 'logs');
const newestLog = () => {
  try {
    const day = readdirSync(logsRoot).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().at(-1);
    const dir = day && path.join(logsRoot, day);
    const files = dir ? readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => path.join(dir, f)) : [];
    return files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs).at(-1) ?? '';
  } catch {
    return '';
  }
};
const logBefore = newestLog();
const logStart = logBefore && existsSync(logBefore) ? statSync(logBefore).size : 0;

// 1. Janela de teste com animação e um tom baixo
// SMOKE_4X3=1: janela de teste quase quadrada, para conferir a opção 'Esticar imagem 4:3' da TV
const PW = process.env.SMOKE_4X3 ? 960 : 1280;
const patternBrowser = await chromium.launch({
  channel: 'chrome',
  headless: false,
  ignoreDefaultArgs: ['--mute-audio'],
  args: [`--window-size=${PW},760`, '--autoplay-policy=no-user-gesture-required'],
});
const pattern = await patternBrowser.newPage({ viewport: { width: PW, height: 720 } });
await pattern.setContent(`<title>${PATTERN_TITLE}</title><body style="margin:0;background:#000">
<canvas id=c width=${PW} height=720></canvas><script>
const x=document.getElementById('c').getContext('2d');let f=0;(function d(){f++;x.fillStyle='hsl('+(f%360)+',70%,45%)';x.fillRect(0,0,${PW},720);
x.fillStyle='#fff';x.font='bold 120px sans-serif';x.fillText('TESTE '+f,80,380);requestAnimationFrame(d)})();</script>`);

// 2. App transmitindo a janela de teste
const app = process.env.SMOKE_EXE
  ? await electron.launch({ executablePath: process.env.SMOKE_EXE })
  : await electron.launch({ args: ['.'], cwd: root });
const win = await app.firstWindow();
win.on('console', (m) => m.type() === 'error' && log('erro no app:', m.text()));
app.process().stderr?.on('data', (d) => process.env.SMOKE_VERBOSE && log('app:', String(d).trim()));
const gameOnly = () => win.locator('label.switch', { hasText: 'Só o jogo' });
let restoreGameOnly = false;
let previousProvider = null;
try {
  await win.waitForSelector('.source', { timeout: 20_000 });
  await win.locator('.source', { hasText: PATTERN_TITLE }).first().click();
  await win.waitForTimeout(1500);
  const hwnd = await win.evaluate(
    async (t) => (await window.api.listAudioWindows()).find((w) => w.title.startsWith(t))?.hwnd,
    PATTERN_TITLE,
  );
  if (hwnd) await win.locator('.chip-add select').selectOption(hwnd);
  // "Só o jogo" esconderia a janela de teste: desliga durante o teste e religa no fim
  if (await gameOnly().locator('input').isChecked()) {
    await gameOnly().click();
    restoreGameOnly = true;
  }
  // SMOKE_LAN=1: link da rede local (sem Cloudflare), útil quando o Cloudflare limita links novos
  if (process.env.SMOKE_LAN) {
    previousProvider = (await win.evaluate(() => window.api.getSettings())).tunnelProvider;
    await win.evaluate(() => window.api.saveSettings({ tunnelProvider: 'lan' }));
    await win.reload();
    await win.waitForSelector('.source', { timeout: 20_000 });
    await win.locator('.source', { hasText: PATTERN_TITLE }).first().click();
  }
  await win.getByRole('button', { name: 'Iniciar' }).click();
  const linkInput = win.locator('input.link');
  await linkInput.waitFor({ timeout: 45_000 });
  const url = await linkInput.inputValue();
  log('link gerado');
  await sleep(6000); // DNS do trycloudflare propagando

  // 3. "Celular": envia o link para a TV (mesma requisição da página do QR code)
  const send = async (k, link) => {
    const r = await fetch('http://127.0.0.1:18723/enviar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ k, link }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    return r.json();
  };
  log('envio com texto do WhatsApp junto:', JSON.stringify(await send(pin, `Bora assistir! ${url} `)));

  // 4. Espera a TV entrar (o app grava "viewer-joined" no log)
  const joined = async () => {
    const f = newestLog();
    const txt = f ? await readFile(f, 'utf8').catch(() => '') : '';
    return txt.slice(f === logBefore ? logStart : 0).includes('viewer-joined');
  };
  let ok = false;
  for (let i = 0; i < 90 && !(ok = await joined()); i++) {
    if (i === 4) tvShot("tv-tentando.png"); // link novo: a TV pode estar esperando o endereço existir
    await sleep(1000);
  }
  log('a TV entrou na transmissão?', ok ? 'sim' : 'NÃO');
  await sleep(8000); // deixa o vídeo e o som estabilizarem
  tvShot('tv-ao-vivo.png');
  log('faixas de áudio:', await win.evaluate(() => window.__audioDebug?.()).catch(() => 'n/a'));

  // 5. Voltar uma vez só avisa ("aperte de novo"); duas vezes → tela inicial
  execFileSync(adb, ['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
  await sleep(700);
  tvShot('tv-voltar-1x.png');
  execFileSync(adb, ['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
  await sleep(3000);
  tvShot('tv-voltar.png');
  // OK do controle no botão focado → reconecta
  execFileSync(adb, ['shell', 'input', 'keyevent', 'KEYCODE_DPAD_CENTER']);
  await sleep(12000);
  tvShot('tv-reconectado.png');

  await win.getByRole('button', { name: 'Encerrar' }).click({ timeout: 5000 });
  await sleep(4000);
  tvShot('tv-encerrado.png');
} catch (e) {
  await win.screenshot({ path: path.join(shots, 'tv-falha-transmissor.png') }).catch(() => {});
  throw e;
} finally {
  if (restoreGameOnly && !(await gameOnly().locator('input').isChecked())) await gameOnly().click();
  if (previousProvider) await win.evaluate((p) => window.api.saveSettings({ tunnelProvider: p }), previousProvider);
  await app.close();
  await patternBrowser.close();
  await sleep(1500);
  const cf = execFileSync('tasklist', ['/FI', 'IMAGENAME eq cloudflared.exe', '/NH'], { encoding: 'latin1' });
  log('cloudflared ainda rodando?', /cloudflared/i.test(cf) ? 'SIM (falha)' : 'não');
}
