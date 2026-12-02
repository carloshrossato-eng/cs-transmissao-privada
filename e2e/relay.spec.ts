import { test, expect, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSignalingServer, type SignalingServer } from '../packages/signaling/src/index';
import { Relay, type ViewerStatus } from '../apps/sender/src/main/relay';

/**
 * Repetidor local de verdade (werift): o "app" (uma página do Chrome) codifica o vídeo UMA vez
 * e manda ao repetidor; o repetidor copia os pacotes para cada espectador real.
 */

const viewerDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../dist/viewer');

let srv: SignalingServer;
let relay: Relay;
let roomPath: string;
let viewersNow: ViewerStatus[] = [];

test.beforeEach(async () => {
  srv = await createSignalingServer({ viewerDir, getAllowedOrigins: () => [srv.localOrigin] });
  relay = new Relay({
    getIceServers: () => [],
    relayOnly: () => false,
    signal: (m) => srv.sendFromHost(m),
    onViewers: (l) => (viewersNow = l),
    log: () => {},
  });
  srv.onHostMessage((m) => {
    if (m.type === 'peer-joined') void relay.addViewer(m.viewerId);
    else if (m.type === 'peer-left') relay.removeViewer(m.viewerId);
    else if (m.type === 'answer') void relay.onAnswer(m.viewerId, m.sdp);
    else if (m.type === 'ice') void relay.onIce(m.viewerId, m.candidate);
  });
  roomPath = srv.createRoom(() => []).path;
});
test.afterEach(async () => {
  await relay.close();
  await srv.close();
});

/** Página que faz o papel do app: uma única conexão (uma codificação) até o repetidor. */
async function startApp(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${srv.localOrigin}/healthz`);
  await page.exposeFunction('relayConnect', (sdp: string) => relay.connectUpstream(sdp, 3000, 4000));
  await page.evaluate(async () => {
    const w = window as any;
    const c = document.createElement('canvas');
    c.width = 1280;
    c.height = 720;
    const g = c.getContext('2d')!;
    let f = 0;
    setInterval(() => {
      g.fillStyle = `hsl(${f++ % 360},70%,50%)`;
      g.fillRect(0, 0, 1280, 720);
      g.fillStyle = '#fff';
      g.fillRect((f * 7) % 1200, 300, 80, 80);
    }, 33);
    const video = c.captureStream(30).getVideoTracks()[0]!;
    const actx = new AudioContext();
    const o = actx.createOscillator();
    const d = actx.createMediaStreamDestination();
    o.connect(d);
    o.start();
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    w.pc = pc;
    const vt = pc.addTransceiver(video, { direction: 'sendonly' });
    const caps = RTCRtpSender.getCapabilities('video')!;
    vt.setCodecPreferences([
      ...caps.codecs.filter((x) => x.mimeType === 'video/H264' && /packetization-mode=1/.test(x.sdpFmtpLine ?? '') && /42001f/i.test(x.sdpFmtpLine ?? '')),
      ...caps.codecs.filter((x) => /rtx/i.test(x.mimeType)),
    ]);
    pc.addTransceiver(d.stream.getAudioTracks()[0]!, { direction: 'sendonly' });
    for (let i = 1; i < 4; i++) pc.addTransceiver('audio', { direction: 'sendonly' });
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise<void>((r) => {
      if (pc.iceGatheringState === 'complete') return r();
      pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && r());
      setTimeout(r, 2000);
    });
    const answer = await w.relayConnect(pc.localDescription!.sdp);
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
  });
  return page;
}

const viewerState = (p: Page) => p.evaluate(() => (window as any).__viewer.getState());
async function openViewer(browser: Browser) {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${srv.localOrigin}${roomPath}`);
  return page;
}

test('repetidor: uma codificação, três espectadores recebem o vídeo e o áudio', async ({ browser }) => {
  test.setTimeout(90_000);
  const app = await startApp(browser);
  relay.setTracks([{ index: 0, name: 'Counter-Strike 2', active: true }]);
  const vs: Page[] = [];
  for (let i = 0; i < 3; i++) vs.push(await openViewer(browser));
  for (const v of vs) await expect.poll(() => viewerState(v), { timeout: 25_000 }).toBe('live');
  for (const v of vs) {
    await expect
      .poll(() => v.evaluate(() => (document.getElementById('video') as HTMLVideoElement).videoWidth), { timeout: 15_000 })
      .toBeGreaterThan(0);
    await expect.poll(() => v.evaluate(() => (window as any).__viewer.tracks()[0]?.name)).toBe('Counter-Strike 2');
  }
  expect(relay.viewerCount).toBe(3);
  await expect.poll(() => viewersNow.filter((x) => x.state === 'live').length, { timeout: 10_000 }).toBe(3);

  // o "app" continua com UMA conexão e UM codificador de vídeo, não importa quantos assistem
  const enc = await app.evaluate(async () => {
    const stats: any[] = [];
    (await (window as any).pc.getStats()).forEach((s: any) => s.type === 'outbound-rtp' && s.kind === 'video' && stats.push(s));
    return { encoders: stats.length, framesEncoded: stats[0]?.framesEncoded ?? 0 };
  });
  console.log('codificadores de vídeo no app:', enc);
  expect(enc.encoders).toBe(1);

  // o vídeo continua avançando em todos
  for (const v of vs) {
    const t0 = await v.evaluate(() => (document.getElementById('video') as HTMLVideoElement).currentTime);
    await v.waitForTimeout(1000);
    expect(await v.evaluate(() => (document.getElementById('video') as HTMLVideoElement).currentTime)).toBeGreaterThan(t0);
  }
});

test('repetidor: quem entra depois recebe imagem logo (quadro-chave sob demanda)', async ({ browser }) => {
  test.setTimeout(60_000);
  await startApp(browser);
  const first = await openViewer(browser);
  await expect.poll(() => viewerState(first), { timeout: 25_000 }).toBe('live');
  await first.waitForTimeout(4000);
  const late = await openViewer(browser);
  const t0 = Date.now();
  await expect
    .poll(() => late.evaluate(() => (document.getElementById('video') as HTMLVideoElement).videoWidth), { timeout: 15_000 })
    .toBeGreaterThan(0);
  console.log('imagem para quem entrou depois em', Date.now() - t0, 'ms');
});

test('repetidor: espectador que só aceita Constrained Baseline (como o Safari) também recebe imagem', async ({ browser }) => {
  test.setTimeout(60_000);
  await startApp(browser);
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${srv.localOrigin}/healthz`);
  const ws = `ws://127.0.0.1:${srv.port}/ws`;
  const roomId = roomPath.split('/').pop()!;
  const r = await page.evaluate(
    async ({ ws, roomId }) => {
      const sock = new WebSocket(ws);
      const pc = new RTCPeerConnection();
      const video = document.createElement('video');
      video.muted = true;
      document.body.append(video);
      pc.ontrack = (e) => {
        if (e.track.kind === 'video') {
          video.srcObject = new MediaStream([e.track]);
          void video.play();
        }
      };
      pc.onicecandidate = (e) => sock.send(JSON.stringify({ type: 'ice', candidate: e.candidate ? e.candidate.toJSON() : null }));
      sock.onopen = () => sock.send(JSON.stringify({ type: 'join', roomId }));
      sock.onmessage = async (m) => {
        const msg = JSON.parse(m.data);
        if (msg.type === 'offer') {
          await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
          // aceita SÓ H.264 Constrained Baseline, como o Safari
          const vt = pc.getTransceivers().find((t) => t.receiver.track.kind === 'video')!;
          const caps = RTCRtpReceiver.getCapabilities('video')!.codecs;
          vt.setCodecPreferences(caps.filter((c) => c.mimeType === 'video/H264' && /42e01f/.test(c.sdpFmtpLine ?? '') && /packetization-mode=1/.test(c.sdpFmtpLine ?? '')));
          await pc.setLocalDescription(await pc.createAnswer());
          sock.send(JSON.stringify({ type: 'answer', sdp: pc.localDescription!.sdp }));
        } else if (msg.type === 'ice' && msg.candidate) await pc.addIceCandidate(msg.candidate);
      };
      for (let i = 0; i < 100 && !video.videoWidth; i++) await new Promise((r) => setTimeout(r, 150));
      const negotiated = (pc.remoteDescription?.sdp ?? '').length > 0 && /42e01f/.test(pc.localDescription?.sdp ?? '');
      return { width: video.videoWidth, negotiated };
    },
    { ws, roomId },
  );
  expect(r.negotiated).toBe(true);
  expect(r.width).toBeGreaterThan(0);
});

test('repetidor: pausado/fora do jogo chega a todos', async ({ browser }) => {
  await startApp(browser);
  const v = await openViewer(browser);
  await expect.poll(() => viewerState(v), { timeout: 25_000 }).toBe('live');
  relay.control({ type: 'away' });
  await expect.poll(() => viewerState(v)).toBe('away');
  // quem entra agora já vê "Fora do jogo"
  const late = await openViewer(browser);
  await expect.poll(() => viewerState(late), { timeout: 25_000 }).toBe('away');
  relay.control({ type: 'back' });
  await expect.poll(() => viewerState(v)).toBe('live');
});
