import { test, expect, devices, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSignalingServer, type SignalingServer } from '../packages/signaling/src/index';

/**
 * Ponta a ponta com mídia sintética: um "transmissor" de teste (página com canvas.captureStream)
 * fala com a sinalização real pelo mesmo caminho in-process que o app Electron usa, e o espectador
 * real (build de dist/viewer) assiste pelo navegador.
 */

const viewerDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../dist/viewer');

let srv: SignalingServer;
let roomId: string;

test.beforeEach(async () => {
  srv = await createSignalingServer({ viewerDir, getAllowedOrigins: () => [srv.localOrigin] });
  roomId = srv.createRoom(() => []).roomId;
});
test.afterEach(async () => {
  await srv.close();
});

/** Abre a página do transmissor de teste e liga-a à sinalização. */
async function startHost(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${srv.localOrigin}/healthz`);
  await page.exposeFunction('sendSignal', (msg: any) => srv.sendFromHost(msg));
  srv.onHostMessage((m) => void page.evaluate((mm) => (window as any).onSignal(mm), m).catch(() => {}));
  await page.evaluate(() => {
    const w = window as any;
    const c = document.createElement('canvas');
    c.width = 1280;
    c.height = 720;
    const ctx = c.getContext('2d')!;
    let f = 0;
    setInterval(() => {
      ctx.fillStyle = `hsl(${f++ % 360},70%,50%)`;
      ctx.fillRect(0, 0, 1280, 720);
    }, 33);
    const track = c.captureStream(30).getVideoTracks()[0]!;
    // duas "faixas de áudio" de programas diferentes (tons), como o app faz por processo
    const actx = new AudioContext();
    const tone = (hz: number) => {
      const o = actx.createOscillator();
      o.frequency.value = hz;
      const d = actx.createMediaStreamDestination();
      o.connect(d);
      o.start();
      return d.stream.getAudioTracks()[0]!;
    };
    const audios = [
      { name: 'Counter-Strike 2', track: tone(440) },
      { name: 'Spotify', track: tone(660) },
    ];
    // um PeerConnection por espectador (host de teste simples: cobre a página e a sinalização; o repetidor está em relay.spec.ts)
    const peers = new Map<string, { pc: RTCPeerConnection; dc: RTCDataChannel; at: RTCRtpTransceiver[] }>();
    w.peerCount = () => peers.size;
    w.control = (m: any) => {
      for (const p of peers.values()) if (p.dc.readyState === 'open') p.dc.send(JSON.stringify(m));
    };
    const sendInfo = (p: { dc: RTCDataChannel; at: RTCRtpTransceiver[] }) => {
      p.dc.send(JSON.stringify({ type: 'tracks', tracks: audios.map((a, i) => ({ mid: p.at[i]!.mid, name: a.name, active: true })) }));
    };
    w.onSignal = async (m: any) => {
      if (m.type === 'peer-joined') {
        peers.get(m.viewerId)?.pc.close();
        const pc = new RTCPeerConnection();
        pc.addTransceiver(track, { direction: 'sendonly' });
        const at = audios.map((a) => pc.addTransceiver(a.track, { direction: 'sendonly' }));
        const dc = pc.createDataChannel('control');
        const peer = { pc, dc, at };
        peers.set(m.viewerId, peer);
        dc.onopen = () => sendInfo(peer);
        pc.onicecandidate = (e) =>
          w.sendSignal({ type: 'ice', viewerId: m.viewerId, candidate: e.candidate ? e.candidate.toJSON() : null });
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        w.sendSignal({ type: 'offer', viewerId: m.viewerId, sdp: pc.localDescription!.sdp });
        return;
      }
      if (m.type === 'peer-left') {
        peers.get(m.viewerId)?.pc.close();
        peers.delete(m.viewerId);
        return;
      }
      const p = peers.get(m.viewerId);
      if (!p) return;
      if (m.type === 'answer') {
        await p.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        const sender = p.pc.getSenders()[0]!;
        const prm = sender.getParameters();
        (prm as any).degradationPreference = 'maintain-resolution';
        prm.encodings.forEach((e) => (e.maxBitrate = 6_000_000));
        await sender.setParameters(prm);
      } else if (m.type === 'ice' && m.candidate) await p.pc.addIceCandidate(m.candidate);
    };
  });
  return page;
}

const viewerState = (p: Page) => p.evaluate(() => (window as any).__viewer.getState());

async function openViewer(browser: Browser, id = roomId) {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${srv.localOrigin}/r/${id}`);
  return page;
}

test('espectador recebe o vídeo', async ({ browser }) => {
  await startHost(browser);
  const viewer = await openViewer(browser);
  await expect.poll(() => viewerState(viewer), { timeout: 15_000 }).toBe('live');
  const t1 = await viewer.evaluate(() => (document.getElementById('video') as HTMLVideoElement).currentTime);
  // com maintain-resolution, a resolução cheia chega logo após o início
  await expect
    .poll(() => viewer.evaluate(() => (document.getElementById('video') as HTMLVideoElement).videoWidth), { timeout: 15_000 })
    .toBe(1280);
  const info = await viewer.evaluate(() => {
    const v = document.getElementById('video') as HTMLVideoElement;
    return { h: v.videoHeight, t: v.currentTime };
  });
  expect(info.h).toBe(720);
  expect(info.t).toBeGreaterThan(t1);
});

test('5 espectadores ao mesmo tempo, contador e sala cheia no 6º', async ({ browser }) => {
  test.setTimeout(90_000);
  const host = await startHost(browser);
  const vs: Page[] = [];
  for (let i = 0; i < 5; i++) vs.push(await openViewer(browser));
  for (const v of vs) await expect.poll(() => viewerState(v), { timeout: 20_000 }).toBe('live');
  expect(await host.evaluate(() => (window as any).peerCount())).toBe(5);
  await expect.poll(() => vs[0]!.evaluate(() => (window as any).__viewer.viewers())).toBe(5);
  await expect(vs[0]!.locator('#viewers')).toBeVisible();
  const extra = await openViewer(browser);
  await expect.poll(() => viewerState(extra)).toBe('full');
  await expect(extra.locator('#overlay-title')).toHaveText('Sala cheia');
  // um sai: contagem cai para 4
  await vs[4]!.close();
  await expect.poll(() => vs[0]!.evaluate(() => (window as any).__viewer.viewers()), { timeout: 15_000 }).toBe(4);
});

test('faixas de áudio separadas: o espectador vê os nomes e escolhe o que ouvir', async ({ browser }) => {
  await startHost(browser);
  const v = await openViewer(browser);
  await expect.poll(() => viewerState(v), { timeout: 15_000 }).toBe('live');
  await expect
    .poll(() => v.evaluate(() => (window as any).__viewer.tracks().map((t: any) => t.name).sort()))
    .toEqual(['Counter-Strike 2', 'Spotify']);
  // som ainda não liberado: tudo mudo até o toque
  expect(await v.evaluate(() => (window as any).__viewer.tracks().every((t: any) => t.muted))).toBe(true);
  await v.locator('#unmute').click();
  await expect.poll(() => v.evaluate(() => (window as any).__viewer.tracks().every((t: any) => !t.muted))).toBe(true);
  // desmarca o Spotify no painel de faixas
  await v.mouse.move(10, 10);
  await v.locator('#tracks-btn').click();
  await v.locator('.track-row', { hasText: 'Spotify' }).locator('input[type=checkbox]').uncheck();
  const tracks = await v.evaluate(() => (window as any).__viewer.tracks());
  expect(tracks.find((t: any) => t.name === 'Spotify').muted).toBe(true);
  expect(tracks.find((t: any) => t.name === 'Counter-Strike 2').muted).toBe(false);
});

test('só o jogo: alt-tab mostra "Fora do jogo" e volta sozinho', async ({ browser }) => {
  const host = await startHost(browser);
  const v = await openViewer(browser);
  await expect.poll(() => viewerState(v), { timeout: 15_000 }).toBe('live');
  await host.evaluate(() => (window as any).control({ type: 'away' }));
  await expect.poll(() => viewerState(v)).toBe('away');
  await expect(v.locator('#overlay-title')).toHaveText('Fora do jogo');
  await host.evaluate(() => (window as any).control({ type: 'back' }));
  await expect.poll(() => viewerState(v)).toBe('live');
  await expect(v.locator('#overlay')).toBeHidden();
});

test('encerrar invalida o link', async ({ browser }) => {
  await startHost(browser);
  const v = await openViewer(browser);
  await expect.poll(() => viewerState(v), { timeout: 15_000 }).toBe('live');
  srv.closeRoom('ended');
  await expect.poll(() => viewerState(v)).toBe('ended');
  await expect(v.locator('#overlay-title')).toHaveText('Transmissão encerrada');
  await v.reload();
  await expect.poll(() => viewerState(v)).toBe('invalid');
  await expect(v.locator('#overlay-title')).toHaveText('Link inválido ou expirado');
});

test('sala inexistente mostra link inválido', async ({ browser }) => {
  const v = await openViewer(browser, 'ZZZZZZZZZZZZZZZZZZZZZZ');
  await expect.poll(() => viewerState(v)).toBe('invalid');
  const v2 = await openViewer(browser, 'curto');
  await expect.poll(() => viewerState(v2)).toBe('invalid');
});

test('pausar e retomar', async ({ browser }) => {
  const host = await startHost(browser);
  const v = await openViewer(browser);
  await expect.poll(() => viewerState(v), { timeout: 15_000 }).toBe('live');
  await host.evaluate(() => (window as any).control({ type: 'paused' }));
  await expect.poll(() => viewerState(v)).toBe('paused');
  await host.evaluate(() => (window as any).control({ type: 'resumed' }));
  await expect.poll(() => viewerState(v)).toBe('live');
});

test('celular: layout em pé e deitado', async ({ browser }) => {
  await startHost(browser);
  const ctx = await browser.newContext({
    ...devices['Pixel 7'],
    defaultBrowserType: undefined,
  } as any);
  const v = await ctx.newPage();
  await v.goto(`${srv.localOrigin}/r/${roomId}`);
  await expect.poll(() => viewerState(v), { timeout: 15_000 }).toBe('live');
  const vp = v.viewportSize()!;
  // em pé: vídeo ocupa a largura toda e a barra fica abaixo dele, visível
  // (espera o layout assentar em vez de um tempo fixo)
  const portrait = async () => {
    const box = await v.locator('#video').boundingBox();
    const bar = await v.locator('#bar').boundingBox();
    return {
      fullWidth: !!box && Math.round(box.width) === vp.width,
      barBelow: !!box && !!bar && bar.y >= box.y + box.height - 1,
    };
  };
  await expect.poll(portrait, { timeout: 10_000 }).toEqual({ fullWidth: true, barBelow: true });
  await expect(v.locator('#bar')).toHaveCSS('opacity', '1');
  // botões com área de toque ≥ 44 px
  const fs = await v.locator('#fs').boundingBox();
  expect(fs!.height).toBeGreaterThanOrEqual(44);
  await v.screenshot({ path: 'test-results/mobile-portrait.png' });
  await v.setViewportSize({ width: vp.height, height: vp.width });
  // deitado: o vídeo ocupa a altura toda
  await expect
    .poll(async () => Math.round((await v.locator('#video').boundingBox())?.height ?? 0), { timeout: 10_000 })
    .toBe(vp.width);
  await v.screenshot({ path: 'test-results/mobile-landscape.png' });
});

test('página tem CSP e não vaza referrer', async ({ request }) => {
  const res = await request.get(`${srv.localOrigin}/r/${roomId}`);
  expect(res.headers()['content-security-policy']).toContain("default-src 'none'");
  expect(res.headers()['referrer-policy']).toBe('no-referrer');
});
