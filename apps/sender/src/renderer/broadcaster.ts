import {
  DEFAULT_PRESET,
  MAX_AUDIO_TRACKS,
  MAX_BITRATE_KBPS,
  MIN_BITRATE_KBPS,
  VIDEO_PRESETS,
  type ControlMessage,
  type PresetId,
  type ServerToHost,
} from '@cs/protocol';
import {
  applyEncodingTarget,
  BitrateGovernor,
  captureFps,
  DEGRADATION_FALLBACKS,
  isHardwareEncoder,
  sampleVideoStats,
  WIN_TIMER_TICK_MS,
  type Degradation,
  type StatsSample,
} from '@cs/webrtc-core';
import type { EncoderCounters, RelayLinks, RelayViewer } from '../shared/api';
import { AudioHub } from './game-audio';

export type Phase = 'idle' | 'starting' | 'waiting' | 'live' | 'error';

export interface Notice {
  id: string;
  kind: 'warn' | 'danger' | 'info';
  text: string;
}

export interface AudioSlotInfo {
  slot: string;
  hwnd: string;
  name: string;
  state: 'starting' | 'on';
}

export interface Snapshot {
  phase: Phase;
  paused: boolean;
  /** Modo só o jogo: CS2 fora de foco, vídeo retirado. */
  away: boolean;
  viewerUrl: string | null;
  linkChanged: boolean;
  maxViewers: number;
  viewers: RelayViewer[];
  /** Estatísticas do envio (uma codificação só, para todos). */
  stats: StatsSample | null;
  hardwareEncoder: boolean | null;
  audio: AudioSlotInfo[];
  error: string | null;
  notices: Notice[];
}

export interface AudioChoice {
  hwnd: string;
  name: string;
}

/** Conexão única do navegador do app até o repetidor local. */
interface Upstream {
  pc: RTCPeerConnection;
  video: RTCRtpSender;
  audio: RTCRtpTransceiver[];
  ready: boolean;
  lastSample: StatsSample | null;
}

/** Títulos de janela do jogo (modo só o jogo e nomes curtos na tela). */
export const GAME_TITLE_RE = /counter-strike|cs2/i;
const SLOTS = Array.from({ length: MAX_AUDIO_TRACKS }, (_, i) => `s${i}`);
/** Escolha especial de áudio: o microfone (sua voz). */
export const MIC = 'mic';
/** Janela de medição do FPS da captura (ver Broadcaster.checkCaptureRate). */
const CAPTURE_CHECK_MS = 5000;

/**
 * Coordena captura, sessão e as faixas de áudio. O vídeo é codificado UMA vez e enviado
 * ao repetidor local (processo principal), que copia os pacotes para cada espectador.
 */
export class Broadcaster {
  private snap: Snapshot = {
    phase: 'idle',
    paused: false,
    away: false,
    viewerUrl: null,
    linkChanged: false,
    maxViewers: 5,
    viewers: [],
    stats: null,
    hardwareEncoder: null,
    audio: [],
    error: null,
    notices: [],
  };
  private listeners = new Set<(s: Snapshot) => void>();

  private preset: PresetId = DEFAULT_PRESET;
  private stream: MediaStream | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private up: Upstream | null = null;
  private gameOnly = true;
  private awayTimer: number | undefined;
  /** Título da última janela em primeiro plano (para aplicar "Só o jogo" na hora em que é ligado). */
  private focusTitle: string | null = null;
  /** Muda a cada início/encerramento: o que estava no meio do caminho vê que ficou velho e para. */
  private startToken = 0;
  private resuming = false;
  private statsTimer: number | undefined;
  /** Codificador em uso (só para registrar no log quando muda). */
  private encoderName: string | null = null;
  /**
   * Ritmo da captura. 'exato': pede o FPS do preset (com o relógio fino do Windows funcionando,
   * sai cravado e uniforme). 'folga': pede um pouco acima (`captureFps`) e codifica TODOS os
   * quadros — com o relógio grosso a captura sai uniforme em 32 FPS (preset 30) ou 64 (preset 50),
   * e cortar para 30/50 no codificador descartava quadros (no 30, 1 a cada ~16: um "pulinho" de
   * 62 ms duas vezes por segundo). Troca sozinho conforme o FPS medido (ver checkCaptureRate).
   */
  private capMode: 'exato' | 'folga' = 'exato';
  private capProbe: { t: number; total: number; low: number; high: number } | null = null;
  private unsubs: Array<() => void> = [];
  private hub = new AudioHub();
  /** Faixas de microfone (por faixa). */
  private mics = new Map<string, MediaStreamTrack>();
  private slots = new Map<string, AudioSlotInfo>();
  private wantedAudio: AudioChoice[] = [];
  private wantedKey = '';
  /**
   * Programas que falharam ou fecharam nesta sessão: não são tentados de novo sozinhos
   * (antes, cada redesenho da tela tentava outra vez — centenas de vezes por segundo).
   * Saem daqui quando deixam de ser escolhidos (desligar e religar a chave tenta de novo);
   * o jogo/Discord reaberto tem outro processo, então entra normalmente.
   */
  private deadAudio = new Set<string>();
  /** O repetidor já existe: antes disso o áudio não tem para onde ir. */
  private audioReady = false;
  private audioBusy = Promise.resolve();
  /** Preferências de degradação a tentar (a primeira que o navegador aceitar fica). */
  private degradations: Degradation[] = [...DEGRADATION_FALLBACKS];
  private degradationLogged = false;
  /** Taxa conforme a rede dos espectadores (nunca acima da do preset; resolução e FPS não mudam). */
  private gov = new BitrateGovernor(VIDEO_PRESETS[DEFAULT_PRESET].bitrateKbps, MIN_BITRATE_KBPS);

  /** O link já abre de fora (o túnel avisou depois do início). */
  private tunnelOk = false;

  constructor() {
    document.addEventListener('visibilitychange', this.flush);
    this.unsubs.push(() => document.removeEventListener('visibilitychange', this.flush));
    this.unsubs.push(window.api.onSignal((m) => this.onSignal(m)));
    this.unsubs.push(window.api.onFocus((f) => this.onFocus(f.title)));
    this.unsubs.push(window.api.onLinks((s) => void this.onLinks(s)));
    this.unsubs.push(
      window.api.onViewers((list) => {
        const phase: Phase = !this.active || this.snap.phase === 'starting' ? this.snap.phase : list.some((v) => v.state === 'live') ? 'live' : 'waiting';
        this.set({ viewers: list, phase });
      }),
    );
    this.unsubs.push(
      window.api.onTunnel((ev) => {
        if (ev.type === 'changed') this.set({ viewerUrl: ev.viewerUrl, linkChanged: true });
        else if (ev.type === 'verified') {
          this.tunnelOk = true;
          this.dismiss('tunnel-verify');
        }
        else this.fail(`O túnel caiu: ${ev.message}`);
      }),
    );
    this.unsubs.push(
      window.api.onAudioEvent((ev) => {
        const s = this.slots.get(ev.slot);
        if (!s) return;
        if (ev.event === 'process-exited') {
          this.notice({ id: `audio-exit-${ev.slot}`, kind: 'warn', text: `“${s.name}” foi fechado; o áudio dele parou.` });
          this.deadAudio.add(s.hwnd);
          void this.dropSlot(ev.slot);
        } else if (ev.event === 'stopped' && s.state === 'on') {
          void this.dropSlot(ev.slot);
        }
      }),
    );
  }

  /* ---------- assinatura ---------- */

  get state() {
    return this.snap;
  }
  subscribe(cb: (s: Snapshot) => void): () => void {
    this.listeners.add(cb);
    cb(this.snap);
    return () => {
      this.listeners.delete(cb);
    };
  }
  private dirty = false;
  private set(p: Partial<Snapshot>) {
    this.snap = { ...this.snap, ...p };
    // App minimizado/atrás do jogo: não redesenha a tela (economiza GPU/CPU); atualiza ao voltar.
    if (document.hidden) {
      this.dirty = true;
      return;
    }
    this.listeners.forEach((cb) => cb(this.snap));
  }
  private flush = () => {
    if (!document.hidden && this.dirty) {
      this.dirty = false;
      this.listeners.forEach((cb) => cb(this.snap));
    }
  };
  notice(n: Notice) {
    // grava no log só quando o aviso aparece (não a cada repetição)
    if (!this.snap.notices.some((x) => x.id === n.id)) window.api.logEvent('aviso', { id: n.id, tipo: n.kind, texto: n.text });
    this.set({ notices: [...this.snap.notices.filter((x) => x.id !== n.id), n] });
  }
  dismiss(id: string) {
    if (this.snap.notices.some((n) => n.id === id)) this.set({ notices: this.snap.notices.filter((n) => n.id !== id) });
  }
  private get active() {
    return this.snap.phase !== 'idle' && this.snap.phase !== 'error';
  }
  /** Taxa do preset (não há controle manual de taxa: o processo principal salva sempre a do preset). */
  private get maxBitrateKbps(): number {
    return VIDEO_PRESETS[this.preset].bitrateKbps;
  }

  /* ---------- sessão ---------- */

  async start(preset: PresetId) {
    if (this.active) return;
    // pego antes da captura: "Cancelar" durante a captura também invalida este início
    const token = ++this.startToken;
    this.preset = preset;
    this.gov = new BitrateGovernor(this.maxBitrateKbps, MIN_BITRATE_KBPS);
    this.set({ phase: 'starting', error: null, notices: [], paused: false, away: false, linkChanged: false, viewers: [], stats: null, hardwareEncoder: null });
    try {
      if (!(await this.capture(token))) return; // cancelado durante a captura
    } catch (e) {
      if (token !== this.startToken) return; // cancelado: o erro não interessa mais
      this.set({ phase: 'idle' });
      this.notice({
        id: 'capture',
        kind: 'danger',
        text: `Não foi possível capturar a fonte escolhida (${(e as Error).message}). Tente outra janela ou o monitor inteiro.`,
      });
      return;
    }
    this.tunnelOk = false;
    const res = await window.api.startSession();
    if (token !== this.startToken || (this.snap.phase as Phase) !== 'starting') return; // encerrado no meio
    if (!res.ok) {
      this.stopCapture();
      this.set({ phase: 'idle' });
      this.notice({ id: 'session', kind: 'danger', text: res.error });
      return;
    }
    try {
      await this.connectUpstream();
    } catch (e) {
      if (token === this.startToken) this.fail(`Não foi possível preparar o envio: ${(e as Error).message}`);
      return;
    }
    if (token !== this.startToken) return;
    this.set({ phase: 'waiting', viewerUrl: res.value.viewerUrl, maxViewers: res.value.maxViewers });
    if (!res.value.verified && !this.tunnelOk && res.value.tunnelProvider.startsWith('cloudflare')) {
      this.notice({ id: 'tunnel-verify', kind: 'info', text: 'Link criado. Ele pode levar alguns segundos para abrir pela primeira vez (este aviso some quando estiver pronto).' });
    }
    this.startStats();
    this.audioReady = true;
    void this.syncAudio();
  }

  async stop() {
    this.teardown();
    this.set({ phase: 'idle', viewerUrl: null, paused: false, away: false, viewers: [], linkChanged: false, audio: [], stats: null });
    await window.api.endSession();
  }

  /** Desmonta tudo o que a sessão abriu (encerrar, sala fechada pelo servidor ou erro). */
  private teardown() {
    this.startToken++;
    this.audioReady = false;
    this.deadAudio.clear();
    this.focusTitle = null;
    this.closeUpstream();
    this.stopAllAudio();
    this.stopCapture();
    clearInterval(this.statsTimer);
    clearTimeout(this.awayTimer);
  }

  dispose() {
    this.unsubs.forEach((u) => u());
    void this.stop();
  }

  /* ---------- captura ---------- */

  /** FPS pedido à captura e teto do codificador (iguais: o codificador nunca descarta quadro). */
  private captureRate(): number {
    const fps = VIDEO_PRESETS[this.preset].fps;
    return this.capMode === 'exato' ? fps : captureFps(fps);
  }

  /** Restrições do vídeo: resolução máxima do preset e o FPS do ritmo de captura atual. */
  private videoConstraints(): MediaTrackConstraints {
    const p = VIDEO_PRESETS[this.preset];
    const f = this.captureRate();
    return { width: { max: p.width }, height: { max: p.height }, frameRate: { ideal: f, max: f } };
  }

  /**
   * A cada ~5 s compara o FPS que a captura entregou com o do preset:
   * - 'exato' entregando 50–93% do pedido (relógio grosso: 30 → 21, 50 → 32) duas vezes seguidas → 'folga';
   * - 'folga' entregando acima do meio do caminho entre o relógio grosso e o fino (30: 32 × 35 → 33,5;
   *   50: 64 × 77 → 70,5) duas vezes seguidas → 'exato' (o relógio fino voltou).
   * Abaixo de 50% não decide nada (tela parada também entrega pouco quadro).
   * (O limite antigo, 110% do preset, era passado pelos 64 do relógio grosso no preset 50, e o modo
   * trocava sem parar a cada ~20 s.)
   */
  private checkCaptureRate() {
    const total = (this.videoTrack as any)?.stats?.totalFrames;
    if (typeof total !== 'number' || this.snap.paused || this.snap.away) {
      this.capProbe = null;
      return;
    }
    const now = performance.now();
    const p = this.capProbe;
    if (!p || total < p.total) {
      this.capProbe = { t: now, total, low: 0, high: 0 };
      return;
    }
    if (now - p.t < CAPTURE_CHECK_MS) return;
    const fps = ((total - p.total) * 1000) / (now - p.t);
    const target = VIDEO_PRESETS[this.preset].fps;
    // 'folga' pede `pedido`: o relógio fino entrega isso; o grosso arredonda o intervalo para ticks inteiros
    const pedido = captureFps(target);
    const grossa = 1000 / (Math.ceil(1000 / pedido / WIN_TIMER_TICK_MS) * WIN_TIMER_TICK_MS);
    p.low = this.capMode === 'exato' && fps >= target * 0.5 && fps < target * 0.93 ? p.low + 1 : 0;
    p.high = this.capMode === 'folga' && fps > (grossa + pedido) / 2 ? p.high + 1 : 0;
    p.t = now;
    p.total = total;
    if (p.low < 2 && p.high < 2) return;
    p.low = 0;
    p.high = 0;
    this.capMode = this.capMode === 'exato' ? 'folga' : 'exato';
    void this.applyCaptureRate(fps);
  }

  private async applyCaptureRate(measuredFps: number) {
    await this.videoTrack?.applyConstraints(this.videoConstraints()).catch(() => {});
    await this.applyParams();
    window.api.logEvent('captura-ritmo', { modo: this.capMode, pedidoFps: this.captureRate(), medidoFps: Math.round(measuredFps * 10) / 10 });
  }

  /**
   * Abre a captura da fonte escolhida. Devolve false se a sessão foi encerrada (ou reiniciada)
   * enquanto a captura abria: nesse caso a captura nova é fechada na hora e nada muda.
   */
  private async capture(token: number): Promise<boolean> {
    this.capMode = 'exato';
    this.capProbe = null;
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: this.videoConstraints(), audio: false });
    if (token !== this.startToken) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('sem vídeo');
    track.contentHint = 'motion';
    track.onended = () => this.onTrackEnded();
    this.stream = stream;
    this.videoTrack = track;
    window.api.setCapturing(true);
    window.api.logEvent('captura-iniciada', captureInfo(track, this.preset, this.maxBitrateKbps));
    void this.checkBlackFrames(track);
    return true;
  }

  private stopCapture() {
    if (this.videoTrack) window.api.logEvent('captura-parada');
    this.videoTrack?.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.videoTrack = null;
    this.stream = null;
    window.api.setCapturing(false);
  }

  private onTrackEnded() {
    if (!this.active || this.snap.paused) return;
    void this.pause();
    this.notice({ id: 'track-ended', kind: 'warn', text: 'A fonte capturada ficou indisponível. A transmissão foi pausada.' });
  }

  /** Detecta quadros pretos nos primeiros segundos (comum em tela cheia exclusiva). */
  private async checkBlackFrames(track: MediaStreamTrack) {
    const v = document.createElement('video');
    v.muted = true;
    v.srcObject = new MediaStream([track]);
    await v.play().catch(() => {});
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 36;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    let dark = 0;
    for (let i = 0; i < 5 && ctx && track.readyState === 'live'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      ctx.drawImage(v, 0, 0, 64, 36);
      const d = ctx.getImageData(0, 0, 64, 36).data;
      let sum = 0;
      for (let j = 0; j < d.length; j += 4) sum += d[j]! + d[j + 1]! + d[j + 2]!;
      if (sum / (d.length / 4) / 3 < 4) dark++;
    }
    v.srcObject = null;
    if (dark >= 4 && track === this.videoTrack) {
      this.notice({
        id: 'black',
        kind: 'warn',
        text: 'A imagem capturada está preta. No CS2, use o modo de vídeo "Tela cheia em janela".',
      });
    }
  }

  /* ---------- envio único até o repetidor ---------- */

  private async connectUpstream() {
    this.closeUpstream();
    // loopback: não precisa de STUN/TURN
    const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
    const vt = pc.addTransceiver('video', { direction: 'sendonly' });
    const caps = RTCRtpSender.getCapabilities('video');
    if (caps) {
      // Baseline (42001f): o perfil que o codificador da placa de vídeo usa no Chromium
      const h264 = caps.codecs.filter(
        (c) => c.mimeType.toLowerCase() === 'video/h264' && /packetization-mode=1/.test(c.sdpFmtpLine ?? '') && /profile-level-id=42001f/i.test(c.sdpFmtpLine ?? ''),
      );
      const rtx = caps.codecs.filter((c) => /rtx/i.test(c.mimeType));
      if (h264.length) vt.setCodecPreferences([...h264, ...rtx]);
    }
    await vt.sender.replaceTrack(this.outgoingVideo());
    const audio = SLOTS.map(() => pc.addTransceiver('audio', { direction: 'sendonly' }));
    const up: Upstream = { pc, video: vt.sender, audio, ready: false, lastSample: null };
    this.up = up;
    await pc.setLocalDescription(await pc.createOffer());
    await waitIce(pc);
    // O teto do SDP vale para a sessão inteira: vai o maior permitido, senão trocar para um preset
    // mais alto no meio não subia a taxa. O limite de verdade é o encodings.maxBitrate (applyParams).
    const answer = await window.api.relayConnect(pc.localDescription!.sdp, this.maxBitrateKbps, MAX_BITRATE_KBPS);
    if (this.up !== up) return;
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
    up.ready = true;
    await this.applyParams();
    await this.applyAudioTracks();
  }

  private closeUpstream() {
    this.up?.pc.close();
    this.up = null;
  }

  private control(m: ControlMessage) {
    window.api.relayControl(m);
  }

  /* ---------- configuração de vídeo ---------- */

  async setPreset(preset: PresetId) {
    this.preset = preset;
    this.gov.setCeiling(this.maxBitrateKbps);
    this.dismiss('net-rate');
    this.capMode = 'exato';
    this.capProbe = null;
    const track = this.videoTrack;
    if (track) {
      await track.applyConstraints(this.videoConstraints()).catch(() => {});
      window.api.logEvent('captura-mudou', captureInfo(track, preset, this.maxBitrateKbps));
    }
    await this.applyParams();
  }

  private async applyParams() {
    const up = this.up;
    if (!up?.ready) return;
    // Qualidade fixa (sem o navegador reduzir resolução/FPS); se não aceitar, tenta a próxima.
    // A taxa é a do governador, que nunca passa da do preset (o teto dele é trocado junto com o preset).
    for (const degradation of this.degradations) {
      const params = up.video.getParameters();
      applyEncodingTarget(params as any, { maxBitrateKbps: this.gov.capKbps, maxFps: this.captureRate(), degradation });
      try {
        await up.video.setParameters(params);
        if (this.degradations[0] !== degradation || !this.degradationLogged) {
          this.degradationLogged = true;
          window.api.logEvent('codificador-adaptacao', { preferencia: degradation });
        }
        this.degradations = this.degradations.slice(this.degradations.indexOf(degradation));
        break;
      } catch (e) {
        console.warn('setParameters', degradation, e);
      }
    }
    for (const t of up.audio) {
      const ap = t.sender.getParameters();
      if (!ap.encodings.length) ap.encodings.push({});
      ap.encodings.forEach((e) => (e.maxBitrate = 128_000));
      await t.sender.setParameters(ap).catch(() => {});
    }
  }

  /* ---------- taxa conforme a rede dos espectadores ---------- */

  private async onLinks(s: RelayLinks) {
    // sem vídeo saindo (pausa / fora do jogo), perda e fila não dizem nada sobre a taxa
    if (!this.active || this.snap.paused || this.snap.away || !this.up?.ready) return;
    const d = this.gov.update(performance.now(), s.links, s.sentKbps);
    if (!d) return;
    window.api.logEvent('taxa-rede', {
      kbps: d.capKbps,
      motivo: d.reason,
      perdaPct: Math.round(d.lossPct * 10) / 10,
      reenvioPct: Math.round(d.retxPct * 10) / 10,
      filaMs: d.queueMs,
      enviandoKbps: s.sentKbps,
    });
    const mbps = (k: number) => (k / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
    if (d.capKbps < this.maxBitrateKbps * 0.95) {
      this.notice({
        id: 'net-rate',
        kind: 'info',
        text: `A internet não está dando conta de ${mbps(this.maxBitrateKbps)} Mbps agora: taxa em ${mbps(d.capKbps)} Mbps para não travar (resolução e FPS mantidos). Volta sozinha quando a rede melhorar.`,
      });
    } else this.dismiss('net-rate');
    await this.applyParams();
  }

  /* ---------- só o jogo ---------- */

  /** Vídeo que deve ir aos espectadores agora (nada se pausado ou fora do jogo). */
  private outgoingVideo(): MediaStreamTrack | null {
    return this.snap.paused || this.snap.away ? null : this.videoTrack;
  }

  setGameOnly(on: boolean) {
    this.gameOnly = on;
    if (on) {
      // ligado no meio da transmissão: já esconde a área de trabalho (sem esperar o próximo alt-tab)
      if (this.focusTitle !== null) this.onFocus(this.focusTitle);
    } else {
      clearTimeout(this.awayTimer);
      if (this.snap.away) void this.setAway(false);
    }
  }

  private onFocus(title: string) {
    this.focusTitle = title;
    if (!this.gameOnly || !this.active) return;
    clearTimeout(this.awayTimer);
    if (GAME_TITLE_RE.test(title)) void this.setAway(false);
    // pequena espera para não piscar em trocas rápidas de janela
    else if (!this.snap.away) this.awayTimer = window.setTimeout(() => void this.setAway(true), 300);
  }

  private async setAway(away: boolean) {
    if (away === this.snap.away) return;
    this.set({ away });
    // sem isto, o log mostra captura/codificador em 0 e parece defeito (foi o caso de 11/12, 18:41)
    window.api.logEvent(away ? 'fora-do-jogo' : 'no-jogo');
    if (this.snap.paused) return;
    // sem vídeo saindo, o codificador fica parado (nada é codificado fora do jogo)
    await this.up?.video.replaceTrack(this.outgoingVideo());
    this.control({ type: away ? 'away' : 'back' });
  }

  /* ---------- pausa ---------- */

  async pause() {
    if (this.snap.paused || !this.active) return;
    this.set({ paused: true });
    await this.up?.video.replaceTrack(null);
    await this.applyAudioTracks();
    this.control({ type: 'paused' });
    this.stopCapture(); // libera a GPU durante a pausa
  }

  async resume() {
    // um clique só: dois "Retomar" seguidos abriam duas capturas
    if (!this.snap.paused || this.resuming) return;
    this.resuming = true;
    const token = this.startToken;
    let ok: boolean;
    try {
      ok = await this.capture(token);
    } catch (e) {
      if (token === this.startToken) this.notice({ id: 'capture', kind: 'danger', text: `Não foi possível retomar a captura: ${(e as Error).message}` });
      return;
    } finally {
      this.resuming = false;
    }
    if (!ok) return; // encerrada enquanto a captura abria
    if (token !== this.startToken || !this.active) {
      this.stopCapture();
      return;
    }
    this.dismiss('track-ended');
    this.set({ paused: false });
    await this.up?.video.replaceTrack(this.outgoingVideo());
    await this.applyAudioTracks();
    await this.applyParams();
    this.control({ type: 'resumed' });
  }

  /* ---------- faixas de áudio ---------- */

  /** Define quais programas mandam áudio (até 4). Cada um vira uma faixa separada. */
  setAudioSelection(choices: AudioChoice[]) {
    const list = choices.slice(0, MAX_AUDIO_TRACKS);
    const key = list.map((c) => `${c.hwnd}|${c.name}`).join('\n');
    if (key === this.wantedKey) return; // mesma escolha: nada a fazer (a tela redesenha muito)
    this.wantedKey = key;
    this.wantedAudio = list;
    for (const id of [...this.deadAudio]) if (!list.some((c) => c.hwnd === id)) this.deadAudio.delete(id);
    if (this.audioReady) void this.syncAudio();
  }

  private syncAudio(): Promise<void> {
    this.audioBusy = this.audioBusy.then(async () => {
      if (!this.active || !this.audioReady) return;
      const live = this.wantedAudio.filter((w) => !this.deadAudio.has(w.hwnd));
      const wanted = new Map(live.map((w) => [w.hwnd, w]));
      for (const s of [...this.slots.values()]) if (!wanted.has(s.hwnd)) await this.dropSlot(s.slot);
      for (const w of live) {
        if ([...this.slots.values()].some((s) => s.hwnd === w.hwnd)) continue;
        const slot = SLOTS.find((k) => !this.slots.has(k));
        if (!slot) break;
        await this.addSlot(slot, w);
      }
    });
    return this.audioBusy;
  }

  private publishSlots() {
    this.set({ audio: SLOTS.map((k) => this.slots.get(k)).filter((x): x is AudioSlotInfo => !!x) });
  }

  private async addSlot(slot: string, w: AudioChoice) {
    const info: AudioSlotInfo = { slot, hwnd: w.hwnd, name: w.name, state: 'starting' };
    this.slots.set(slot, info);
    this.publishSlots();
    this.dismiss(`audio-${slot}`);
    try {
      if (w.hwnd === MIC) {
        // sua voz: microfone padrão do Windows, com redução de ruído e eco
        const stream = await navigator.mediaDevices
          .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
          .catch((err: DOMException) => {
            throw new Error(
              err?.name === 'NotFoundError'
                ? 'nenhum microfone encontrado. Conecte o fone/microfone e tente de novo.'
                : err?.name === 'NotAllowedError'
                  ? 'o Windows bloqueou o microfone. Libere em Configurações → Privacidade → Microfone.'
                  : 'não foi possível abrir o microfone.',
            );
          });
        const track = stream.getAudioTracks()[0]!;
        track.contentHint = 'speech';
        if (this.slots.get(slot) !== info) {
          track.stop();
          return;
        }
        this.mics.set(slot, track);
      } else {
        await this.hub.open(slot);
        const res = await window.api.startAudio(slot, w.hwnd);
        if (!res.ok) throw new Error(res.error);
      }
      if (this.slots.get(slot) !== info) {
        // removida no meio: fecha o que acabou de abrir (o dropSlot pode ter rodado antes disso)
        this.releaseSlot(slot);
        void window.api.stopAudio(slot);
        return;
      }
      info.state = 'on';
      this.publishSlots();
      await this.applyAudioTracks();
    } catch (e) {
      this.releaseSlot(slot);
      await window.api.stopAudio(slot);
      if (this.slots.get(slot) === info) this.slots.delete(slot);
      this.deadAudio.add(w.hwnd); // não tenta de novo sozinho (ver deadAudio)
      this.publishSlots();
      this.notice({ id: `audio-${slot}`, kind: 'danger', text: `Áudio de “${w.name}”: ${(e as Error).message}` });
    }
  }

  private async dropSlot(slot: string) {
    if (!this.slots.has(slot)) return;
    this.slots.delete(slot);
    await window.api.stopAudio(slot);
    this.releaseSlot(slot);
    await this.applyAudioTracks();
    this.publishSlots();
  }

  private releaseSlot(slot: string) {
    this.hub.close(slot);
    this.mics.get(slot)?.stop();
    this.mics.delete(slot);
  }

  private stopAllAudio() {
    for (const s of this.slots.values()) void window.api.stopAudio(s.slot);
    this.slots.clear();
    this.hub.closeAll();
    for (const t of this.mics.values()) t.stop();
    this.mics.clear();
    void window.api.stopAudio();
    this.publishSlots();
  }

  /** Coloca cada faixa no transceiver correspondente e informa os nomes ao repetidor. */
  private async applyAudioTracks() {
    const up = this.up;
    if (up) {
      for (let i = 0; i < SLOTS.length; i++) {
        const s = this.slots.get(SLOTS[i]!);
        const track = !this.snap.paused && s?.state === 'on' ? (this.mics.get(s.slot) ?? this.hub.track(s.slot)) : null;
        const t = up.audio[i];
        if (t && t.sender.track !== track) await t.sender.replaceTrack(track);
      }
    }
    window.api.relayTracks(
      SLOTS.flatMap((k, index) => {
        const s = this.slots.get(k);
        return s ? [{ index, name: s.name, active: s.state === 'on' && !this.snap.paused }] : [];
      }),
    );
  }

  /* ---------- sessão encerrada pelo servidor ---------- */

  private onSignal(m: ServerToHost) {
    if (m.type !== 'room-closed') return;
    this.teardown();
    this.set({ phase: 'idle', viewerUrl: null, paused: false, away: false, viewers: [], stats: null });
    if (m.reason === 'expired') this.notice({ id: 'expired', kind: 'info', text: 'A sessão expirou (limite de 6 horas).' });
  }

  private fail(message: string) {
    this.teardown();
    void window.api.endSession();
    this.set({ phase: 'error', error: message, viewerUrl: null });
  }

  /* ---------- estatísticas ---------- */

  private reportEncoder(report: RTCStatsReport) {
    try {
      const c = encoderCounters(report, this.videoTrack);
      if (c) window.api.reportEncoder(c);
    } catch {
      /* medição nunca derruba a transmissão */
    }
  }

  private startStats() {
    clearInterval(this.statsTimer);
    this.statsTimer = window.setInterval(async () => {
      const up = this.up;
      if (!up?.ready) return;
      this.checkCaptureRate();
      const report = await up.pc.getStats();
      this.reportEncoder(report);
      const s = sampleVideoStats(report, 'out', up.lastSample);
      if (!s) return;
      up.lastSample = s;
      const hw = s.encoderImplementation ? isHardwareEncoder(s) : this.snap.hardwareEncoder;
      if (s.encoderImplementation && s.encoderImplementation !== this.encoderName) {
        this.encoderName = s.encoderImplementation;
        window.api.logEvent('codificador', { nome: s.encoderImplementation, hardware: hw });
      }
      this.set({ stats: s, hardwareEncoder: hw });
      if (hw === false && !this.snap.paused && !this.snap.away) {
        this.notice({
          id: 'cpu-encoder',
          kind: 'warn',
          text: `Codificação por CPU detectada (${s.encoderImplementation ?? 'software'}) — pode reduzir o FPS do jogo. Experimente 720p · 30 FPS.`,
        });
      } else if (hw) this.dismiss('cpu-encoder');
    }, 2000);
  }
}

/** O que a captura realmente entregou (pode diferir do preset: janela menor, monitor 16:10…). */
function captureInfo(track: MediaStreamTrack, preset: PresetId, kbps: number) {
  const s = track.getSettings() as MediaTrackSettings & { displaySurface?: string };
  return {
    preset,
    kbps,
    tipo: s.displaySurface ?? '',
    largura: s.width ?? 0,
    altura: s.height ?? 0,
    fps: s.frameRate ?? 0,
  };
}

/**
 * Contadores acumulados de captura e codificação (para a linha "perf" do log no processo principal).
 * Comparando quadros da captura × codificados × enviados dá para saber onde o FPS se perde.
 */
function encoderCounters(report: RTCStatsReport, track: MediaStreamTrack | null): EncoderCounters | null {
  let out: any;
  let src: any;
  report.forEach((s: any) => {
    if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
    else if (s.type === 'media-source' && s.kind === 'video') src = s;
  });
  if (!out) return null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const lim = out.qualityLimitationDurations ?? {};
  // MediaStreamTrack.stats (Chromium 121+): quadros gerados e descartados pela própria captura
  const ts = (track as any)?.stats;
  return {
    sourceFrames: num(src?.frames),
    trackTotal: typeof ts?.totalFrames === 'number' ? ts.totalFrames : null,
    trackDiscarded: typeof ts?.discardedFrames === 'number' ? ts.discardedFrames : null,
    framesEncoded: num(out.framesEncoded),
    framesSent: num(out.framesSent),
    keyFramesEncoded: num(out.keyFramesEncoded),
    hugeFramesSent: num(out.hugeFramesSent),
    totalEncodeTime: num(out.totalEncodeTime),
    bytesSent: num(out.bytesSent),
    limitCpu: num(lim.cpu),
    limitBandwidth: num(lim.bandwidth),
    limitOther: num(lim.other),
    limitReason: String(out.qualityLimitationReason ?? ''),
    resolutionChanges: num(out.qualityLimitationResolutionChanges),
    width: num(out.frameWidth),
    height: num(out.frameHeight),
    targetKbps: Math.round(num(out.targetBitrate) / 1000),
    encoder: String(out.encoderImplementation ?? ''),
  };
}

/** Espera os candidatos ICE locais (loopback é instantâneo; teto de 2 s). */
function waitIce(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, 2000);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(t);
        resolve();
      }
    });
  });
}
