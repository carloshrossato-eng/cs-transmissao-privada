import './compat';
import './viewer.css';
import {
  ControlMessageSchema,
  ROOM_ID_RE,
  ROOM_SLUG_RE,
  ServerToViewerSchema,
  parseMessage,
  type AudioTrackInfo,
  type IceServer,
  type ServerToViewer,
} from '@cs/protocol';
import { formatQuality, sampleVideoStats, type StatsSample } from '@cs/webrtc-core';
import { ICONS } from './icons';
import { MsePlayer, mseSupported } from './mse-player';

/* ---------------- DOM ---------------- */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = $('stage');
const video = $<HTMLVideoElement>('video');
const audiosBox = $('audios');
const overlay = $('overlay');
const overlayIcon = $('overlay-icon');
const overlayTitle = $('overlay-title');
const overlayText = $('overlay-text');
const retryBtn = $<HTMLButtonElement>('retry');
const unmuteBtn = $<HTMLButtonElement>('unmute');
const muteBtn = $<HTMLButtonElement>('mute');
const volume = $<HTMLInputElement>('volume');
const statsBtn = $<HTMLButtonElement>('stats-btn');
const statsBox = $('stats');
const tracksBtn = $<HTMLButtonElement>('tracks-btn');
const tracksPanel = $('tracks');
const trackList = $('track-list');
const fsBtn = $<HTMLButtonElement>('fs');
const stateBadge = $('state');
const stateText = $('state-text');
const viewersBadge = $('viewers');
const viewersText = $('viewers-text');
const qualityEl = $('quality');
const bar = $('bar');

function paintIcons(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
    el.innerHTML = ICONS[el.dataset.icon as keyof typeof ICONS] ?? '';
  });
}
paintIcons();

const store = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* modo privado */
    }
  },
};

/* ---------------- Como o vídeo chega ---------------- */

/** A transmissão é só H.264 (codificada uma vez na placa de vídeo). */
function webrtcH264(): boolean {
  const R = (window as any).RTCRtpReceiver;
  const caps = R && typeof R.getCapabilities === 'function' ? R.getCapabilities('video') : null;
  if (!caps) return true; // navegador não informa: tenta mesmo assim
  return caps.codecs.some((c: { mimeType: string }) => c.mimeType.toLowerCase() === 'video/h264');
}
/** 'webrtc': normal. 'mse': H.264 pelo DataChannel, tocado num <video> comum. 'none': sem como tocar. */
const VIDEO_MODE: 'webrtc' | 'mse' | 'none' = webrtcH264() ? 'webrtc' : mseSupported() ? 'mse' : 'none';

/* ---------------- Estado ---------------- */

type ViewState = 'connecting' | 'waiting' | 'live' | 'paused' | 'away' | 'unstable' | 'reconnecting' | 'ended' | 'full' | 'invalid' | 'unsupported' | 'error';

const TERMINAL: ViewState[] = ['ended', 'full', 'invalid', 'unsupported', 'error'];

const VIEW: Record<ViewState, { badge: string; cls: string; title?: string; text?: string; icon?: keyof typeof ICONS; spin?: boolean }> = {
  connecting: { badge: 'Conectando', cls: '', title: 'Conectando…', text: 'Abrindo a transmissão.', icon: 'loader', spin: true },
  waiting: { badge: 'Aguardando', cls: '', title: 'Aguardando a transmissão', text: 'Conectado à sala. O vídeo começa em instantes.', icon: 'loader', spin: true },
  live: { badge: 'Ao vivo', cls: 'badge-live' },
  paused: { badge: 'Pausado', cls: 'badge-warn', title: 'Transmissão pausada', text: 'A transmissão foi pausada. Ela volta automaticamente.', icon: 'pause' },
  away: { badge: 'Fora do jogo', cls: 'badge-warn', title: 'Fora do jogo', text: 'O jogo saiu da tela de quem transmite. A imagem volta sozinha.', icon: 'pause' },
  unstable: { badge: 'Instável', cls: 'badge-warn' },
  reconnecting: { badge: 'Reconectando', cls: 'badge-warn', title: 'Reconectando…', text: 'A conexão caiu. Tentando voltar.', icon: 'loader', spin: true },
  ended: { badge: 'Encerrada', cls: 'badge-danger', title: 'Transmissão encerrada', text: 'A sessão foi encerrada. Este link não funciona mais.', icon: 'stop' },
  full: { badge: 'Sala cheia', cls: 'badge-danger', title: 'Sala cheia', text: 'O limite de espectadores desta transmissão foi atingido. Tente de novo daqui a pouco.', icon: 'users' },
  invalid: { badge: 'Link inválido', cls: 'badge-danger', title: 'Link inválido ou expirado', text: 'Peça um link novo para quem está transmitindo.', icon: 'link' },
  unsupported: {
    badge: 'Sem suporte',
    cls: 'badge-danger',
    title: 'Este aparelho não toca o vídeo',
    text: 'O navegador daqui não decodifica vídeo H.264, o formato da transmissão. Tente pelo Chrome atualizado, ou em outro celular ou computador.',
    icon: 'alert',
  },
  error: { badge: 'Erro', cls: 'badge-danger', title: 'Não foi possível conectar', text: 'Verifique sua internet e tente de novo.', icon: 'alert' },
};

let state: ViewState = 'connecting';
function setState(next: ViewState, text?: string) {
  state = next;
  const v = VIEW[next];
  stateBadge.className = `badge ${v.cls}`;
  stateBadge.querySelector('.dot')!.className = next === 'live' ? 'dot dot-pulse' : 'dot';
  stateText.textContent = v.badge;
  if (v.title) {
    overlay.hidden = false;
    overlayTitle.textContent = v.title;
    overlayText.textContent = text ?? v.text ?? '';
    overlayIcon.innerHTML = v.icon ? ICONS[v.icon] : '';
    overlayIcon.className = `overlay-icon${v.spin ? ' spin' : ''}`;
  } else {
    overlay.hidden = true;
  }
  retryBtn.hidden = next !== 'error';
  void updateWakeLock();
  if (TERMINAL.includes(next)) {
    stopStats();
    qualityEl.textContent = '';
    viewersBadge.hidden = true;
  }
}

/* ---------------- Faixas de áudio ---------------- */

interface AudioTrackState {
  mid: string;
  track: MediaStreamTrack;
  el: HTMLAudioElement;
  name: string;
  active: boolean;
}
const audioTracks = new Map<string, AudioTrackState>();
/** Som liberado pelo usuário (navegadores exigem um toque antes de tocar áudio). */
let soundOn = false;
const prefKey = (name: string) => `faixa:${name}`;
const wantsTrack = (name: string) => store.get(prefKey(name)) !== '0';
const trackVolume = (name: string) => Number(store.get(`${prefKey(name)}:vol`) ?? '1');

function applyAudio() {
  const master = Number(volume.value);
  for (const t of audioTracks.values()) {
    const on = soundOn && t.active && wantsTrack(t.name);
    t.el.muted = !on;
    t.el.volume = Math.max(0, Math.min(1, master * trackVolume(t.name)));
    if (on) void t.el.play().catch(() => {});
  }
  syncMute();
}

function hasAudio() {
  return [...audioTracks.values()].some((t) => t.active && t.name);
}

function renderTracks() {
  const list = [...audioTracks.values()].filter((t) => t.name);
  tracksBtn.hidden = list.length === 0;
  if (!list.length) tracksPanel.hidden = true;
  trackList.replaceChildren(
    ...list.map((t) => {
      const row = document.createElement('div');
      row.className = `track-row${t.active ? '' : ' off'}`;
      const label = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = wantsTrack(t.name);
      cb.disabled = !t.active;
      cb.onchange = () => {
        store.set(prefKey(t.name), cb.checked ? '1' : '0');
        if (cb.checked && !soundOn) soundOn = true;
        applyAudio();
      };
      const span = document.createElement('span');
      span.textContent = t.active ? t.name : `${t.name} (pausada)`;
      label.append(cb, span);
      const vol = document.createElement('input');
      vol.type = 'range';
      vol.min = '0';
      vol.max = '1';
      vol.step = '0.05';
      vol.value = String(trackVolume(t.name));
      vol.setAttribute('aria-label', `Volume de ${t.name}`);
      vol.oninput = () => {
        store.set(`${prefKey(t.name)}:vol`, vol.value);
        applyAudio();
      };
      row.append(label, vol);
      return row;
    }),
  );
  syncMute();
}

function onTracksInfo(infos: AudioTrackInfo[]) {
  const byMid = new Map(infos.map((i) => [i.mid, i]));
  for (const t of audioTracks.values()) {
    const info = byMid.get(t.mid);
    t.name = info?.name ?? '';
    t.active = !!info?.active;
  }
  renderTracks();
  applyAudio();
}

function addAudioTrack(mid: string, track: MediaStreamTrack) {
  audioTracks.get(mid)?.el.remove();
  const el = document.createElement('audio');
  el.autoplay = true;
  el.muted = true;
  el.srcObject = new MediaStream([track]);
  audiosBox.append(el);
  audioTracks.set(mid, { mid, track, el, name: '', active: false });
}

function clearAudioTracks() {
  for (const t of audioTracks.values()) {
    t.el.srcObject = null;
    t.el.remove();
  }
  audioTracks.clear();
  renderTracks();
}

function syncMute() {
  const muted = !soundOn || Number(volume.value) === 0;
  muteBtn.innerHTML = muted ? ICONS['volume-x'] : ICONS['volume-2'];
  muteBtn.setAttribute('aria-label', muted ? 'Ativar som' : 'Silenciar');
  unmuteBtn.hidden = soundOn || !hasAudio() || TERMINAL.includes(state);
}
function unmute() {
  soundOn = true;
  if (Number(volume.value) === 0) volume.value = '1';
  applyAudio();
}
unmuteBtn.onclick = unmute;
muteBtn.onclick = () => {
  if (soundOn) {
    soundOn = false;
    applyAudio();
  } else unmute();
};
volume.oninput = () => {
  if (Number(volume.value) > 0) soundOn = true;
  applyAudio();
};
tracksBtn.onclick = () => {
  tracksPanel.hidden = !tracksPanel.hidden;
  if (!tracksPanel.hidden) statsBox.hidden = true;
};

/* ---------------- Tela cheia, teclado, toque ---------------- */

const doc = document as any;
const isFullscreen = () => !!(document.fullscreenElement || doc.webkitFullscreenElement);

async function toggleFullscreen() {
  try {
    if (isFullscreen()) {
      await (document.exitFullscreen ?? doc.webkitExitFullscreen)?.call(document);
      return;
    }
    const el = stage as any;
    const request = el.requestFullscreen ?? el.webkitRequestFullscreen;
    if (request) {
      await request.call(el);
      // celular: gira para paisagem quando o navegador permite (Android)
      await (screen.orientation as any)?.lock?.('landscape').catch(() => {});
    } else if ((video as any).webkitEnterFullscreen) {
      // iPhone: só o <video> pode entrar em tela cheia
      (video as any).webkitEnterFullscreen();
    }
  } catch {
    /* sem suporte */
  }
}
fsBtn.onclick = () => void toggleFullscreen();
video.ondblclick = () => void toggleFullscreen();
const onFsChange = () => {
  fsBtn.innerHTML = isFullscreen() ? ICONS.minimize : ICONS.maximize;
  if (!isFullscreen()) (screen.orientation as any)?.unlock?.();
};
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
statsBtn.onclick = () => {
  statsBox.hidden = !statsBox.hidden;
  if (!statsBox.hidden) tracksPanel.hidden = true;
};
document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'f') void toggleFullscreen();
  else if (k === 'm') muteBtn.click();
  else if (k === 's') statsBtn.click();
  else if (k === 'a' && !tracksBtn.hidden) tracksBtn.click();
});

let idleTimer: number | undefined;
function wake() {
  stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => {
    if (state === 'live' && tracksPanel.hidden) stage.classList.add('idle');
  }, 3000);
}
document.addEventListener('mousemove', wake, { passive: true });
document.addEventListener('keydown', wake);
// toque no vídeo: mostra/esconde os controles (no celular não há "mouse parado")
video.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'mouse') return;
  if (stage.classList.contains('idle')) wake();
  else if (state === 'live') {
    clearTimeout(idleTimer);
    stage.classList.add('idle');
  }
});
bar.addEventListener('pointerdown', wake, { passive: true });
wake();

/* Mantém a tela do celular acesa enquanto assiste. */
let wakeLock: { release(): Promise<void> } | null = null;
async function updateWakeLock() {
  const want = (state === 'live' || state === 'paused' || state === 'away') && document.visibilityState === 'visible';
  try {
    if (want && !wakeLock && 'wakeLock' in navigator) {
      wakeLock = await (navigator as any).wakeLock.request('screen');
      (wakeLock as any).addEventListener?.('release', () => (wakeLock = null));
    } else if (!want && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    wakeLock = null;
  }
}
document.addEventListener('visibilitychange', () => void updateWakeLock());

/* ---------------- Sinalização + WebRTC ---------------- */

/** Aceita /r/<código> ou /<nome-da-sala> (ex.: /teamlibid). */
function parseRoomId(): string {
  const parts = location.pathname.split('/').filter(Boolean);
  if (parts[0] === 'r' && parts.length === 2) return parts[1]!;
  if (parts.length === 1 && ROOM_SLUG_RE.test(parts[0]!)) return parts[0]!;
  return '';
}
const roomId = parseRoomId();
const resumeStorageKey = `resume:${roomId}`;
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

let ws: WebSocket | null = null;
let pc: RTCPeerConnection | null = null;
let iceServers: IceServer[] = [];
let expectFreshOffer = true;
let everLive = false;
let reconnectStartedAt = 0;
let reconnectAttempt = 0;
let reconnectTimer: number | undefined;
const RECONNECT_WINDOW_MS = 30_000;
/**
 * Conexão de vídeo em 'failed' por esse tempo sem oferta nova: o repetidor desistiu (tenta 3 vezes
 * e fecha só a conexão de vídeo, a sinalização continua aberta e ninguém mais manda oferta).
 * Fecha a sinalização: a reconexão entra de novo na sala e isso traz uma oferta nova.
 */
const PC_FAILED_REJOIN_MS = 15_000;
let failTimer: number | undefined;

function wsSend(msg: unknown) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function sessionGet(): string | undefined {
  try {
    return sessionStorage.getItem(resumeStorageKey) ?? undefined;
  } catch {
    return undefined;
  }
}
function sessionSet(v: string) {
  try {
    sessionStorage.setItem(resumeStorageKey, v);
  } catch {
    /* modo privado */
  }
}

function connect() {
  clearTimeout(reconnectTimer);
  if (state !== 'reconnecting') setState('connecting');
  const sock = new WebSocket(wsUrl);
  ws = sock;
  sock.onopen = () => {
    const resumeKey = sessionGet();
    sock.send(JSON.stringify(resumeKey ? { type: 'join', roomId, resumeKey } : { type: 'join', roomId }));
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return; // socket antigo (já substituído ou fechado por closeAll)
    const msg = parseMessage(ServerToViewerSchema, String(ev.data));
    if (msg) void onServerMessage(msg);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (TERMINAL.includes(state)) return;
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (!reconnectStartedAt) reconnectStartedAt = Date.now();
  if (Date.now() - reconnectStartedAt > RECONNECT_WINDOW_MS) {
    closePc();
    setState('error');
    return;
  }
  if (state !== 'live' && state !== 'paused' && state !== 'unstable') setState('reconnecting');
  const delay = Math.min(8000, 1000 * 2 ** reconnectAttempt++);
  reconnectTimer = window.setTimeout(connect, delay);
}

async function onServerMessage(msg: ServerToViewer) {
  switch (msg.type) {
    case 'joined':
      iceServers = msg.iceServers;
      sessionSet(msg.resumeKey);
      expectFreshOffer = true;
      reconnectAttempt = 0;
      reconnectStartedAt = 0;
      if (state !== 'live' && state !== 'paused') setState('waiting');
      break;
    case 'offer':
      await handleOffer(msg.sdp);
      break;
    case 'ice':
      if (pc && msg.candidate) await pc.addIceCandidate(msg.candidate).catch(() => {});
      break;
    case 'viewers':
      viewersBadge.hidden = false;
      viewersText.textContent = ` ${msg.count}`;
      viewersBadge.title = `${msg.count} pessoa${msg.count === 1 ? '' : 's'} assistindo (máx. ${msg.max})`;
      break;
    case 'room-closed':
      closeAll();
      setState('ended');
      break;
    case 'error':
      closeAll();
      if (msg.code === 'ROOM_FULL') setState('full');
      else if (msg.code === 'ROOM_NOT_FOUND') setState(everLive ? 'ended' : 'invalid');
      else setState('error');
      break;
  }
}

/**
 * Navegador sem H.264 no WebRTC (TV Box com WebView antiga): o vídeo vem pelo DataChannel
 * "video" e toca num <video> comum, pelo decodificador do aparelho. O áudio continua no WebRTC.
 */
let player: MsePlayer | null = null;

function createPc(): RTCPeerConnection {
  closePc();
  // unified-plan: WebViews antigas (Chrome < 72) usam outro formato de SDP por padrão
  const p = new RTCPeerConnection({ iceServers, sdpSemantics: 'unified-plan' } as RTCConfiguration);
  if (VIDEO_MODE === 'mse') {
    const dc = p.createDataChannel('video', { ordered: true });
    dc.binaryType = 'arraybuffer';
    const pl = new MsePlayer(video, () => {
      if (dc.readyState === 'open') dc.send('key');
    });
    player = pl;
    dc.onmessage = (m) => {
      if (m.data instanceof ArrayBuffer) pl.push(m.data);
    };
  }
  p.ontrack = (ev) => {
    setPlayoutCushion(ev.receiver);
    if (ev.track.kind === 'video') {
      if (VIDEO_MODE === 'mse') return;
      video.srcObject = new MediaStream([ev.track]);
      void video.play().catch(() => {});
    } else if (ev.transceiver.mid) {
      addAudioTrack(ev.transceiver.mid, ev.track);
    }
  };
  p.onicecandidate = (ev) => wsSend({ type: 'ice', candidate: ev.candidate ? ev.candidate.toJSON() : null });
  p.ondatachannel = (ev) => {
    const dc = ev.channel;
    if (dc.label !== 'control') return;
    controlDc = dc;
    dc.onmessage = (m) => {
      const c = parseMessage(ControlMessageSchema, String(m.data));
      if (!c) return;
      if (c.type === 'paused') setState('paused');
      else if (c.type === 'away') setState('away');
      else if (c.type === 'back' || c.type === 'resumed') setState('live');
      else if (c.type === 'ending') {
        closeAll();
        setState('ended');
      } else if (c.type === 'tracks') onTracksInfo(c.tracks);
    };
  };
  p.onconnectionstatechange = () => {
    if (pc !== p || TERMINAL.includes(state)) return;
    const s = p.connectionState;
    if (s === 'connected') {
      clearTimeout(failTimer);
      if (state === 'unstable' || state === 'reconnecting') setState('live');
    } else if (s === 'disconnected') {
      if (state === 'live') setState('unstable');
    } else if (s === 'failed') {
      setState('reconnecting', 'A conexão de vídeo caiu. Aguardando o transmissor reconectar.');
      clearTimeout(failTimer);
      const sock = ws;
      // se a sinalização já caiu (ou já foi trocada), a própria reconexão traz a oferta nova
      failTimer = window.setTimeout(() => {
        if (pc === p && ws === sock) sock?.close();
      }, PC_FAILED_REJOIN_MS);
    }
  };
  pc = p;
  startStats();
  return p;
}

/**
 * Pede Opus estéreo na resposta SDP: o Chrome monta o decodificador de áudio pela própria
 * resposta e, sem stereo=1, toca em mono. Só isso tem efeito aqui: o repetidor (werift, sem
 * estimador de banda) só repassa os pacotes como chegam, sem recodificar, então taxa inicial
 * de vídeo ou taxa do Opus na resposta não mudam nada.
 */
function tuneAnswer(sdp: string): string {
  return sdp.replace(/a=fmtp:(\d+) (.*useinbandfec=1.*)/g, (line, pt: string, params: string) =>
    /stereo=1/.test(params) ? line : `a=fmtp:${pt} ${params};stereo=1`,
  );
}

async function answerOffer(p: RTCPeerConnection, sdp: string) {
  await p.setRemoteDescription({ type: 'offer', sdp });
  if (VIDEO_MODE === 'mse') {
    // recusa o vídeo por RTP (vem pelo DataChannel): o transmissor não manda em dobro
    for (const t of p.getTransceivers ? p.getTransceivers() : []) {
      if (t.receiver.track && t.receiver.track.kind === 'video') {
        try {
          t.direction = 'inactive';
        } catch {
          /* navegador antigo */
        }
      }
    }
  }
  const answer = await p.createAnswer();
  await p.setLocalDescription({ type: 'answer', sdp: tuneAnswer(answer.sdp ?? '') });
  wsSend({ type: 'answer', sdp: p.localDescription!.sdp });
}

async function handleOffer(sdp: string) {
  const fresh = expectFreshOffer || !pc;
  expectFreshOffer = false;
  if (fresh) clearAudioTracks();
  const p = fresh ? createPc() : pc!;
  try {
    await answerOffer(p, sdp);
  } catch (e) {
    if (fresh) throw e;
    // oferta de uma nova sessão do transmissor: recomeça a conexão
    clearAudioTracks();
    await answerOffer(createPc(), sdp);
  }
}

video.addEventListener('playing', () => {
  everLive = true;
  if (state !== 'paused' && state !== 'away' && !TERMINAL.includes(state)) setState('live');
});

function closePc() {
  clearTimeout(failTimer);
  pc?.close();
  pc = null;
  player?.destroy();
  player = null;
}
function closeAll() {
  clearTimeout(reconnectTimer);
  closePc();
  const s = ws;
  ws = null;
  s?.close();
  if (video.srcObject) video.srcObject = null;
  clearAudioTracks();
  syncMute();
}

/* ---------------- Estatísticas ---------------- */

/**
 * Colchão de reprodução (ms), igual no vídeo e no áudio para não perder a sincronia.
 * Com 1 s de folga, um pacote perdido na internet pode ser pedido de novo várias vezes e um
 * quadro-chave grande (150–280 KB, ~0,5 s para chegar num 4G de 3–4 Mbps) chega antes da hora
 * de mostrar: a imagem não congela. Com 0,15 s só dava tempo de um pedido, e no 4G engasgava.
 * Custa 1 s de atraso (quem está na mesma call do Discord ouve a voz antes de ver a jogada).
 * O repetidor guarda 3 s do que enviou para atender esses pedidos (retransmissionHistory).
 */
const PLAYOUT_CUSHION_MS = 1000;
function setPlayoutCushion(receiver: RTCRtpReceiver) {
  try {
    if ('jitterBufferTarget' in receiver) (receiver as RTCRtpReceiver & { jitterBufferTarget: number | null }).jitterBufferTarget = PLAYOUT_CUSHION_MS;
  } catch {
    /* navegador antigo: segue com o buffer automático */
  }
}

let statsTimer: number | undefined;
let lastSample: StatsSample | null = null;

/* ---------------- Relatório de reprodução (vai para o log de quem transmite) ---------------- */

/**
 * O transmissor só sabe o que enviou; isto conta o que apareceu aqui: quadros decodificados e
 * mostrados, travadas, quadros jogados fora, o colchão e o quanto o intervalo entre quadros varia.
 * São contadores acumulados (o app calcula a diferença); nada pessoal, só números.
 */
const PLAYBACK_REPORT_EVERY = 5; // a cada 5 leituras de 1 s
let controlDc: RTCDataChannel | null = null;
let statsTicks = 0;
let presentedFrames = -1;

/**
 * Tempo total (ms) com a aba oculta/minimizada. Oculta, o navegador não desenha o vídeo: o
 * "mostrado" fica em 0 e, ao voltar, os quadros acumulados entram de uma vez (dava 100–700 FPS).
 * Com isto o app sabe quais relatórios pegaram a aba oculta e não os conta como FPS mostrado.
 */
let hiddenMs = 0;
let hiddenSince = document.hidden ? performance.now() : -1;
document.addEventListener('visibilitychange', () => {
  const now = performance.now();
  if (document.hidden) {
    if (hiddenSince < 0) hiddenSince = now;
  } else if (hiddenSince >= 0) {
    hiddenMs += now - hiddenSince;
    hiddenSince = -1;
  }
});
const hiddenTotalMs = () => Math.round(hiddenMs + (hiddenSince >= 0 ? performance.now() - hiddenSince : 0));

/** App da TV Box (marca no user agent): sem barra nem painel na tela, então não mede nada. */
const TV_APP = /CSTransmissaoTV\//.test(navigator.userAgent);
// estilos do modo TV ficam no viewer.css (o CSP da página bloqueia <style> injetado pelo app)
if (TV_APP) document.documentElement.classList.add('tv');

(function watchPresented() {
  if (TV_APP) return; // a TV não manda relatório: não gasta um callback por quadro à toa
  type Meta = { presentedFrames: number };
  const v = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: Meta) => void) => number };
  if (typeof v.requestVideoFrameCallback !== 'function') return;
  const loop = (_now: number, meta: Meta) => {
    presentedFrames = meta.presentedFrames;
    v.requestVideoFrameCallback!(loop);
  };
  v.requestVideoFrameCallback(loop);
})();

function reportPlayback(rep: RTCStatsReport) {
  const dc = controlDc;
  if (!dc || dc.readyState !== 'open') return;
  let s: any;
  rep.forEach((x: any) => {
    if (x.type === 'inbound-rtp' && (x.kind === 'video' || x.mediaType === 'video')) s = x;
  });
  if (!s) return;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : -1);
  try {
    dc.send(
      JSON.stringify({
        type: 'playback',
        t: Math.round(performance.now()),
        dec: n(s.framesDecoded),
        drop: n(s.framesDropped),
        frz: n(s.freezeCount),
        frzS: n(s.totalFreezesDuration),
        jbd: n(s.jitterBufferDelay),
        jbe: n(s.jitterBufferEmittedCount),
        ifd: n(s.totalInterFrameDelay),
        ifd2: n(s.totalSquaredInterFrameDelay),
        pres: presentedFrames,
        hid: hiddenTotalMs(),
      }),
    );
  } catch {
    /* canal fechando */
  }
}

function startStats() {
  stopStats();
  if (TV_APP) return; // TV Box fraca: poupa o getStats() a cada segundo
  lastSample = null;
  statsTicks = 0;
  statsTimer = window.setInterval(async () => {
    if (!pc) return;
    const rep = await pc.getStats();
    if (++statsTicks % PLAYBACK_REPORT_EVERY === 0) reportPlayback(rep);
    const s = sampleVideoStats(rep, 'in', lastSample);
    if (!s) return;
    lastSample = s;
    qualityEl.textContent = state === 'live' || state === 'unstable' ? formatQuality(s) : '';
    const rows: Array<[string, string]> = [
      ['Resolução', s.width ? `${s.width}×${s.height}` : '—'],
      ['FPS', String(s.fps)],
      ['Taxa', `${(s.bitrateKbps / 1000).toFixed(1)} Mbps`],
      ['Perda', `${s.lossPercent}%`],
      ['RTT', s.rttMs === null ? '—' : `${s.rttMs} ms`],
      ['Conexão', s.connection === 'relay' ? 'Retransmitida' : s.connection === 'direct' ? 'Direta' : '—'],
    ];
    statsBox.replaceChildren(
      ...rows.flatMap(([k, v]) => {
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        return [dt, dd];
      }),
    );
  }, 1000);
}
function stopStats() {
  clearInterval(statsTimer);
}

retryBtn.onclick = () => {
  reconnectAttempt = 0;
  reconnectStartedAt = 0;
  setState('connecting');
  connect();
};

/* ---------------- Início ---------------- */

syncMute();
if (!ROOM_ID_RE.test(roomId)) setState('invalid');
else if (VIDEO_MODE === 'none') setState('unsupported');
else connect();

// usado pelo app da TV (MainActivity lê getState()) e pelos testes e2e/smoke: não remover
(window as any).__viewer = {
  getState: () => state,
  tracks: () => [...audioTracks.values()].map((t) => ({ mid: t.mid, name: t.name, active: t.active, muted: t.el.muted })),
  viewers: () => (viewersBadge.hidden ? null : Number(viewersText.textContent)),
  videoMode: () => VIDEO_MODE,
};
