import type { ControlMessage, IceServer, PresetId, ServerToHost } from '@cs/protocol';
import type { TunnelProvider } from '@cs/tunnel';

/** Tipos compartilhados entre main, preload e renderer. */

export interface SourceInfo {
  id: string;
  name: string;
  kind: 'window' | 'screen';
  thumbnail: string; // data URL
  isGame: boolean;
}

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
  iceServers: IceServer[];
  relayOnly: boolean;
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
  onTunnel(cb: (ev: TunnelEvent) => void): () => void;
  listAudioWindows(): Promise<AudioWindow[]>;
  startAudio(slot: string, hwnd: string): Promise<Result<null>>;
  stopAudio(slot?: string): Promise<void>;
  onAudioEvent(cb: (ev: AudioEvent) => void): () => void;
  getSettings(): Promise<SettingsView>;
  saveSettings(s: Partial<Settings>, secrets?: SecretsInput): Promise<SettingsView>;
  copyText(text: string): Promise<void>;
  setCapturing(on: boolean): void;
  /** Janela em primeiro plano mudou (para o modo "só o jogo"). */
  onFocus(cb: (f: { pid: number; title: string }) => void): () => void;
}

declare global {
  interface Window {
    api: SenderApi;
  }
}
