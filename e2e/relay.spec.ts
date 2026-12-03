import { test, expect, type Browser, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSignalingServer, type SignalingServer } from '../packages/signaling/src/index';
import { Relay } from '../apps/sender/src/main/relay';
import type { RelayViewer } from '../apps/sender/src/shared/api';
import { BitrateGovernor } from '../packages/webrtc-core/src/governor';

/**
 * Repetidor local de verdade (werift): o "app" (uma página do Chrome) codifica o vídeo UMA vez
 * e manda ao repetidor; o repetidor copia os pacotes para cada espectador real.
 */

const viewerDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../dist/viewer');

let srv: SignalingServer;
let relay: Relay;
let roomPath: string;
let viewersNow: RelayViewer[] = [];
let relayLog: Array<{ event: string; data?: Record<string, unknown> }> = [];

test.beforeEach(async () => {
  srv = await createSignalingServer({ viewerDir, getAllowedOrigins: () => [srv.localOrigin] });
  relay = new Relay({
    getIceServers: () => [],
    relayOnly: () => false,
    signal: (m) => srv.sendFromHost(m),
    onViewers: (l) => (viewersNow = l),
    log: (event, data) => relayLog.push({ event, data }),
  });
  relayLog = [];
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
  await relay.perfReport(); // zera a medição
  const late = await openViewer(browser);
  const t0 = Date.now();
  await expect
    .poll(() => late.evaluate(() => (document.getElementById('video') as HTMLVideoElement).videoWidth), { timeout: 15_000 })
    .toBeGreaterThan(0);
  console.log('imagem para quem entrou depois em', Date.now() - t0, 'ms');
  // a medição conta o pedido de quadro-chave da entrada e o quadro-chave que o codificador mandou.
  // Cada relatório zera a contagem, então soma os relatórios até aparecerem os dois.
  const seen = { entrada: 0, chaves: 0, chaveKB: 0 };
  await expect
    .poll(
      async () => {
        const perf: any = await relay.perfReport();
        seen.entrada += perf.pedidosChave.entrada ?? 0;
        seen.chaves += perf.codificador.chaves ?? 0;
        seen.chaveKB = Math.max(seen.chaveKB, perf.codificador.chaveKB ?? 0);
        return seen.entrada > 0 && seen.chaves > 0 && seen.chaveKB > 0;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  console.log('perf (somado):', JSON.stringify(seen));
  expect(seen.entrada).toBeGreaterThan(0);
  expect(seen.chaves).toBeGreaterThan(0);
  expect(seen.chaveKB).toBeGreaterThan(0);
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

test('repetidor: TV Box sem H.264 no WebRTC recebe o vídeo pelo DataChannel (sem codificar de novo)', async ({ browser }) => {
  test.setTimeout(90_000);
  const app = await startApp(browser);
  relay.setTracks([{ index: 0, name: 'Counter-Strike 2', active: true }]);
  // WebView antiga: o WebRTC não lista H.264 (mas o <video> comum toca H.264)
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    const orig = RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver);
    RTCRtpReceiver.getCapabilities = (kind: string) => {
      const c = orig(kind);
      if (c && kind === 'video') c.codecs = c.codecs.filter((x) => x.mimeType.toLowerCase() !== 'video/h264');
      return c;
    };
    const Orig = RTCPeerConnection;
    (window as any).__pcs = [];
    (window as any).RTCPeerConnection = function (cfg?: RTCConfiguration) {
      const p = new Orig(cfg);
      (window as any).__pcs.push(p);
      return p;
    };
    (window as any).RTCPeerConnection.prototype = Orig.prototype;
  });
  const tv = await ctx.newPage();
  await tv.goto(`${srv.localOrigin}${roomPath}`);
  const normal = await openViewer(browser);
  expect(await tv.evaluate(() => (window as any).__viewer.videoMode())).toBe('mse');
  expect(await normal.evaluate(() => (window as any).__viewer.videoMode())).toBe('webrtc');

  await expect.poll(() => viewerState(tv), { timeout: 25_000 }).toBe('live');
  await expect.poll(() => viewerState(normal), { timeout: 25_000 }).toBe('live');
  const vid = () =>
    tv.evaluate(() => {
      const v = document.getElementById('video') as HTMLVideoElement;
      const b = v.buffered;
      return { w: v.videoWidth, h: v.videoHeight, t: v.currentTime, lag: b.length ? b.end(b.length - 1) - v.currentTime : -1, mse: v.src.startsWith('blob:') };
    });
  await expect.poll(async () => (await vid()).w, { timeout: 15_000 }).toBe(1280);
  const a = await vid();
  expect(a.mse).toBe(true);
  await tv.waitForTimeout(3000);
  const b = await vid();
  console.log('TV (MSE):', b);
  expect(b.t - a.t).toBeGreaterThan(2); // o vídeo anda
  expect(b.lag).toBeLessThan(0.6); // e não acumula atraso

  // medição ("perf" no log): enxerga o codificador e os dois tipos de espectador
  await relay.perfReport();
  await tv.waitForTimeout(2000);
  const perf: any = await relay.perfReport();
  console.log('perf:', JSON.stringify(perf));
  expect(perf.codificador.fps).toBeGreaterThan(10);
  expect(perf.codificador.kbps).toBeGreaterThan(100);
  expect(perf.espectadores.map((e: any) => e.via).sort()).toEqual(['rtp', 'tv-mse']);
  for (const e of perf.espectadores) expect(e.kbps).toBeGreaterThan(50);
  // o espectador comum conta o que apareceu na tela dele (relatório a cada ~5 s)
  let tela: any = null;
  await expect
    .poll(
      async () => {
        const r: any = await relay.perfReport();
        tela = r.espectadores.find((e: any) => e.via === 'rtp')?.tela ?? tela;
        return tela?.fps ?? 0;
      },
      { timeout: 25_000, intervals: [3000] },
    )
    .toBeGreaterThan(5);
  console.log('tela do espectador:', JSON.stringify(tela));
  // vídeo do codificador → repetidor: buffer grande e a perda contada no relatório
  expect(Number(relayLog.find((l) => l.event === 'relay-upstream')?.data?.bufferKB)).toBeGreaterThanOrEqual(4096);
  const p2: any = await relay.perfReport();
  expect(typeof p2.codificador.subidaPerdidos).toBe('number');
  console.log('subida:', p2.codificador.subidaPerdidos, 'perdidos,', p2.codificador.subidaNacks, 'pedidos de reenvio');
  expect(tela.bufferMs).toBeGreaterThan(0);
  // o áudio continua pelo WebRTC
  await expect.poll(() => tv.evaluate(() => (window as any).__viewer.tracks()[0]?.name)).toBe('Counter-Strike 2');

  // o vídeo NÃO vai em dobro para a TV (nada de RTP de vídeo) e o app segue com um codificador
  const rtp = await tv.evaluate(async () => {
    let bytes = 0;
    const pcs: RTCPeerConnection[] = (window as any).__pcs ?? [];
    for (const p of pcs) (await p.getStats()).forEach((s: any) => s.type === 'inbound-rtp' && s.kind === 'video' && (bytes += s.bytesReceived));
    return bytes;
  });
  expect(rtp).toBe(0);
  const enc = await app.evaluate(async () => {
    let n = 0;
    (await (window as any).pc.getStats()).forEach((s: any) => s.type === 'outbound-rtp' && s.kind === 'video' && n++);
    return n;
  });
  expect(enc).toBe(1);

  // fora do jogo e de volta: o vídeo volta a andar
  relay.control({ type: 'away' });
  await expect.poll(() => viewerState(tv)).toBe('away');
  relay.control({ type: 'back' });
  await expect.poll(() => viewerState(tv)).toBe('live');
  const c = await vid();
  await tv.waitForTimeout(1500);
  expect((await vid()).t).toBeGreaterThan(c.t);
});

test('repetidor: espectador que recusa a faixa de vídeo (porta 0, sem H.264) recebe quadros pelo DataChannel', async ({ browser }) => {
  test.setTimeout(60_000);
  await startApp(browser);
  // "WebView antiga" feita com o werift: só conhece VP8, então a resposta recusa o vídeo
  const { RTCPeerConnection: WPC, RTCRtpCodecParameters } = await import('werift');
  const { FrameReassembler } = await import('../packages/webrtc-core/src/index');
  const pc = new WPC({
    codecs: {
      video: [new RTCRtpCodecParameters({ mimeType: 'video/VP8', clockRate: 90000 })],
      audio: [new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2 })],
    },
  });
  const id = 'tvbox-old1';
  const frames: Array<{ key: boolean; size: number }> = [];
  const re = new FrameReassembler();
  relay['opts'].signal = async (m: any) => {
    if (m.viewerId !== id) return srv.sendFromHost(m);
    if (m.type === 'offer') {
      await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp });
      const dc = pc.createDataChannel('video', { ordered: true });
      dc.onMessage.subscribe((d: any) => {
        const f = re.push(new Uint8Array(d));
        if (f) frames.push({ key: f.key, size: f.avcc.length });
      });
      await pc.setLocalDescription(await pc.createAnswer());
      expect(pc.localDescription!.sdp).toMatch(/m=video 0 /);
      await relay.onAnswer(id, pc.localDescription!.sdp);
    } else if (m.type === 'ice' && m.candidate) await pc.addIceCandidate(m.candidate);
  };
  pc.onIceCandidate.subscribe((c) => c && void relay.onIce(id, { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null }));
  await relay.addViewer(id);
  await expect.poll(() => frames.length, { timeout: 20_000 }).toBeGreaterThan(30);
  expect(frames[0]!.key).toBe(true); // começa por um quadro-chave
  console.log('quadros pelo DataChannel:', frames.length, 'primeiro:', frames[0]);
  await pc.close();
});

test('repetidor: perda na rede do espectador chega ao controle de taxa, que baixa só a taxa', async ({ browser }) => {
  test.setTimeout(90_000);
  // repetidor com 30% de perda simulada na saída para o espectador (rede muito ruim: o
  // reenvio cobre, mas reenviar tanto já conta para baixar a taxa)
  await relay.close();
  relay = new Relay({
    getIceServers: () => [],
    relayOnly: () => false,
    signal: (m) => srv.sendFromHost(m),
    onViewers: (l) => (viewersNow = l),
    log: () => {},
    testViewerLossPct: 30,
  });
  await startApp(browser);
  const v = await openViewer(browser);
  await expect.poll(() => viewerState(v), { timeout: 25_000 }).toBe('live');
  const gov = new BitrateGovernor(4000, 1000);
  let decision: ReturnType<BitrateGovernor['update']> = null;
  let seen: Awaited<ReturnType<Relay['linkStats']>> | null = null;
  for (let i = 0; i < 20 && !decision; i++) {
    await v.waitForTimeout(1000);
    seen = await relay.linkStats();
    decision = gov.update(Date.now(), seen.links, seen.sentKbps);
  }
  console.log('rede do espectador:', JSON.stringify(seen), 'decisão:', decision);
  expect(seen!.sentKbps).toBeGreaterThan(0);
  expect(seen!.links[0]!.retxPct).toBeGreaterThan(20);
  expect(decision).toMatchObject({ reason: 'perda' });
  expect(decision!.capKbps).toBeLessThan(4000);
});
