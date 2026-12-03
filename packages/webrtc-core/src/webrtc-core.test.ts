import { describe, expect, it } from 'vitest';
import {
  applyEncodingTarget,
  captureFps,
  connectionKind,
  WIN_TIMER_TICK_MS,
  formatQuality,
  isHardwareEncoder,
  normalizeH264AnswerLevels,
  sampleVideoStats,
  sortCodecsH264First,
} from './index';

describe('sortCodecsH264First', () => {
  it('coloca H.264 (packetization-mode=1) primeiro', () => {
    const codecs = [
      { mimeType: 'video/VP8' },
      { mimeType: 'video/rtx' },
      { mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=0' },
      { mimeType: 'video/AV1' },
      { mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1;profile-level-id=42e01f' },
    ];
    expect(sortCodecsH264First(codecs).map((c) => `${c.mimeType}|${c.sdpFmtpLine ?? ''}`)).toEqual([
      'video/H264|packetization-mode=1;profile-level-id=42e01f',
      'video/H264|packetization-mode=0',
      'video/VP8|',
      'video/AV1|',
      'video/rtx|',
    ]);
  });
});

describe('captureFps', () => {
  /** FPS que sai com o relógio grosso do Windows: acorda no primeiro tick depois do prazo (+1 ms de atraso). */
  const coarse = (reqFps: number) => 1000 / (Math.ceil((1000 / reqFps + 1) / WIN_TIMER_TICK_MS) * WIN_TIMER_TICK_MS);

  it('reproduz o que os logs mostraram sem folga (30 → 21,3 e 60 → 32)', () => {
    expect(coarse(30)).toBeCloseTo(21.33, 1);
    expect(coarse(60)).toBeCloseTo(32, 1);
  });

  it('com a folga, o pior caso fica em 32 (preset 30) e 64 (preset 60)', () => {
    expect(captureFps(30)).toBeGreaterThan(30);
    expect(captureFps(30)).toBeLessThanOrEqual(36);
    expect(captureFps(60)).toBeGreaterThan(60);
    expect(captureFps(60)).toBeLessThanOrEqual(80);
    expect(coarse(captureFps(30))).toBeCloseTo(32, 1);
    expect(coarse(captureFps(60))).toBeCloseTo(64, 1);
  });

  it('preset 50: sem folga o relógio grosso daria 32; com folga, 64 (nunca abaixo do preset)', () => {
    expect(coarse(50)).toBeCloseTo(32, 1);
    expect(coarse(captureFps(50))).toBeGreaterThanOrEqual(50);
  });
});

describe('applyEncodingTarget', () => {
  it('define bitrate, fps e preferência de degradação', () => {
    const p = applyEncodingTarget(
      { encodings: [] as Array<Record<string, unknown>>, degradationPreference: undefined as string | undefined },
      { maxBitrateKbps: 6000, maxFps: 30 },
    );
    expect(p.encodings[0]).toMatchObject({ maxBitrate: 6_000_000, maxFramerate: 30, scaleResolutionDownBy: 1 });
    expect(p.degradationPreference).toBe('maintain-framerate-and-resolution');
    const q = applyEncodingTarget({ encodings: [{}] as Array<Record<string, unknown>>, degradationPreference: '' }, {
      maxBitrateKbps: 1,
      maxFps: 60,
      degradation: 'maintain-framerate',
    });
    expect(q.degradationPreference).toBe('maintain-framerate');
  });
});

const base = [
  { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
  { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', state: 'succeeded', currentRoundTripTime: 0.042 },
  { id: 'L', type: 'local-candidate', candidateType: 'srflx' },
  { id: 'R', type: 'remote-candidate', candidateType: 'host' },
];

describe('stats', () => {
  it('detecta conexão direta e relay', () => {
    expect(connectionKind(base)).toBe('direct');
    const relay = base.map((s) => (s.id === 'L' ? { ...s, candidateType: 'relay' } : s));
    expect(connectionKind(relay)).toBe('relay');
    expect(connectionKind([])).toBe('unknown');
  });

  it('calcula bitrate, resolução, RTT e encoder', () => {
    const mk = (ts: number, bytes: number) =>
      new Map(
        [
          ...base,
          {
            id: 'O',
            type: 'outbound-rtp',
            kind: 'video',
            timestamp: ts,
            bytesSent: bytes,
            packetsSent: 1000,
            frameWidth: 1920,
            frameHeight: 1080,
            framesPerSecond: 29.8,
            encoderImplementation: 'MediaFoundationVideoEncodeAccelerator',
            powerEfficientEncoder: true,
          },
          { id: 'RI', type: 'remote-inbound-rtp', kind: 'video', packetsLost: 10 },
        ].map((s) => [s.id, s] as [string, any]),
      );
    const a = sampleVideoStats(mk(1000, 0), 'out', null)!;
    const b = sampleVideoStats(mk(2000, 750_000), 'out', a)!;
    expect(b.bitrateKbps).toBe(6000);
    expect(b.width).toBe(1920);
    expect(b.fps).toBe(30);
    expect(b.rttMs).toBe(42);
    expect(b.lossPercent).toBe(1);
    expect(isHardwareEncoder(b)).toBe(true);
    expect(formatQuality(b)).toBe('1920×1080 · 30 fps · 6,0 Mbps');
  });

  it('identifica encoder por software', () => {
    expect(isHardwareEncoder({ encoderImplementation: 'OpenH264' })).toBe(false);
    expect(isHardwareEncoder({ powerEfficientEncoder: false, encoderImplementation: 'x' })).toBe(false);
    expect(isHardwareEncoder({})).toBeNull();
  });

  it('retorna null sem RTP de vídeo', () => {
    expect(sampleVideoStats(new Map(), 'in', null)).toBeNull();
  });
});

describe('normalizeH264AnswerLevels', () => {
  const ans = (id: string, asym = true) =>
    `v=0\r\na=rtpmap:102 H264/90000\r\na=fmtp:102 ${asym ? 'level-asymmetry-allowed=1;' : ''}packetization-mode=1;profile-level-id=${id}\r\n`;

  it('troca só o nível de Constrained Baseline (emulador 2.1, TV Box 5.1)', () => {
    expect(normalizeH264AnswerLevels(ans('42e015'))).toContain('profile-level-id=42e01f');
    expect(normalizeH264AnswerLevels(ans('42E033'))).toContain('profile-level-id=42e01f');
    expect(normalizeH264AnswerLevels(ans('42c028'))).toContain('profile-level-id=42e01f');
  });

  it('mantém Baseline como Baseline', () => {
    expect(normalizeH264AnswerLevels(ans('420028'))).toContain('profile-level-id=42001f');
  });

  it('não mexe sem level-asymmetry-allowed, nem em outros perfis', () => {
    expect(normalizeH264AnswerLevels(ans('42e015', false))).toContain('profile-level-id=42e015');
    expect(normalizeH264AnswerLevels(ans('640033'))).toContain('profile-level-id=640033');
  });

  it('resposta igual à oferta continua igual', () => {
    const sdp = ans('42e01f');
    expect(normalizeH264AnswerLevels(sdp)).toBe(sdp);
  });
});
