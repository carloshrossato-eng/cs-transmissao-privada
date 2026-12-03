import {
  RTCPeerConnection,
  RTCRtpCodecParameters,
  useAbsSendTime,
  useFIR,
  useNACK,
  usePLI,
  useSdesMid,
  useTransportWideCC,
  useTWCC,
  setTrackSourceCodecs,
  type MediaStreamTrack,
  type RTCDataChannel,
  type RTCRtpTransceiver,
} from 'werift';
import { H264Depacketizer, encodeFrameChunks, normalizeH264AnswerLevels, toAvcc } from '@cs/webrtc-core';
import { MAX_AUDIO_TRACKS, type AudioTrackInfo, type ControlMessage, type HostToServer, type IceServer } from '@cs/protocol';
import type { RelayLinks, RelayViewer } from '../shared/api';
import { parsePlayback, playbackDelta, type PlaybackSnap } from './playback';

/**
 * Repetidor local (SFU): o vídeo é codificado UMA vez pelo navegador do app e chega aqui
 * por uma conexão de loopback. Daqui, os pacotes já codificados são copiados para cada
 * espectador — sem codificar de novo. Pedidos de quadro-chave dos espectadores são
 * encaminhados ao codificador; perdas são retransmitidas a partir de um histórico curto.
 */

/**
 * Perfis H.264: o app codifica em Baseline (42001f), o perfil que o codificador da placa
 * de vídeo (NVENC/AMF/Quick Sync via Media Foundation) usa no Chromium. Aos espectadores
 * anunciamos Baseline e também Constrained Baseline (42e01f, o único que alguns navegadores
 * como o Safari aceitam) — é o mesmo fluxo de vídeo, decodificável dos dois jeitos.
 */
const BASELINE = '42001f';
const CONSTRAINED_BASELINE = '42e01f';

const h264 = (profile: string, twcc = true) =>
  new RTCRtpCodecParameters({
    mimeType: 'video/H264',
    clockRate: 90000,
    rtcpFeedback: twcc ? [useNACK(), usePLI(), useFIR(), useTWCC()] : [useNACK(), usePLI(), useFIR()],
    parameters: `level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=${profile}`,
  });

const codecs = (profiles: string[], twcc = true) => ({
  video: profiles.map((p) => h264(p, twcc)),
  audio: [
    new RTCRtpCodecParameters({
      mimeType: 'audio/opus',
      clockRate: 48000,
      channels: 2,
      parameters: 'minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1',
    }),
  ],
});
const headerExtensions = () => ({
  video: [useSdesMid(), useAbsSendTime(), useTransportWideCC()],
  audio: [useSdesMid()],
});

/**
 * Espectador cujo navegador não decodifica H.264 no WebRTC (TV Box com WebView antiga):
 * ele abre o DataChannel "video" e recebe os mesmos quadros já codificados por ali,
 * para tocar num <video> comum (Media Source Extensions). Nada é codificado de novo.
 */
interface MseSink {
  dc: RTCDataChannel;
  /** Só manda a partir de um quadro-chave (no começo, após perda ou fila cheia). */
  waitingKey: boolean;
  /** Medição (zerada a cada relatório): bytes enviados, quadros pulados, maior fila. */
  bytes: number;
  skips: number;
  maxBuf: number;
}
/** Fila do DataChannel acima disso (~1 s de vídeo): descarta até o próximo quadro-chave. */
const MSE_MAX_BUFFERED = 1024 * 1024;
/** Fila do DataChannel acima disso: a rede da TV Box não está dando conta (pede taxa menor). */
const MSE_BACKLOG = 256 * 1024;

interface Viewer {
  id: string;
  mse?: MseSink;
  label: string;
  pc: RTCPeerConnection;
  video: RTCRtpTransceiver;
  audio: RTCRtpTransceiver[];
  dc: RTCDataChannel;
  state: RelayViewer['state'];
  retries: number;
  /** Contadores do relatório anterior (para calcular a diferença). */
  perfPrev?: { bytes: number; nacks: number; plis: number; rtx: number; sent: number; lost: number };
  /** Contadores da leitura anterior do controle de taxa (perda no intervalo). */
  linkPrev?: { sent: number; lost: number; rtx: number };
  /** Último quadro-chave que este espectador provocou. */
  lastKeyAsk?: number;
  /** Último relatório de reprodução do espectador e o usado no relatório "perf" anterior. */
  playback?: PlaybackSnap;
  playbackPrev?: PlaybackSnap;
}

const KEYFRAME_MIN_INTERVAL_MS = 1000;
/**
 * Cada espectador provoca no máximo 1 quadro-chave a cada 3 s. Em partida, um espectador com
 * a rede afogada (RTT de 2–7 s) pediu ~2 por segundo: 60 quadros-chave em 3 minutos, cada um
 * 150–280 KB indo para TODOS — a imagem de quem tinha rede boa pulsava junto, e as rajadas
 * afogavam ainda mais a rede dele. O primeiro pedido é atendido na hora.
 */
const VIEWER_KEYFRAME_MIN_MS = 3000;
/**
 * A entrada (loopback) NÃO negocia transport-cc/abs-send-time. O retorno TWCC gerado aqui em JS
 * chegava "atrasado" para o estimador do Chrome, que via congestionamento onde não há:
 * medido em 2026-12-02, o alvo do codificador ficava preso em 4864 kbps com 6000 escolhidos e
 * os 2 primeiros segundos saíam a 7–10 FPS. Sem TWCC: 6000 cravados e 30 FPS desde o início.
 * (Com os espectadores o TWCC continua: lá a rede é de verdade.)
 */
const UPSTREAM_TWCC = false;

/** Por que um quadro-chave foi pedido ao codificador. */
type KeyReason = 'entrada' | 'pli' | 'tv';
const newPerf = () => ({
  packets: 0,
  bytes: 0,
  frames: 0,
  keys: 0,
  keyBytes: 0,
  asked: { entrada: 0, pli: 0, tv: 0 } as Record<KeyReason, number>,
  sent: 0,
});
const round1 = (n: number) => Math.round(n * 10) / 10;
/** Mensagem curta de um erro para o log (o log do app ainda tira links e códigos: ver scrub em main.ts). */
const errMessage = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 160);

/** O pacote RTP começa um quadro IDR (quadro-chave)? */
function startsKeyFrame(p: Buffer): boolean {
  if (p.length < 2) return false;
  const t = p[0]! & 0x1f;
  if (t === 5) return true;
  if (t === 28) return (p[1]! & 0x80) !== 0 && (p[1]! & 0x1f) === 5; // FU-A, início
  if (t === 24) {
    // STAP-A: vários NALs (SPS, PPS, IDR) no mesmo pacote
    for (let o = 1; o + 2 < p.length; ) {
      const size = p.readUInt16BE(o);
      if ((p[o + 2]! & 0x1f) === 5) return true;
      o += 2 + size;
    }
  }
  return false;
}

export interface RelayOptions {
  getIceServers: () => IceServer[];
  relayOnly: () => boolean;
  /** Envia sinalização ao espectador (via servidor de sinalização). */
  signal: (msg: HostToServer) => void;
  onViewers: (list: RelayViewer[]) => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Só para testes: simula perda de pacotes na saída para os espectadores (%). */
  testViewerLossPct?: number;
}

export class Relay {
  private up: RTCPeerConnection | null = null;
  private upVideo: { track: MediaStreamTrack; transceiver: RTCRtpTransceiver } | null = null;
  private upAudio: Array<MediaStreamTrack | null> = Array(MAX_AUDIO_TRACKS).fill(null);
  private viewers = new Map<string, Viewer>();
  private seq = 0;
  private lastPli = 0;
  /** Último estado de controle (para quem entra depois). */
  private status: 'paused' | 'away' | null = null;
  private tracks: Array<{ index: number; name: string; active: boolean }> = [];
  private depack = new H264Depacketizer();
  /** Medição de desempenho (zerada a cada relatório). */
  private perf = newPerf();
  private perfAt = Date.now();
  private keyTs = -1;
  /** close() já rodou: nenhum espectador novo entra. */
  private closed = false;

  constructor(private opts: RelayOptions) {}

  /* ---------------- entrada: navegador do app → repetidor (loopback) ---------------- */

  /** Recebe a oferta do navegador do app e devolve a resposta SDP. */
  async connectUpstream(offerSdp: string, targetKbps: number, maxKbps: number): Promise<string> {
    await this.up?.close().catch(() => {});
    this.upVideo = null;
    this.upAudio = Array(MAX_AUDIO_TRACKS).fill(null);
    const up = new RTCPeerConnection({
      codecs: codecs([BASELINE], UPSTREAM_TWCC),
      headerExtensions: UPSTREAM_TWCC ? headerExtensions() : { video: [useSdesMid()], audio: [useSdesMid()] },
      iceServers: [],
      iceUseDefaultStunServer: false,
      iceUseIpv6: false,
      iceAdditionalHostAddresses: ['127.0.0.1'],
    });
    this.up = up;
    up.onTrack.subscribe((track) => {
      const tr = up.getTransceivers().find((t) => t.receiver.tracks.includes(track));
      if (!tr) return;
      if (track.kind === 'video') {
        // a mesma faixa pode ir como Baseline ou Constrained Baseline (mesmo fluxo de vídeo)
        setTrackSourceCodecs(track, [h264(BASELINE), h264(CONSTRAINED_BASELINE)]);
        this.upVideo = { track, transceiver: tr };
        this.depack.reset();
        track.onReceiveRtp.subscribe((rtp) => {
          if (this.upVideo?.track !== track) return;
          this.countUpstream(rtp);
          this.onUpstreamRtp(rtp);
        });
        for (const v of this.viewers.values()) if (!v.mse) void v.video.sender.replaceTrack(track);
        this.requestKeyFrame('entrada', true);
      } else {
        const idx = up.getTransceivers().filter((t) => t.kind === 'audio').indexOf(tr);
        if (idx < 0 || idx >= MAX_AUDIO_TRACKS) return;
        this.upAudio[idx] = track;
        for (const v of this.viewers.values()) void v.audio[idx]?.sender.replaceTrack(track);
      }
    });
    await up.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    await up.setLocalDescription(await up.createAnswer());
    await waitGathering(up);
    const bufKB = enlargeUdpBuffers(up, UPSTREAM_RECV_BUFFER);
    // Loopback não tem limite de banda: o codificador começa E fica na taxa escolhida.
    // (Com mínimo de 60%, o estimador de banda do loopback oscilava sozinho entre ~4 e ~5,8 Mbps
    // com 6 Mbps definidos, e a imagem piorava em cena rápida sem motivo nenhum de rede.)
    const sdp = up.localDescription!.sdp.replace(
      /a=fmtp:(\d+) (.*packetization-mode=1.*)/g,
      (_l, pt: string, params: string) =>
        `a=fmtp:${pt} ${params};x-google-start-bitrate=${targetKbps};x-google-min-bitrate=${targetKbps};x-google-max-bitrate=${maxKbps}`,
    );
    this.opts.log('relay-upstream', { bufferKB: bufKB });
    this.upPrev = null;
    return sdp;
  }

  /**
   * Pede um quadro-chave ao codificador (no máximo 1 por segundo, salvo quem acabou de entrar).
   * Cada quadro-chave é 5–10× maior que um quadro normal e vai para TODOS os espectadores:
   * um espectador com rede ruim pedindo vários seguidos fazia a imagem de todo mundo engasgar.
   */
  private requestKeyFrame(reason: KeyReason, force = false) {
    this.perf.asked[reason]++;
    const now = Date.now();
    if (!this.upVideo || (!force && now - this.lastPli < KEYFRAME_MIN_INTERVAL_MS)) return;
    this.lastPli = now;
    this.perf.sent++;
    const ssrc = this.upVideo.track.ssrc;
    if (ssrc) void this.upVideo.transceiver.receiver.sendRtcpPLI(ssrc).catch(() => {});
  }

  /* ---------------- saída: repetidor → cada espectador ---------------- */

  /**
   * Abre (ou reabre) a conexão com um espectador. O espectador entra no mapa antes de qualquer
   * await: se ele entrar de novo ou o repetidor fechar no meio, quem veio depois fecha esta
   * conexão e este início para sem mandar oferta.
   */
  async addViewer(id: string) {
    if (this.closed) return;
    const old = this.viewers.get(id);
    const label = old?.label ?? `Espectador ${++this.seq}`;
    if (old) this.closeViewer(old, false);
    const pc = new RTCPeerConnection({
      codecs: codecs([BASELINE, CONSTRAINED_BASELINE]),
      headerExtensions: headerExtensions(),
      iceServers: this.opts.getIceServers() as any,
      iceTransportPolicy: this.opts.relayOnly() ? 'relay' : 'all',
      iceUseIpv6: false,
      // repasse direto: nada de segurar pacotes no repetidor
      bandwidthEstimator: 'none',
      // 3 s do que foi enviado: o espectador espera 1 s antes de mostrar e pode pedir de novo
      // várias vezes nesse tempo (14 Mbps × 3 s ≈ 5 MB e ~4.500 pacotes por espectador)
      retransmissionHistory: { durationMs: 3000, maxPackets: 8192, maxBytes: 8 * 1024 * 1024, minRetransmitIntervalMs: 30 },
      // werift 0.29 descarta quando `perda/100 < Math.random()` (invertido): 85 = 15% de perda
      ...(this.opts.testViewerLossPct ? { debug: { outboundPacketLoss: 100 - this.opts.testViewerLossPct } } : {}),
    });
    // tudo síncrono até entrar no mapa
    const video = pc.addTransceiver('video', { direction: 'sendonly' });
    const audio = Array.from({ length: MAX_AUDIO_TRACKS }, () => pc.addTransceiver('audio', { direction: 'sendonly' }));
    const dc = pc.createDataChannel('control', { ordered: true });
    const retries = old?.retries ?? 0;
    // nova tentativa depois de cair (ver 'failed'): continua "reconectando" na tela até ligar
    const v: Viewer = { id, label, pc, video, audio, dc, state: retries > 0 ? 'reconnecting' : 'connecting', retries };
    this.viewers.set(id, v);
    /** Outro addViewer do mesmo espectador ou close() já fechou esta conexão. */
    const replaced = () => this.closed || this.viewers.get(id) !== v;

    video.sender.onPictureLossIndication.subscribe(() => {
      const now = Date.now();
      if (v.lastKeyAsk !== undefined && now - v.lastKeyAsk < VIEWER_KEYFRAME_MIN_MS) {
        this.perf.asked.pli++; // conta o pedido, mas não manda outro quadro-chave para todos
        return;
      }
      v.lastKeyAsk = now;
      this.requestKeyFrame('pli');
    });
    pc.onDataChannel.subscribe((ch) => {
      if (ch.label === 'video' && this.viewers.get(id) === v) this.attachMse(v, ch);
    });
    dc.stateChanged.subscribe((s) => {
      if (s !== 'open') return;
      if (this.status) this.sendTo(v, { type: this.status });
      this.sendTracks(v);
    });
    dc.onMessage.subscribe((m) => {
      const p = parsePlayback(m);
      if (p) v.playback = p;
    });
    pc.onIceCandidate.subscribe((c) => {
      this.opts.signal({ type: 'ice', viewerId: id, candidate: c ? { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null } : null });
    });
    pc.connectionStateChange.subscribe((s) => {
      if (this.viewers.get(id) !== v) return;
      if (s === 'connected') {
        v.state = 'live';
        v.retries = 0;
        // rajada de quadro-chave para até 5 espectadores de uma vez: fila de envio folgada
        enlargeUdpBuffers(pc, VIEWER_SEND_BUFFER, 'send');
        this.requestKeyFrame('entrada', true); // quem acabou de entrar recebe imagem na hora
      } else if (s === 'disconnected') v.state = 'unstable';
      else if (s === 'failed') {
        // recomeça a conexão com o mesmo espectador (algumas tentativas)
        if (v.retries++ < 3) {
          v.state = 'reconnecting';
          void this.addViewer(id).catch((e) => this.opts.log('viewer-add-error', { message: errMessage(e) }));
        } else {
          this.opts.log('viewer-failed');
          this.closeViewer(v);
        }
      }
      this.publish();
    });
    try {
      if (this.upVideo) await video.sender.replaceTrack(this.upVideo.track);
      for (let i = 0; i < MAX_AUDIO_TRACKS; i++) {
        const src = this.upAudio[i];
        if (src) await audio[i]!.sender.replaceTrack(src);
      }
      if (replaced()) return;
      await pc.setLocalDescription(await pc.createOffer());
      if (replaced()) return;
      this.opts.signal({ type: 'offer', viewerId: id, sdp: pc.localDescription!.sdp });
      this.publish();
    } catch (e) {
      if (replaced()) return; // conexão fechada no meio: erro esperado
      this.opts.log('viewer-add-error', { message: errMessage(e) });
      this.closeViewer(v);
    }
  }

  async onAnswer(id: string, sdp: string) {
    const v = this.viewers.get(id);
    if (!v) return;
    // aparelhos com outro nível H.264 (TV Box, emulador) seriam recusados: ver normalizeH264AnswerLevels
    await v.pc.setRemoteDescription({ type: 'answer', sdp: normalizeH264AnswerLevels(sdp, BASELINE, CONSTRAINED_BASELINE) }).catch((e) => this.opts.log('viewer-answer-error', { message: errMessage(e) }));
  }

  async onIce(id: string, candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null) {
    const v = this.viewers.get(id);
    if (!v || !candidate) return;
    await v.pc.addIceCandidate(candidate as any).catch(() => {});
  }

  removeViewer(id: string) {
    const v = this.viewers.get(id);
    if (v) this.closeViewer(v);
  }

  private closeViewer(v: Viewer, publish = true) {
    if (this.viewers.get(v.id) === v) this.viewers.delete(v.id);
    void v.pc.close().catch(() => {});
    if (publish) this.publish();
  }

  private publish() {
    this.opts.onViewers([...this.viewers.values()].map((v) => ({ id: v.id, label: v.label, state: v.state })));
  }

  /* ---------------- vídeo pelo DataChannel (TV Box sem H.264 no WebRTC) ---------------- */

  private attachMse(v: Viewer, dc: RTCDataChannel) {
    v.mse = { dc, waitingKey: true, bytes: 0, skips: 0, maxBuf: 0 };
    // o vídeo não vai mais pelo RTP (o espectador recusou essa faixa): não gasta banda à toa
    void v.video.sender.replaceTrack(null).catch(() => {});
    dc.onMessage.subscribe((m) => {
      if (String(m) === 'key') this.requestKeyFrame('tv');
    });
    dc.stateChanged.subscribe((s) => {
      if (s === 'open') this.requestKeyFrame('entrada', true);
      else if ((s === 'closed' || s === 'closing') && v.mse?.dc === dc) v.mse = undefined;
    });
    if (dc.readyState === 'open') this.requestKeyFrame('entrada', true);
    this.opts.log('viewer-mse');
  }

  private onUpstreamRtp(rtp: { header: { sequenceNumber: number; timestamp: number; marker: boolean }; payload: Buffer }) {
    const sinks: MseSink[] = [];
    for (const v of this.viewers.values()) if (v.mse && v.mse.dc.readyState === 'open') sinks.push(v.mse);
    if (!sinks.length) {
      this.depack.reset();
      return;
    }
    const r = this.depack.push({ sequenceNumber: rtp.header.sequenceNumber, timestamp: rtp.header.timestamp, marker: rtp.header.marker, payload: rtp.payload });
    if (!r) return;
    if (r === 'lost') {
      for (const s of sinks) s.waitingKey = true;
      this.requestKeyFrame('tv');
      return;
    }
    let chunks: Buffer[] | null = null;
    for (const s of sinks) {
      if (s.dc.bufferedAmount > s.maxBuf) s.maxBuf = s.dc.bufferedAmount;
      if (s.waitingKey && !r.key) {
        s.skips++;
        this.requestKeyFrame('tv');
        continue;
      }
      if (s.dc.bufferedAmount > MSE_MAX_BUFFERED) {
        // rede não está dando conta: pula quadros em vez de acumular atraso
        s.skips++;
        s.waitingKey = true;
        this.requestKeyFrame('tv');
        continue;
      }
      s.waitingKey = false;
      chunks ??= encodeFrameChunks(r.timestamp, r.key, toAvcc(r.nals)).map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength));
      try {
        for (const c of chunks) {
          s.dc.send(c);
          s.bytes += c.byteLength;
        }
      } catch {
        s.waitingKey = true;
      }
    }
  }

  /* ---------------- medição de desempenho ---------------- */

  /** Conta o que o codificador entrega: taxa, quadros e quadros-chave (e o tamanho deles). */
  private countUpstream(rtp: { header: { timestamp: number; marker: boolean }; payload: Buffer }) {
    const p = this.perf;
    this.linkBytes += rtp.payload.length;
    p.packets++;
    p.bytes += rtp.payload.length;
    if (rtp.header.marker) p.frames++;
    if (rtp.header.timestamp !== this.keyTs && startsKeyFrame(rtp.payload)) {
      this.keyTs = rtp.header.timestamp;
      p.keys++;
    }
    if (rtp.header.timestamp === this.keyTs) p.keyBytes += rtp.payload.length;
  }

  /**
   * Resumo desde o último relatório: o que chega do codificador, quantos quadros-chave
   * foram pedidos (e por quê) e, por espectador, taxa, perda, atraso e reenvios.
   */
  async perfReport(): Promise<Record<string, unknown>> {
    const now = Date.now();
    const dt = Math.max(0.001, (now - this.perfAt) / 1000);
    this.perfAt = now;
    const c = this.perf;
    this.perf = newPerf();
    const viewers: Array<Record<string, unknown>> = [];
    for (const v of this.viewers.values()) {
      const base = { n: Number(v.label.replace(/\D/g, '')) || v.label, state: v.state };
      if (v.mse) {
        const m = v.mse;
        viewers.push({ ...base, via: 'tv-mse', kbps: Math.round((m.bytes * 8) / dt / 1000), pulados: m.skips, filaKB: Math.round(m.maxBuf / 1024), ...(await pathOf(v)) });
        m.bytes = 0;
        m.skips = 0;
        m.maxBuf = 0;
        continue;
      }
      let out: any;
      let rem: any;
      try {
        for (const s of (await v.video.sender.getStats()).values()) {
          if (s.type === 'outbound-rtp') out = s;
          else if (s.type === 'remote-inbound-rtp') rem = s;
        }
      } catch {
        /* espectador saindo */
      }
      const cur = {
        bytes: out?.bytesSent ?? 0,
        nacks: out?.nackCount ?? 0,
        plis: out?.pliCount ?? 0,
        rtx: out?.retransmittedPacketsSent ?? 0,
        sent: out?.packetsSent ?? 0,
        lost: rem?.packetsLost ?? 0,
      };
      const prev = v.perfPrev ?? { bytes: 0, nacks: 0, plis: 0, rtx: 0, sent: 0, lost: 0 };
      const dSent = cur.sent - prev.sent;
      v.perfPrev = cur;
      const tela = v.playback && v.playbackPrev ? playbackDelta(v.playbackPrev, v.playback) : null;
      if (v.playback) v.playbackPrev = v.playback;
      viewers.push({
        ...base,
        via: 'rtp',
        kbps: Math.round(((cur.bytes - prev.bytes) * 8) / dt / 1000),
        // perda nos 10 s (perdidos ÷ enviados), não a do último relatório (oscila à toa)
        perdaPct: typeof rem?.packetsLost === 'number' && dSent > 0 ? round1(Math.min(100, Math.max(0, ((cur.lost - prev.lost) / dSent) * 100))) : null,
        rttMs: typeof rem?.roundTripTime === 'number' ? Math.round(rem.roundTripTime * 1000) : null,
        nacks: cur.nacks - prev.nacks,
        reenvios: cur.rtx - prev.rtx,
        plis: cur.plis - prev.plis,
        ...(await pathOf(v)),
        ...(tela ? { tela } : {}),
      });
    }
    return {
      s: Math.round(dt),
      codificador: {
        kbps: Math.round((c.bytes * 8) / dt / 1000),
        fps: round1(c.frames / dt),
        chaves: c.keys,
        chaveKB: c.keys ? Math.round(c.keyBytes / c.keys / 1024) : 0,
        ...(await this.upstreamLoss()),
      },
      pedidosChave: { ...c.asked, enviados: c.sent },
      espectadores: viewers,
    };
  }

  /** Contadores do vídeo que chega do codificador no relatório anterior. */
  private upPrev: { recv: number; lost: number; nacks: number } | null = null;

  /**
   * Pacotes de vídeo que o codificador mandou e NÃO chegaram ao repetidor (dentro do PC).
   * Perdido aqui = perdido para TODOS os espectadores. `subidaPerdidos` conta os que faltaram
   * (já descontando os que chegaram depois por reenvio); `subidaNacks`, quantas vezes o
   * repetidor pediu reenvio ao codificador.
   */
  private async upstreamLoss(): Promise<Record<string, number>> {
    const tr = this.upVideo?.transceiver;
    if (!tr) return {};
    try {
      let s: any;
      for (const x of (await tr.receiver.getStats()).values() as Iterable<any>) {
        if (x.type === 'inbound-rtp') s = x;
      }
      if (!s) return {};
      const cur = { recv: s.packetsReceived ?? 0, lost: s.packetsLost ?? 0, nacks: s.nackCount ?? 0 };
      const prev = this.upPrev;
      this.upPrev = cur;
      if (!prev || cur.recv < prev.recv) return {};
      return { subidaPerdidos: Math.max(0, cur.lost - prev.lost), subidaNacks: Math.max(0, cur.nacks - prev.nacks) };
    } catch {
      return {};
    }
  }

  /* ---------------- rede dos espectadores (para o controle de taxa) ---------------- */

  private linkBytes = 0;
  private linkAt = Date.now();

  /**
   * Chamado ~1×/s; o app decide a taxa (BitrateGovernor). Por espectador ligado: perda e
   * reenvios desde a leitura anterior, RTT e o contador de relatórios RTCP (TV Box: só se a
   * fila do DataChannel está enchendo). E quanto o codificador mandou nesse intervalo.
   */
  async linkStats(): Promise<RelayLinks> {
    const now = Date.now();
    const dt = Math.max(0.001, (now - this.linkAt) / 1000);
    const sentKbps = Math.round((this.linkBytes * 8) / dt / 1000);
    this.linkBytes = 0;
    this.linkAt = now;
    const links: RelayLinks['links'] = [];
    for (const v of this.viewers.values()) {
      if (v.state !== 'live' && v.state !== 'unstable') continue;
      if (v.mse) {
        links.push({ id: v.id, lossPct: null, rttMs: null, backlog: v.mse.dc.bufferedAmount > MSE_BACKLOG });
        continue;
      }
      try {
        let rem: any;
        let out: any;
        for (const s of (await v.video.sender.getStats()).values()) {
          if (s.type === 'remote-inbound-rtp') rem = s;
          else if (s.type === 'outbound-rtp') out = s;
        }
        // Perda no intervalo inteiro desde a última leitura, e não a "fractionLost" do último
        // relatório: o navegador manda vários relatórios por segundo, cada um sobre poucos
        // pacotes, e o último sozinho oscila entre 0% e 80% à toa. Dois sinais, separados
        // (o controle de taxa trata cada um de um jeito):
        //  - perdidos de vez ÷ enviados: o que nem o reenvio salvou (vira travada na tela);
        //  - reenviados ÷ enviados: quanto se perdeu no caminho (cada perda pedida é reenviada).
        let lossPct: number | null = null;
        let retxPct: number | null = null;
        if (typeof out?.packetsSent === 'number') {
          const cur = { sent: out.packetsSent, lost: typeof rem?.packetsLost === 'number' ? rem.packetsLost : 0, rtx: out.retransmittedPacketsSent ?? 0 };
          const prev = v.linkPrev;
          v.linkPrev = cur;
          const dSent = prev ? cur.sent - prev.sent : 0;
          if (prev && dSent > 0) {
            const share = (d: number) => Math.min(100, Math.max(0, (d / dSent) * 100));
            lossPct = share(cur.lost - prev.lost);
            retxPct = share(cur.rtx - prev.rtx);
          }
        }
        links.push({
          id: v.id,
          lossPct,
          retxPct,
          rttMs: typeof rem?.roundTripTime === 'number' ? rem.roundTripTime * 1000 : null,
          // contador de relatórios: igual ao da leitura anterior = nada novo chegou (LinkSample.reports)
          reports: typeof rem?.roundTripTimeMeasurements === 'number' ? rem.roundTripTimeMeasurements : 0,
        });
      } catch {
        /* espectador saindo */
      }
    }
    return { sentKbps, links };
  }

  /* ---------------- controle (DataChannel) ---------------- */

  control(msg: ControlMessage) {
    if (msg.type === 'paused' || msg.type === 'away') this.status = msg.type;
    else if (msg.type === 'resumed' || msg.type === 'back') this.status = null;
    for (const v of this.viewers.values()) this.sendTo(v, msg);
  }

  setTracks(tracks: Array<{ index: number; name: string; active: boolean }>) {
    this.tracks = tracks.filter((t) => t.index >= 0 && t.index < MAX_AUDIO_TRACKS).slice(0, MAX_AUDIO_TRACKS);
    for (const v of this.viewers.values()) this.sendTracks(v);
  }

  private sendTracks(v: Viewer) {
    const tracks: AudioTrackInfo[] = this.tracks.flatMap((t) => {
      const mid = v.audio[t.index]?.mid;
      return mid ? [{ mid, name: t.name.slice(0, 80), active: t.active }] : [];
    });
    this.sendTo(v, { type: 'tracks', tracks });
  }

  private sendTo(v: Viewer, msg: ControlMessage) {
    if (v.dc.readyState === 'open') v.dc.send(JSON.stringify(msg));
  }

  get viewerCount() {
    return this.viewers.size;
  }

  async close() {
    this.closed = true;
    for (const v of this.viewers.values()) {
      this.sendTo(v, { type: 'ending' });
      void v.pc.close().catch(() => {});
    }
    this.viewers.clear();
    this.status = null;
    this.tracks = [];
    await this.up?.close().catch(() => {});
    this.up = null;
    this.upVideo = null;
    this.publish();
  }
}

/** Endereço da rede da casa (ou nome mDNS ".local", que só resolve na mesma rede). */
function isLanAddress(addr: string): boolean {
  if (/\.local$/i.test(addr)) return true;
  const m = /^(\d+)\.(\d+)\./.exec(addr);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * Por onde o espectador está ligado: `via_rede` = tipo do candidato deste lado (host, srflx ou
 * relay) e `rede` = "local" (mesma casa), "internet" ou "turn". Não grava o IP, só a classificação.
 */
async function pathOf(v: Viewer): Promise<{ via_rede?: string; rede?: string }> {
  try {
    const rep = await v.pc.getStats();
    let pair: any;
    for (const s of rep.values() as Iterable<any>) {
      if (s.type === 'candidate-pair' && (s.nominated || s.selected) && s.state === 'succeeded') pair = s;
    }
    const local: any = pair && rep.get(pair.localCandidateId);
    const remote: any = pair && rep.get(pair.remoteCandidateId);
    const out: { via_rede?: string; rede?: string } = {};
    if (local?.candidateType) out.via_rede = local.candidateType;
    if (remote) {
      out.rede =
        remote.candidateType === 'relay' || local?.candidateType === 'relay'
          ? 'turn'
          : typeof remote.address === 'string' && isLanAddress(remote.address)
            ? 'local'
            : 'internet';
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Buffer de recepção do vídeo que chega do codificador por UDP no próprio PC (loopback).
 * O Windows dá a cada socket UDP um buffer pequeno (~64 KB ≈ 20 ms de vídeo numa rajada de
 * quadro-chave): se o processo principal se ocupa um pouco mais que isso (o log mostra pausas
 * de 100–160 ms), os pacotes que chegam nesse meio-tempo transbordam e somem para TODOS os
 * espectadores. Em 2026-12-03 02:43, ~4% dos pacotes sumiram assim e a imagem congelou 7 s nos
 * dois espectadores (o de casa e o do 4G) ao mesmo tempo. Com alguns MB, aguenta pausas de >1 s.
 */
const UPSTREAM_RECV_BUFFER = 8 * 1024 * 1024;
/** Fila de envio para cada espectador: aguenta a rajada de um quadro-chave sem descartar. */
const VIEWER_SEND_BUFFER = 4 * 1024 * 1024;

/**
 * Aumenta o buffer de recepção (`recv`) ou de envio (`send`) dos sockets UDP da conexão.
 * Retorna o tamanho que o Windows aceitou (KB), ou 0 se não achou o socket.
 */
function enlargeUdpBuffers(pc: RTCPeerConnection, bytes: number, kind: 'recv' | 'send' = 'recv'): number {
  let kb = 0;
  for (const t of ((pc as any).iceTransports ?? []) as any[]) {
    for (const p of (t?.connection?.protocols ?? []) as any[]) {
      const s = p?.transport?.socket;
      if (!s || typeof s.setRecvBufferSize !== 'function') continue;
      try {
        if (kind === 'recv') {
          s.setRecvBufferSize(bytes);
          kb = Math.max(kb, Math.round(s.getRecvBufferSize() / 1024));
        } else {
          s.setSendBufferSize(bytes);
          kb = Math.max(kb, Math.round(s.getSendBufferSize() / 1024));
        }
      } catch {
        /* socket ainda não ligado / fechado */
      }
    }
  }
  return kb;
}

function waitGathering(pc: RTCPeerConnection, timeoutMs = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    pc.iceGatheringStateChange.subscribe((s) => {
      if (s === 'complete') {
        clearTimeout(t);
        resolve();
      }
    });
  });
}
