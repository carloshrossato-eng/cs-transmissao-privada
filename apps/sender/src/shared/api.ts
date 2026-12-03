import type { ControlMessage, PresetId, ServerToHost } from '@cs/protocol';
import type { TunnelProvider } from '@cs/tunnel';

/** Tipos compartilhados entre main, preload e renderer. */

export interface SourceInfo {
  id: string;
  name: string;
  kind: 'window' | 'screen';
  thumbnail: string; // data URL
  isGame: boolean;
}

/** Programas com chave própria na parte de áudio. */
export type AudioApp = 'game' | 'discord';

export interface AudioWindow {
  hwnd: string;
  pid: number;
  title: string;
}

export type TurnMode = 'off' | 'static' | 'hmac';

export interface Settings {
  tunnelProvider: Exclude<TunnelProvider, 'none'>;
  namedHostname: string;
  stunUrls: string[];
  turnMode: TurnMode;
  turnUrls: string[];
  turnUsername: string;
  /** Com TURN: o espectador nunca vê o seu IP (toda a mídia passa pelo TURN). */
  forceRelay: boolean;
  presetId: PresetId;
  maxBitrateKbps: number;
  /** Só envia vídeo quando o CS2 está em primeiro plano. */
  gameOnly: boolean;
  /** Transmite o microfone (sua voz). */
  sendMic: boolean;
  /** Chave "Áudio do jogo" (CS2). */
  sendGameAudio: boolean;
  /** Chave "Áudio do Discord" (a call). */
  sendDiscordAudio: boolean;
}

/** Segredos: undefined = manter, '' = apagar. Nunca são devolvidos ao renderer. */
export interface SecretsInput {
  namedToken?: string;
  turnCredential?: string;
  turnSecret?: string;
}

export interface SettingsView extends Settings {
  hasNamedToken: boolean;
  hasTurnCredential: boolean;
  hasTurnSecret: boolean;
}

export interface SessionInfo {
  viewerUrl: string;
  tunnelProvider: TunnelProvider;
  verified: boolean;
  maxViewers: number;
}

export type TunnelEvent =
  | { type: 'changed'; viewerUrl: string }
  | { type: 'verified' }
  | { type: 'failed'; message: string };

export type AudioEvent = { slot: string } & (
  | { event: 'started' }
  | { event: 'process-exited' }
  | { event: 'stopped' }
  | { event: 'error'; code: string; message?: string }
);

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RelayViewer {
  id: string;
  label: string;
  state: 'connecting' | 'live' | 'unstable' | 'reconnecting';
}

/** ~1×/s: perda, reenvio e RTT de cada espectador e a taxa que sai (para o controle de taxa). */
export interface RelayLinks {
  sentKbps: number;
  links: Array<{ id: string; lossPct: number | null; retxPct?: number | null; rttMs: number | null; reports?: number; backlog?: boolean }>;
}

/**
 * Contadores acumulados do lado do app (captura → codificador), enviados ao processo
 * principal a cada 2 s para a linha "perf" do log. Separa "a captura entrega poucos quadros"
 * de "o codificador descarta quadros".
 */
export interface EncoderCounters {
  /** Quadros entregues pela captura ao WebRTC (media-source.frames). */
  sourceFrames: number;
  /** Quadros que a captura gerou / descartou antes de entregar (MediaStreamTrack.stats), se houver. */
  trackTotal: number | null;
  trackDiscarded: number | null;
  framesEncoded: number;
  framesSent: number;
  keyFramesEncoded: number;
  hugeFramesSent: number;
  /** Segundos acumulados. */
  totalEncodeTime: number;
  bytesSent: number;
  /** Segundos acumulados em cada motivo de limitação do codificador. */
  limitCpu: number;
  limitBandwidth: number;
  limitOther: number;
  limitReason: string;
  resolutionChanges: number;
  width: number;
  height: number;
  targetKbps: number;
  encoder: string;
}

export interface SenderApi {
  appInfo(): Promise<{ version: string; audioSupported: boolean }>;
  listSources(): Promise<SourceInfo[]>;
  selectSource(id: string): Promise<void>;
  startSession(): Promise<Result<SessionInfo>>;
  endSession(): Promise<void>;
  onSignal(cb: (msg: ServerToHost) => void): () => void;
  /** Conecta o navegador do app ao repetidor local; devolve a resposta SDP. */
  relayConnect(offerSdp: string, targetKbps: number, maxKbps: number): Promise<string>;
  /** Mensagem de controle para todos os espectadores (pausado, fora do jogo…). */
  relayControl(msg: ControlMessage): void;
  /** Nomes das faixas de áudio (índice do transceiver de áudio). */
  relayTracks(list: Array<{ index: number; name: string; active: boolean }>): void;
  onViewers(cb: (list: RelayViewer[]) => void): () => void;
  /** ~1×/s com espectadores: perda/RTT de cada um e a taxa que está saindo (controle de taxa). */
  onLinks(cb: (s: RelayLinks) => void): () => void;
  onTunnel(cb: (ev: TunnelEvent) => void): () => void;
  listAudioWindows(): Promise<AudioWindow[]>;
  /** Processo do jogo/Discord aberto agora (id para startAudio, "pid:<n>"), ou null se fechado. */
  findAudioApp(app: AudioApp): Promise<string | null>;
  startAudio(slot: string, hwnd: string): Promise<Result<null>>;
  stopAudio(slot?: string): Promise<void>;
  onAudioEvent(cb: (ev: AudioEvent) => void): () => void;
  getSettings(): Promise<SettingsView>;
  saveSettings(s: Partial<Settings>, secrets?: SecretsInput): Promise<SettingsView>;
  copyText(text: string): Promise<void>;
  setCapturing(on: boolean): void;
  /** Contadores do codificador para a medição de desempenho (log). */
  reportEncoder(c: EncoderCounters): void;
  /** Grava um evento da janela no log (só nomes conhecidos; valores simples). */
  logEvent(event: string, data?: Record<string, string | number | boolean | null>): void;
  /** Abre a pasta de logs com o arquivo desta abertura do app selecionado. */
  openLogs(): Promise<void>;
  /** Janela em primeiro plano mudou (para o modo "só o jogo"). */
  onFocus(cb: (f: { pid: number; title: string }) => void): () => void;
}

declare global {
  interface Window {
    api: SenderApi;
  }
}
