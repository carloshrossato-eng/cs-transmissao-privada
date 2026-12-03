/** Helpers WebRTC puros (testáveis sem navegador). */

export interface CodecLike {
  mimeType: string;
  sdpFmtpLine?: string;
  clockRate?: number;
}

/** Ordena codecs com H.264 primeiro (High/Main antes de Baseline), mantendo os demais como fallback. */
export function sortCodecsH264First<T extends CodecLike>(codecs: T[]): T[] {
  const rank = (c: T) => {
    const mime = c.mimeType.toLowerCase();
    if (mime === 'video/h264') {
      const fmtp = c.sdpFmtpLine ?? '';
      const packetization = /packetization-mode=1/.test(fmtp) ? 0 : 1;
      return 0 + packetization;
    }
    if (mime === 'video/vp8') return 10;
    if (mime === 'video/vp9') return 11;
    if (mime === 'video/av1') return 12;
    if (/rtx|red|ulpfec|flexfec/.test(mime)) return 50;
    return 20;
  };
  return codecs
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map((x) => x.c);
}

/** Relógio padrão do Windows: esperas curtas só acordam em múltiplos de 15,625 ms. */
export const WIN_TIMER_TICK_MS = 1000 / 64;
const TIMER_MARGIN_MS = 2.5;

/**
 * FPS a pedir para a captura de tela quando o relógio do Windows está grosso: um pouco acima do
 * preset, e o codificador aceita esse mesmo teto (não descarta quadro; ver capMode 'folga' no
 * broadcaster do app).
 *
 * Motivo (medido nos logs com o jogo aberto): com a janela do app coberta pelo jogo, o Windows
 * ignora o pedido de relógio fino e o intervalo de captura do Chromium é arredondado para cima
 * em múltiplos de 15,625 ms — 33,3 ms (30 FPS) vira 46,9 ms = 21,3 FPS, e 16,7 ms (60 FPS) vira
 * 31,25 ms = 32 FPS. Pedindo um intervalo que cabe com folga em N ticks, o pior caso fica em
 * 32 FPS (preset 30) e 64 FPS (preset 60); com relógio fino a captura sai no valor pedido e o
 * codificador descarta o excedente de forma espaçada.
 */
export function captureFps(fps: number): number {
  const ticks = Math.max(1, Math.floor(1000 / fps / WIN_TIMER_TICK_MS));
  return Math.ceil(1000 / (ticks * WIN_TIMER_TICK_MS - TIMER_MARGIN_MS));
}

export interface EncodingTarget {
  maxBitrateKbps: number;
  maxFps: number;
  degradation?: Degradation;
}

/**
 * 'maintain-framerate-and-resolution': o navegador NÃO reduz resolução nem FPS por conta própria
 * (Chromium 127+). As outras ficam como alternativa para navegadores que não aceitam essa.
 */
export type Degradation = 'maintain-framerate-and-resolution' | 'balanced' | 'maintain-framerate' | 'maintain-resolution';
export const DEGRADATION_FALLBACKS: Degradation[] = ['maintain-framerate-and-resolution', 'maintain-framerate', 'balanced'];

/** Aplica limites de bitrate/FPS em RTCRtpSendParameters (objeto mutável). */
export function applyEncodingTarget<P extends { encodings: Array<Record<string, unknown>>; degradationPreference?: string }>(
  params: P,
  target: EncodingTarget,
): P {
  if (!params.encodings.length) params.encodings.push({});
  for (const enc of params.encodings) {
    enc.maxBitrate = Math.round(target.maxBitrateKbps * 1000);
    enc.maxFramerate = target.maxFps;
    enc.scaleResolutionDownBy = 1;
    enc.priority = 'high';
    enc.networkPriority = 'high';
  }
  // Qualidade fixa: o envio vai por loopback até o repetidor, então a "rede" que o navegador vê
  // não é a do espectador; deixar ele adaptar só fazia a resolução/FPS oscilarem à toa
  // (o quality scaler do H.264 derrubava a resolução em cena rápida e forçava quadro-chave).
  params.degradationPreference = target.degradation ?? DEGRADATION_FALLBACKS[0];
  return params;
}

export type ConnectionKind = 'direct' | 'relay' | 'unknown';

export interface StatsSample {
  timestamp: number;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  packetsLost: number;
  lossPercent: number;
  rttMs: number | null;
  connection: ConnectionKind;
  /** Só no envio. */
  encoderImplementation?: string;
  powerEfficientEncoder?: boolean;
  qualityLimitationReason?: string;
  /** Só no envio de áudio/recebimento. */
  bytes: number;
  packets: number;
}

type AnyStats = Record<string, any>;

function toArray(report: Iterable<AnyStats> | Map<string, AnyStats> | { forEach: Function }): AnyStats[] {
  const out: AnyStats[] = [];
  (report as any).forEach((s: AnyStats) => out.push(s));
  return out;
}

export function connectionKind(stats: AnyStats[]): ConnectionKind {
  const byId = new Map(stats.map((s) => [s.id, s]));
  const transport = stats.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
  const pair =
    (transport && byId.get(transport.selectedCandidatePairId)) ??
    stats.find((s) => s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected));
  if (!pair) return 'unknown';
  const local = byId.get(pair.localCandidateId);
  const remote = byId.get(pair.remoteCandidateId);
  if (!local || !remote) return 'unknown';
  return local.candidateType === 'relay' || remote.candidateType === 'relay' ? 'relay' : 'direct';
}

function rttOf(stats: AnyStats[]): number | null {
  const byId = new Map(stats.map((s) => [s.id, s]));
  const transport = stats.find((s) => s.type === 'transport' && s.selectedCandidatePairId);
  const pair =
    (transport && byId.get(transport.selectedCandidatePairId)) ??
    stats.find((s) => s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated);
  const rtt = pair?.currentRoundTripTime;
  return typeof rtt === 'number' ? Math.round(rtt * 1000) : null;
}

/**
 * Extrai uma amostra de estatísticas de vídeo. `direction` = 'out' (transmissor) ou 'in' (espectador).
 * `prev` é a amostra anterior para calcular bitrate.
 */
export function sampleVideoStats(
  report: Iterable<AnyStats> | Map<string, AnyStats>,
  direction: 'out' | 'in',
  prev: StatsSample | null,
): StatsSample | null {
  const stats = toArray(report);
  const rtpType = direction === 'out' ? 'outbound-rtp' : 'inbound-rtp';
  const rtp = stats.find((s) => s.type === rtpType && (s.kind === 'video' || s.mediaType === 'video'));
  if (!rtp) return null;

  const bytes: number = (direction === 'out' ? rtp.bytesSent : rtp.bytesReceived) ?? 0;
  const packets: number = (direction === 'out' ? rtp.packetsSent : rtp.packetsReceived) ?? 0;
  const ts: number = rtp.timestamp ?? Date.now();
  let bitrateKbps = 0;
  if (prev && ts > prev.timestamp && bytes >= prev.bytes) {
    bitrateKbps = Math.round(((bytes - prev.bytes) * 8) / (ts - prev.timestamp));
  }

  let packetsLost = 0;
  if (direction === 'in') packetsLost = rtp.packetsLost ?? 0;
  else {
    const remoteIn = stats.find((s) => s.type === 'remote-inbound-rtp' && s.kind === 'video');
    packetsLost = remoteIn?.packetsLost ?? 0;
  }
  const lossPercent = packets + packetsLost > 0 ? Math.round((packetsLost / (packets + packetsLost)) * 1000) / 10 : 0;

  let rttMs = rttOf(stats);
  if (rttMs === null && direction === 'out') {
    const remoteIn = stats.find((s) => s.type === 'remote-inbound-rtp' && s.kind === 'video');
    if (typeof remoteIn?.roundTripTime === 'number') rttMs = Math.round(remoteIn.roundTripTime * 1000);
  }

  return {
    timestamp: ts,
    width: rtp.frameWidth ?? 0,
    height: rtp.frameHeight ?? 0,
    fps: Math.round(rtp.framesPerSecond ?? 0),
    bitrateKbps,
    packetsLost,
    lossPercent,
    rttMs,
    connection: connectionKind(stats),
    encoderImplementation: direction === 'out' ? rtp.encoderImplementation : undefined,
    powerEfficientEncoder: direction === 'out' ? rtp.powerEfficientEncoder : undefined,
    qualityLimitationReason: direction === 'out' ? rtp.qualityLimitationReason : undefined,
    bytes,
    packets,
  };
}

/** Heurística: encoder por hardware? Usa powerEfficientEncoder e, se ausente, o nome da implementação. */
export function isHardwareEncoder(sample: Pick<StatsSample, 'powerEfficientEncoder' | 'encoderImplementation'>): boolean | null {
  if (typeof sample.powerEfficientEncoder === 'boolean') return sample.powerEfficientEncoder;
  const impl = sample.encoderImplementation ?? '';
  if (!impl) return null;
  if (/MediaFoundation|NVENC|AMF|QuickSync|D3D|ExternalEncoder|VideoEncodeAccelerator/i.test(impl)) return true;
  if (/OpenH264|libvpx|libaom|SimulcastEncoderAdapter \(libvpx/i.test(impl)) return false;
  return null;
}

/** Formata a qualidade efetiva, ex.: "1920×1080 · 30 fps · 5,8 Mbps". */
export function formatQuality(s: Pick<StatsSample, 'width' | 'height' | 'fps' | 'bitrateKbps'>): string {
  if (!s.width) return '—';
  const mbps = (s.bitrateKbps / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  return `${s.width}×${s.height} · ${s.fps} fps · ${mbps} Mbps`;
}

/**
 * Normaliza o nível H.264 da resposta de um espectador para o que o relay ofereceu.
 *
 * Com `level-asymmetry-allowed=1` o nível pode diferir entre os lados (RFC 6184 §8.2.2),
 * mas o werift compara `profile-level-id` como texto: um aparelho que responde
 * "42e015" (nível 2.1, emulador) ou "42e033" (nível 5.1, TV Box 4K) seria recusado
 * mesmo decodificando o perfil Baseline. Aqui só o nível é trocado — o perfil
 * (Baseline × Constrained Baseline) é preservado.
 */
export function normalizeH264AnswerLevels(sdp: string, baseline = '42001f', constrained = '42e01f'): string {
  return sdp.replace(/^(a=fmtp:\d+ .*)$/gm, (line) => {
    if (!/level-asymmetry-allowed=1/.test(line)) return line;
    return line.replace(/profile-level-id=([0-9a-f]{6})/i, (whole, id: string) => {
      const profileIdc = parseInt(id.slice(0, 2), 16);
      const iop = parseInt(id.slice(2, 4), 16);
      if (profileIdc !== 0x42) return whole; // só Baseline (é o que o relay envia)
      return `profile-level-id=${iop & 0x40 ? constrained : baseline}`;
    });
  });
}
export * from './h264';
export * from './governor';
