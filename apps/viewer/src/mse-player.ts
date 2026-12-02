import {
  FrameReassembler,
  MP4_TIMESCALE,
  NAL_PPS,
  NAL_SPS,
  fromAvcc,
  isParamSet,
  mp4Fragment,
  mp4Init,
  nalType,
  parseSps,
  toAvcc,
} from '@cs/webrtc-core';

/**
 * Toca o vídeo que chega pelo DataChannel "video" num <video> comum (Media Source Extensions).
 * Usado quando o navegador não decodifica H.264 no WebRTC (TV Box com WebView antiga),
 * mas decodifica H.264 em vídeo normal (pelo decodificador de hardware do aparelho).
 *
 * Linha do tempo própria e contínua (sem buracos quando a transmissão pausa) e atraso
 * controlado: acelera um pouco se ficar para trás e pula para um quadro-chave novo se
 * ficar muito para trás.
 */

/** Atraso (s) a partir do qual acelera um pouco e até onde volta ao normal. */
const LAG_FAST = 0.35;
const LAG_OK = 0.15;
/** Atraso (s) a partir do qual pula para o próximo quadro-chave. */
const LAG_JUMP = 1.5;
/** Segundos de vídeo guardados antes de pedir um quadro-chave para poder limpar o buffer. */
const KEEP_S = 20;

export function mseSupported(): boolean {
  const MS = (window as any).MediaSource as typeof MediaSource | undefined;
  return !!MS && typeof MS.isTypeSupported === 'function' && MS.isTypeSupported('video/mp4; codecs="avc1.42e01f"');
}

export class MsePlayer {
  private re = new FrameReassembler();
  private ms: MediaSource | null = null;
  private sb: SourceBuffer | null = null;
  private url = '';
  private queue: Uint8Array[] = [];
  private removeTo = 0;
  private sps: Uint8Array | null = null;
  private codec = '';
  private seq = 0;
  /** Próximo dts (90 kHz) da nossa linha do tempo e a duração estimada de um quadro. */
  private dts = 0;
  private frameDur = 3000;
  private lastRtp = -1;
  private waitingKey = true;
  /** Tempos (s) dos quadros-chave no buffer: dá para limpar o que vem antes deles. */
  private keyTimes: number[] = [];
  private jumpPending = false;
  private lastKeyAsk = 0;
  private timer: number;
  private dead = false;

  constructor(
    private video: HTMLVideoElement,
    private askKeyFrame: () => void,
  ) {
    this.timer = window.setInterval(() => this.tick(), 250);
    video.addEventListener('error', this.onVideoError);
  }

  push(data: ArrayBuffer) {
    if (this.dead) return;
    const f = this.re.push(new Uint8Array(data));
    if (f) this.onFrame(f.timestamp, f.key, f.avcc);
  }

  destroy() {
    this.dead = true;
    clearInterval(this.timer);
    this.video.removeEventListener('error', this.onVideoError);
    this.teardown();
  }

  private onVideoError = () => {
    if (this.dead) return;
    // decodificador reclamou: recomeça do próximo quadro-chave
    this.teardown();
    this.needKey(true);
  };

  private teardown() {
    this.sb = null;
    this.ms = null;
    this.queue = [];
    this.keyTimes = [];
    this.removeTo = 0;
    this.sps = null;
    this.codec = '';
    this.jumpPending = false;
    if (this.url) {
      this.video.removeAttribute('src');
      try {
        this.video.load();
      } catch {
        /* nada */
      }
      URL.revokeObjectURL(this.url);
      this.url = '';
    }
  }

  private needKey(force = false) {
    this.waitingKey = true;
    const now = Date.now();
    if (force || now - this.lastKeyAsk > 1000) {
      this.lastKeyAsk = now;
      this.askKeyFrame();
    }
  }

  private onFrame(rtpTs: number, key: boolean, avcc: Uint8Array) {
    if (this.waitingKey && !key) {
      this.needKey();
      return;
    }
    const nals = fromAvcc(avcc);
    if (key) {
      const sps = nals.filter((n) => nalType(n) === NAL_SPS)[0];
      const pps = nals.filter((n) => nalType(n) === NAL_PPS)[0];
      if (!sps || !pps) return;
      if (!this.sps || !sameBytes(sps, this.sps)) {
        let info;
        try {
          info = parseSps(sps);
        } catch {
          return;
        }
        if (info.codec !== this.codec && this.ms) this.teardown(); // outro perfil: recomeça o player
        this.sps = sps.slice();
        this.codec = info.codec;
        this.queue.push(mp4Init(sps, pps));
      }
      this.waitingKey = false;
    }
    if (!this.ms) this.open();

    // linha do tempo contínua: o intervalo real entre quadros vira a duração estimada
    if (this.lastRtp >= 0) {
      const delta = (rtpTs - this.lastRtp) >>> 0;
      if (delta > 0 && delta < MP4_TIMESCALE / 5) this.frameDur = Math.round(this.frameDur * 0.8 + delta * 0.2);
    }
    this.lastRtp = rtpTs;
    const dts = this.dts;
    this.dts += this.frameDur;
    if (key) this.keyTimes.push(dts / MP4_TIMESCALE);

    const sample = toAvcc(nals.filter((n) => !isParamSet(n)));
    this.queue.push(mp4Fragment(++this.seq, dts, this.frameDur, key, sample));
    this.flush();
    if (key && this.jumpPending) {
      this.jumpPending = false;
      this.jumpTo = dts / MP4_TIMESCALE;
    }
  }

  /** Para onde pular quando o quadro-chave pedido já estiver no buffer. */
  private jumpTo = -1;

  private open() {
    const ms = new MediaSource();
    this.ms = ms;
    this.url = URL.createObjectURL(ms);
    ms.addEventListener('sourceopen', () => {
      if (this.ms !== ms || this.sb) return;
      try {
        const sb = ms.addSourceBuffer(`video/mp4; codecs="${this.codec}"`);
        sb.addEventListener('updateend', () => this.flush());
        this.sb = sb;
        this.flush();
      } catch {
        this.teardown();
        this.needKey(true);
      }
    });
    this.video.srcObject = null;
    this.video.src = this.url;
  }

  private flush() {
    const sb = this.sb;
    if (!sb || sb.updating) return;
    try {
      if (this.removeTo > 0) {
        const end = this.removeTo;
        this.removeTo = 0;
        sb.remove(0, end);
        return;
      }
      if (!this.queue.length) return;
      const data = this.queue.length === 1 ? this.queue[0]! : concatAll(this.queue);
      this.queue = [];
      sb.appendBuffer(data as Uint8Array<ArrayBuffer>);
    } catch (e) {
      // QuotaExceededError ou buffer em estado ruim: recomeça do próximo quadro-chave
      this.teardown();
      this.needKey(true);
    }
  }

  private tick() {
    const v = this.video;
    const sb = this.sb;
    if (!sb || !v.buffered.length) return;
    const end = v.buffered.end(v.buffered.length - 1);
    const start = v.buffered.start(0);

    if (this.jumpTo >= 0 && end >= this.jumpTo) {
      v.currentTime = this.jumpTo + 0.01;
      this.jumpTo = -1;
    } else if (v.currentTime < start) {
      v.currentTime = start + 0.01;
    }
    if (v.paused) void v.play().catch(() => {});

    const lag = end - v.currentTime;
    if (lag > LAG_JUMP && !this.jumpPending && this.jumpTo < 0) {
      // muito atrás (rede engasgou): pula para um quadro-chave novo em vez de correr atrás
      this.jumpPending = true;
      this.askKeyFrame();
    }
    const rate = lag > LAG_FAST ? 1.15 : lag < LAG_OK ? 1 : v.playbackRate;
    if (v.playbackRate !== rate) v.playbackRate = rate;

    // limpa o que já passou (só dá para cortar antes de um quadro-chave)
    if (v.currentTime - start > KEEP_S) {
      const cut = this.keyTimes.filter((t) => t > start + 0.5 && t < v.currentTime - 1).pop();
      if (cut !== undefined) {
        this.keyTimes = this.keyTimes.filter((t) => t >= cut);
        this.removeTo = cut;
        this.flush();
      } else if (Date.now() - this.lastKeyAsk > 10_000) {
        this.lastKeyAsk = Date.now();
        this.askKeyFrame();
      }
    }
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concatAll(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
