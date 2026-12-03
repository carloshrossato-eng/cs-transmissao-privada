import { z } from 'zod';

/**
 * Identificador da sala no link:
 * - aleatório: 128 bits em base64url (22 caracteres), ou
 * - nome escolhido pelo transmissor (ex.: "teamlibid"): 3–32 caracteres a-z, 0-9 e hífen.
 */
export const RANDOM_ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const ROOM_SLUG_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;
export const ROOM_ID_RE = /^(?:[A-Za-z0-9_-]{22}|[a-z0-9][a-z0-9-]{2,31})$/;
export const RESUME_KEY_RE = /^[A-Za-z0-9_-]{22,64}$/;
export const VIEWER_ID_RE = /^[A-Za-z0-9_-]{8,16}$/;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_VIEWERS = 5;
/** Faixas de áudio simultâneas (cada uma é um programa diferente). */
export const MAX_AUDIO_TRACKS = 4;

/** Normaliza um nome de sala digitado ("Team Libid" → "team-libid"); vazio = aleatório. */
export function normalizeSlug(input: string): string {
  const s = input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return ROOM_SLUG_RE.test(s) ? s : '';
}

export const CloseCode = {
  BAD_MESSAGE: 4400,
  ROOM_NOT_FOUND: 4404,
  ROOM_FULL: 4409,
  ROOM_CLOSED: 4410,
  JOIN_TIMEOUT: 4408,
  RATE_LIMITED: 4429,
  REPLACED: 4411,
} as const;

const sdp = z.string().min(1).max(MAX_MESSAGE_BYTES);
const viewerId = z.string().regex(VIEWER_ID_RE);

export const IceCandidateSchema = z
  .object({
    candidate: z.string().max(2048),
    sdpMid: z.string().max(64).nullable().optional(),
    sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
    usernameFragment: z.string().max(256).nullable().optional(),
  })
  .nullable();

export const IceServerSchema = z.object({
  urls: z.union([z.string().max(512), z.array(z.string().max(512)).max(8)]),
  username: z.string().max(512).optional(),
  credential: z.string().max(512).optional(),
});
export type IceServer = z.infer<typeof IceServerSchema>;

/* ---------- viewer → servidor ---------- */

export const ViewerToServerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('join'),
    roomId: z.string().regex(ROOM_ID_RE),
    resumeKey: z.string().regex(RESUME_KEY_RE).optional(),
  }),
  z.object({ type: z.literal('answer'), sdp }),
  z.object({ type: z.literal('ice'), candidate: IceCandidateSchema }),
]);
export type ViewerToServer = z.infer<typeof ViewerToServerSchema>;

/* ---------- host (in-process) → servidor ---------- */

export const HostToServerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('offer'), viewerId, sdp }),
  z.object({ type: z.literal('ice'), viewerId, candidate: IceCandidateSchema }),
]);
export type HostToServer = z.infer<typeof HostToServerSchema>;

/* ---------- servidor → clientes ---------- */

export const ErrorCodeSchema = z.enum(['ROOM_NOT_FOUND', 'ROOM_FULL', 'BAD_MESSAGE', 'RATE_LIMITED']);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const RoomClosedReasonSchema = z.enum(['ended', 'expired']);
export type RoomClosedReason = z.infer<typeof RoomClosedReasonSchema>;

export const ServerToViewerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('joined'),
    iceServers: z.array(IceServerSchema).max(8),
    resumeKey: z.string(),
    viewerId,
  }),
  z.object({ type: z.literal('offer'), sdp }),
  z.object({ type: z.literal('ice'), candidate: IceCandidateSchema }),
  z.object({ type: z.literal('viewers'), count: z.number().int().min(0).max(100), max: z.number().int().min(1).max(100) }),
  z.object({ type: z.literal('room-closed'), reason: RoomClosedReasonSchema }),
  z.object({ type: z.literal('error'), code: ErrorCodeSchema }),
]);
export type ServerToViewer = z.infer<typeof ServerToViewerSchema>;

export const ServerToHostSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('peer-joined'), viewerId, resumed: z.boolean() }),
  z.object({ type: z.literal('peer-left'), viewerId }),
  z.object({ type: z.literal('answer'), viewerId, sdp }),
  z.object({ type: z.literal('ice'), viewerId, candidate: IceCandidateSchema }),
  z.object({ type: z.literal('room-closed'), reason: RoomClosedReasonSchema }),
]);
export type ServerToHost = z.infer<typeof ServerToHostSchema>;

/* ---------- DataChannel "control" (host → viewer) ---------- */

export const AudioTrackInfoSchema = z.object({
  /** mid do transceiver de áudio onde a faixa está. */
  mid: z.string().max(16),
  name: z.string().max(80),
  active: z.boolean(),
});
export type AudioTrackInfo = z.infer<typeof AudioTrackInfoSchema>;

export const ControlMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('paused') }),
  z.object({ type: z.literal('resumed') }),
  z.object({ type: z.literal('ending') }),
  /** "Só o jogo": o transmissor saiu do jogo (alt-tab) — vídeo parado até voltar. */
  z.object({ type: z.literal('away') }),
  z.object({ type: z.literal('back') }),
  z.object({
    type: z.literal('quality'),
    width: z.number(),
    height: z.number(),
    fps: z.number(),
    bitrateKbps: z.number(),
  }),
  z.object({ type: z.literal('tracks'), tracks: z.array(AudioTrackInfoSchema).max(MAX_AUDIO_TRACKS) }),
]);
export type ControlMessage = z.infer<typeof ControlMessageSchema>;

/** Faz parse de texto JSON com um schema; retorna null se inválido (nunca lança). */
export function parseMessage<T>(schema: z.ZodType<T>, raw: unknown): T | null {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_MESSAGE_BYTES) return null;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const r = schema.safeParse(data);
  return r.success ? r.data : null;
}

/** Presets de vídeo. Bitrates em kbps. */
export const VIDEO_PRESETS = {
  // O codificador da placa usa H.264 Baseline (sem CABAC: ~15% menos eficiente que o High) e o CS
  // tem muito movimento. Taxas pensadas em ~0,15 bit/pixel/quadro a 30 FPS e ~0,13 a 60 FPS, para
  // não aparecer bloco nem "borrão" nas viradas. Em cena parada o codificador gasta bem menos.
  // Se a internet de quem envia (ou de quem assiste) não der conta, o repetidor baixa só a taxa
  // (ver BitrateGovernor), sem mexer na resolução nem no FPS.
  //
  // 50 FPS em vez de 60 (2026-12-03): um quadro a cada 20 ms cabe certinho no relógio de 1 ms do
  // Windows (16,7 ms viravam 17 e o máximo era 59), e sobra fôlego na placa de vídeo dividida com
  // o CS2 — no 60 a captura oscilava entre 43 e 59 nas partidas. 50 uniforme fica mais liso na tela.
  '1080p50': { label: '1080p · 50 FPS', width: 1920, height: 1080, fps: 50, bitrateKbps: 14000, maxBitrateKbps: 14000 },
  '1080p30': { label: '1080p · 30 FPS', width: 1920, height: 1080, fps: 30, bitrateKbps: 10000, maxBitrateKbps: 10000 },
  '720p50': { label: '720p · 50 FPS', width: 1280, height: 720, fps: 50, bitrateKbps: 7000, maxBitrateKbps: 7000 },
  '720p30': { label: '720p · 30 FPS', width: 1280, height: 720, fps: 30, bitrateKbps: 5000, maxBitrateKbps: 5000 },
} as const;
export type PresetId = keyof typeof VIDEO_PRESETS;
export const DEFAULT_PRESET: PresetId = '1080p30';
/** Presets que existiram e saíram: quem tinha um deles salvo passa para o equivalente. */
export const LEGACY_PRESETS: Readonly<Record<string, PresetId>> = { '1080p60': '1080p50', '720p60': '720p50' };
export const MIN_BITRATE_KBPS = 1500;
export const MAX_BITRATE_KBPS = 16000;