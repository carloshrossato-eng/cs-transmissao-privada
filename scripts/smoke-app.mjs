// Teste de fumaça do app real: Electron + sinalização embutida + túnel Cloudflare + espectador no Chrome.
// Captura uma janela de PADRÃO DE TESTE (nunca o jogo). Uso: node scripts/smoke-app.mjs [pasta-de-screenshots]
import { _electron as electron, chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { root } from './aliases.mjs';

const shots = process.argv[2] ?? path.join(root, 'test-results');
const log = (...a) => console.log('[smoke]', ...a);
const PATTERN_TITLE = 'CS-TEST-PATTERN';

// 1. Janela visível com animação, para ser capturada
const patternBrowser = await chromium.launch({
  channel: 'chrome',
  headless: false,
  // o Playwright silencia o Chrome por padrão (--mute-audio); sem som não há o que capturar
  ignoreDefaultArgs: ['--mute-audio'],
  args: ['--window-size=1280,760', '--autoplay-policy=no-user-gesture-required'],
});
const pattern = await patternBrowser.newPage({ viewport: { width: 1280, height: 720 } });
await pattern.setContent(`<title>${PATTERN_TITLE}</title><body style="margin:0;background:#000">
<canvas id=c width=1280 height=720></canvas><script>
const x=document.getElementById('c').getContext('2d');let f=0;(function d(){f++;x.fillStyle='hsl('+(f%360)+',70%,45%)';x.fillRect(0,0,1280,720);
x.fillStyle='#fff';x.font='bold 120px sans-serif';x.fillText('TESTE '+f,80,380);requestAnimationFrame(d)})();</script>`);

// 2. App
// SMOKE_EXE=release\win-unpacked\<app>.exe testa o app empacotado
const app = process.env.SMOKE_EXE
  ? await electron.launch({ executablePath: process.env.SMOKE_EXE })
  : await electron.launch({ args: ['.'], cwd: root });
const win = await app.firstWindow();
await win.waitForSelector('.source', { timeout: 20_000 });
await win.locator('.source', { hasText: PATTERN_TITLE }).first().click();
// faixa de áudio: o programa da janela de teste (marcada antes de iniciar)
await win.waitForTimeout(1500); // lista de programas carregando
const hwnd = await win.evaluate(async (t) => (await window.api.listAudioWindows()).find((w) => w.title.startsWith(t))?.hwnd, PATTERN_TITLE);
if (hwnd) await win.locator('.chip-add select').selectOption(hwnd);
else log('janela de teste não apareceu na lista de áudio');
await win.getByRole('button', { name: 'Iniciar' }).click();
log('sessão iniciando…');
const linkInput = win.locator('input.link');
await linkInput.waitFor({ timeout: 45_000 });
const url = await linkInput.inputValue();
log('link:', url.replace(/^https:\/\/[^/]+/, 'https://<aleatório>.trycloudflare.com'));

// 3. Espectador (outro navegador) pelo link público
const viewerBrowser = await chromium.launch({ channel: 'chrome', headless: true });
const viewer = await viewerBrowser.newPage();
let state = 'n/a';
const t0 = Date.now();
for (let i = 0; i < 40; i++) {
  try {
    await viewer.goto(url, { timeout: 15_000 });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 1500)); // DNS do trycloudflare ainda propagando
  }
}
// "Só o jogo" (ligado por padrão): o CS2 não está na frente, então o amigo deve ver "Fora do jogo"
const gameOnly = win.locator('label.switch', { hasText: 'Só o jogo' }).locator('input');
for (let i = 0; i < 60; i++) {
  state = await viewer.evaluate(() => window.__viewer?.getState()).catch(() => 'n/a');
  if (state === 'away' || state === 'live') break;
  await new Promise((r) => setTimeout(r, 1000));
}
log('com "Só o jogo" e o CS fora da tela, o espectador vê:', state, state === 'away' ? '(OK)' : '(ESPERAVA away)');
// desliga a chave: a imagem deve aparecer
if (await gameOnly.isChecked()) await win.locator('label.switch', { hasText: 'Só o jogo' }).click();
for (let i = 0; i < 30; i++) {
  state = await viewer.evaluate(() => window.__viewer?.getState()).catch(() => 'n/a');
  if (state === 'live') break;
  await new Promise((r) => setTimeout(r, 500));
}
log('estado do espectador:', state, `(${Math.round((Date.now() - t0) / 1000)} s)`);
await new Promise((r) => setTimeout(r, 6000)); // deixa a taxa subir
// FPS da própria janela de teste: se ela desenha menos que o preset, a captura não tem como entregar mais
const patternFps = await pattern.evaluate(
  () => new Promise((r) => { let n = 0; const t = performance.now(); (function c() { n++; if (performance.now() - t < 2000) requestAnimationFrame(c); else r(n / 2); })(); }),
);
log('janela de teste desenhando a', patternFps, 'fps');
const video = await viewer.evaluate(() => {
  const v = document.getElementById('video');
  return { w: v.videoWidth, h: v.videoHeight, t: v.currentTime.toFixed(1) };
});
log('vídeo recebido:', video);
// Áudio: a janela de teste toca um tom baixo; liga "Transmitir áudio do jogo" e mede a energia recebida
if (process.env.SMOKE_AUDIO !== '0') {
  await pattern.evaluate(() => {
    const ctx = new AudioContext();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    g.gain.value = 0.03;
    o.frequency.value = 440;
    o.connect(g).connect(ctx.destination);
    o.start();
    setTimeout(() => ctx.close(), 9000);
  });
  await win.locator('.chip.on').waitFor({ timeout: 10_000 }).catch(() => log('faixa de áudio não ficou no ar'));
  await new Promise((r) => setTimeout(r, 1500));
  log('faixas vistas pelo espectador:', JSON.stringify(await viewer.evaluate(() => window.__viewer.tracks())));
  // decodifica o áudio recebido (todas as faixas) e mede o pico por 3 s
  const peak = await viewer.evaluate(async () => {
    const ctx = new AudioContext();
    await ctx.resume();
    const an = ctx.createAnalyser();
    an.fftSize = 2048;
    for (const el of document.querySelectorAll('#audios audio')) {
      if (el.srcObject) ctx.createMediaStreamSource(el.srcObject).connect(an);
    }
    const buf = new Float32Array(an.fftSize);
    let p = 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      an.getFloatTimeDomainData(buf);
      for (const v of buf) p = Math.max(p, Math.abs(v));
    }
    return p;
  });
  log('pico de áudio no espectador:', peak.toFixed(4), peak > 0.005 ? '(OK, há som)' : '(SEM SOM)');
  log('diagnóstico do áudio no app:', await win.evaluate(() => window.__audioDebug?.()));
  // avisos: cada um é um .alert no painel da transmissão (allInnerTexts não falha com 0 ou vários)
  const notices = (await win.locator('.side .alert').allInnerTexts().catch(() => [])).join('\n');
  if (notices.trim()) log('avisos:', notices);
}
const metrics = (await win.locator('.side').innerText().catch(() => '')).split('\n').filter((l) => /fps|Mbps|Espectador/.test(l)).join('\n');
log('métricas do transmissor:\n' + metrics);
log('espectadores:', (await win.locator('.viewers').innerText().catch(() => '')).replace(/\s+/g, ' '));
await win.screenshot({ path: path.join(shots, 'smoke-sender.png') });
await viewer.screenshot({ path: path.join(shots, 'smoke-viewer.png') });

// restaura "Só o jogo" ligado (padrão)
if (!(await gameOnly.isChecked())) await win.locator('label.switch', { hasText: 'Só o jogo' }).click();

// 4. Encerrar e checar revogação
await win.getByRole('button', { name: 'Encerrar' }).click();
for (let i = 0; i < 10 && state !== 'ended'; i++) {
  await new Promise((r) => setTimeout(r, 500));
  state = await viewer.evaluate(() => window.__viewer.getState());
}
log('após encerrar, espectador:', state);
await app.close();
await new Promise((r) => setTimeout(r, 1500));
const cf = execFileSync('tasklist', ['/FI', 'IMAGENAME eq cloudflared.exe', '/NH'], { encoding: 'latin1' });
log('cloudflared ainda rodando?', /cloudflared/i.test(cf) ? 'SIM (falha)' : 'não');
await viewerBrowser.close();
await patternBrowser.close();
