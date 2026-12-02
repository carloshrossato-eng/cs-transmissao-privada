import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  ipcMain,
  nativeImage,
  net,
  protocol,
  session,
  Tray,
  Menu,
} from 'electron';
import { constants as osConstants, cpus, setPriority } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { existsSync, appendFileSync, statSync, renameSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { ControlMessageSchema, MAX_AUDIO_TRACKS, MAX_VIEWERS, parseMessage, type IceServer } from '@cs/protocol';
import { createSignalingServer, createTurnCredentials, type SignalingServer } from '@cs/signaling';
import { cleanupStaleTunnel, startTunnel, TunnelError, type Tunnel, type TunnelConfig } from '@cs/tunnel';
import type { AudioEvent, Result, SessionInfo, SourceInfo } from '../shared/api';
import { loadSecrets, loadSettings, saveSettings, view } from './settings';
import { AudioCapture, FocusWatcher } from './audio';
import { Relay } from './relay';

/* ---------------- Flags do Chromium (antes do ready) ---------------- */

// Captura via Windows Graphics Capture e sem limite de autoplay para o AudioContext.
app.commandLine.appendSwitch('enable-features', 'AllowWgcScreenCapturer,AllowWgcWindowCapturer,AllowWgcZeroHz');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// A transmissão continua com a janela minimizada.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (!app.requestSingleInstanceLock()) app.quit();

/* ---------------- Caminhos ---------------- */

const appRoot = app.getAppPath();
const rendererDir = path.join(appRoot, 'dist/renderer');
const viewerDir = path.join(appRoot, 'dist/viewer');
const binDir = app.isPackaged ? path.join(process.resourcesPath, 'bin') : null;

function findCloudflared(): string {
  if (process.env.DEV_CLOUDFLARED_PATH) return process.env.DEV_CLOUDFLARED_PATH;
  const candidates = [
    binDir && path.join(binDir, 'cloudflared.exe'),
    path.join(appRoot, 'vendor/cloudflared.exe'),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
  ].filter(Boolean) as string[];
  const found = candidates.find((p) => existsSync(p));
  if (found) return found;
  try {
    return execFileSync('where', ['cloudflared'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim();
  } catch {
    return 'cloudflared';
  }
}
const audioHelperPath = binDir
  ? path.join(binDir, 'audio-helper.exe')
  : path.join(appRoot, 'apps/audio-helper/target/release/audio-helper.exe');

/* ---------------- Log local (sem dados sensíveis) ---------------- */

const logFile = () => path.join(app.getPath('userData'), 'app.log');
function log(event: string, data?: Record<string, unknown>) {
  const line = `${new Date().toISOString()} ${event}${data ? ' ' + JSON.stringify(data) : ''}\n`;
  try {
    const f = logFile();
    if (existsSync(f) && statSync(f).size > 1_000_000) renameSync(f, f + '.1');
    appendFileSync(f, line);
  } catch {
    /* ignora */
  }
  if (!app.isPackaged) process.stdout.write(line);
}
/* ---------------- Medição de desempenho (linha "perf" a cada 10 s durante a transmissão) ---------------- */

const PERF_MS = 10_000;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
let perfTimer: NodeJS.Timeout | undefined;
const PROC_NAMES: Record<string, string> = { Browser: 'principal', Tab: 'tela', GPU: 'gpu' };

function startPerf(r: Relay) {
  stopPerf();
  app.getAppMetrics(); // a 1ª leitura de CPU sempre vem zerada
  loopDelay.reset();
  loopDelay.enable();
  log('perf-start', { nucleos: cpus().length, intervaloS: PERF_MS / 1000 });
  perfTimer = setInterval(() => {
    // CPU em % de UM núcleo (100 = um núcleo inteiro), somada por tipo de processo
    const cpu: Record<string, number> = {};
    for (const m of app.getAppMetrics()) {
      const k = PROC_NAMES[m.type] ?? 'outros';
      cpu[k] = Math.round(((cpu[k] ?? 0) + m.cpu.percentCPUUsage) * 10) / 10;
    }
    // atraso do processo principal (onde o repetidor roda): alto = repasse engasgando
    const atrasoMs = { p99: Math.round(loopDelay.percentile(99) / 1e5) / 10, max: Math.round(loopDelay.max / 1e5) / 10 };
    loopDelay.reset();
    void r
      .perfReport()
      .then((rep) => {
        if (relay === r) log('perf', { cpu, atrasoMs, ...rep });
      })
      .catch(() => {});
  }, PERF_MS);
}

function stopPerf() {
  clearInterval(perfTimer);
  perfTimer = undefined;
  loopDelay.disable();
}

process.on('uncaughtException', (e) => log('uncaught', { message: e.message }));
process.on('unhandledRejection', (e) => log('unhandled-rejection', { message: String((e as Error)?.message ?? e) }));

/* ---------------- Estado ---------------- */

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let selectedSourceId: string | null = null;
let allowedOrigins: string[] = [];
let currentRoomId: string | null = null;
let quitting = false;
let currentIce: IceServer[] = [];
/** Uma captura (um helper) por faixa de áudio. */
const audioProbe = new AudioCapture(audioHelperPath, log);
const audioCaps = new Map<string, AudioCapture>();
const AUDIO_SLOT_RE = new RegExp(`^s[0-${MAX_AUDIO_TRACKS - 1}]$`);
function stopAudio(slot?: string) {
  for (const [k, c] of audioCaps) {
    if (slot && k !== slot) continue;
    c.stop();
    audioCaps.delete(k);
  }
}
let currentPath = '';
const focusWatcher = new FocusWatcher(audioHelperPath);
let relay: Relay | null = null;
const pidFile = () => path.join(app.getPath('userData'), 'cloudflared.pid');
const ROOM_TTL_S = 6 * 60 * 60;

/* ---------------- Sessão ---------------- */

function tunnelConfig(): TunnelConfig {
  const s = loadSettings();
  if (process.env.DEV_TUNNEL === 'none') return { provider: 'none' };
  if (process.env.DEV_TUNNEL === 'lan' || s.tunnelProvider === 'lan') return { provider: 'lan' };
  if (s.tunnelProvider === 'cloudflare-named') {
    const token = loadSecrets().namedToken;
    if (!token || !s.namedHostname) throw new Error('Configure o token e o endereço do túnel nomeado em Configurações → Rede.');
    return { provider: 'cloudflare-named', cloudflaredPath: findCloudflared(), token, hostname: s.namedHostname };
  }
  return { provider: 'cloudflare-quick', cloudflaredPath: findCloudflared() };
}

function buildIceServers(label: string): IceServer[] {
  const s = loadSettings();
  const sec = loadSecrets();
  const turn =
    s.turnMode === 'static'
      ? { mode: 'static' as const, urls: s.turnUrls, username: s.turnUsername, credential: sec.turnCredential }
      : s.turnMode === 'hmac'
        ? { mode: 'hmac' as const, urls: s.turnUrls, secret: sec.turnSecret }
        : { mode: 'off' as const };
  return createTurnCredentials(s.stunUrls, turn, label, ROOM_TTL_S);
}

/**
 * Todo túnel aberto fica registrado aqui até ser encerrado, para nunca sobrar
 * um cloudflared apontando para uma porta já fechada (o que gera "502 Bad Gateway").
 */
const liveTunnels = new Set<Tunnel>();
/** cloudflared iniciados que ainda estão abrindo o túnel. */
const startingPids = new Set<number>();
function savePids() {
  const pids = [...[...liveTunnels].map((t) => t.pid), ...startingPids].filter(Boolean);
  try {
    if (pids.length) writeFileSync(pidFile(), pids.join('\n'));
    else rmSync(pidFile(), { force: true });
  } catch {
    /* ignora */
  }
}
async function stopTunnel(t: Tunnel) {
  await t.stop().catch(() => {});
  liveTunnels.delete(t);
  savePids();
}

/** Incrementa a cada início/fim de sessão: um início "atrasado" percebe que foi cancelado. */
let sessionGen = 0;
class Cancelled extends Error {}

/* ---------------- Túnel pronto antes da sessão ---------------- */

/**
 * Sinalização + túnel ficam de pé entre as sessões: o cloudflared já sobe quando o app abre,
 * e "Iniciar sessão" só cria a sala (o link aparece na hora). Parado, o cloudflared quase não
 * gasta nada (memória e um "estou vivo" de vez em quando, em prioridade baixa). Depois de
 * 30 min sem transmitir, ele é fechado; no próximo início sobe de novo.
 * "Encerrar" invalida o link na hora: a sala (código secreto do link) deixa de existir.
 */
interface Infra {
  key: string;
  sig: SignalingServer;
  tunnel: Tunnel | null;
}
let infra: Infra | null = null;
let infraPromise: Promise<Infra> | null = null;
let infraPendingKey = '';
let infraGen = 0;
const WARM_IDLE_MS = 30 * 60_000;
/** Se o aquecimento falhar (ex.: Cloudflare recusou por muitas tentativas), tenta de novo depois. */
const WARM_RETRY_S = [15, 60, 120, 300, 600];
let warmFails = 0;
let warmRetryTimer: NodeJS.Timeout | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let unsubHost: (() => void) | null = null;

function infraKey(cfg: TunnelConfig): string {
  return cfg.provider === 'cloudflare-named' ? `named:${cfg.hostname}:${cfg.token}` : cfg.provider;
}
function currentInfraKey(): string {
  try {
    return infraKey(tunnelConfig());
  } catch {
    return '';
  }
}

async function ensureInfra(): Promise<Infra> {
  const cfg = tunnelConfig();
  const key = infraKey(cfg);
  if (infra && infra.key === key && infra.tunnel) return infra;
  if (infraPromise && infraPendingKey === key) return infraPromise;
  await shutdownInfra();
  const gen = ++infraGen;
  const p = (async () => {
    const sig = await createSignalingServer({
      host: cfg.provider === 'lan' ? '0.0.0.0' : '127.0.0.1',
      viewerDir,
      getAllowedOrigins: () => allowedOrigins,
      roomTtlMs: ROOM_TTL_S * 1000,
      log,
    });
    if (gen !== infraGen) {
      await sig.close().catch(() => {});
      throw new Cancelled();
    }
    const inf: Infra = { key, sig, tunnel: null };
    infra = inf;
    inf.tunnel = await openTunnel(cfg, inf, gen);
    return inf;
  })();
  infraPromise = p;
  infraPendingKey = key;
  try {
    return await p;
  } finally {
    if (infraPromise === p) {
      infraPromise = null;
      infraPendingKey = '';
    }
  }
}

async function openTunnel(cfg: TunnelConfig, inf: Infra, gen: number): Promise<Tunnel> {
  const port = inf.sig.port;
  // O host público precisa ser aceito JÁ durante a checagem de saúde do túnel.
  let pid = 0;
  let t: Tunnel;
  try {
    t = await startTunnel(cfg, port, {
      log,
      // o link aparece assim que o túnel registra; a checagem continua por trás
      verifyInBackground: true,
      healthCheckMs: 60_000,
      onSpawn: (p) => {
        pid = p;
        startingPids.add(p);
        savePids();
      },
      onUrl: (url) => {
        if (gen === infraGen) allowedOrigins = [new URL(url).origin, `http://127.0.0.1:${port}`];
      },
    });
  } finally {
    startingPids.delete(pid);
  }
  liveTunnels.add(t);
  savePids();
  if (gen !== infraGen) {
    await stopTunnel(t);
    throw new Cancelled();
  }
  allowedOrigins = [new URL(t.publicUrl).origin, `http://127.0.0.1:${port}`];
  void t.whenVerified.then((ok) => {
    // tira o aviso "pode levar alguns segundos" quando o link já abre de fora
    if (ok && infra === inf && inf.tunnel === t && currentRoomId) win?.webContents.send('tunnel:event', { type: 'verified' });
  });
  t.onDown((reason) => {
    liveTunnels.delete(t);
    savePids();
    void onTunnelDown(inf, t, reason);
  });
  return t;
}

async function onTunnelDown(inf: Infra, t: Tunnel, reason: string) {
  if (infra !== inf || inf.tunnel !== t) return;
  log('tunnel-down', { reason });
  inf.tunnel = null;
  if (!currentRoomId) return; // sem transmissão: sobe de novo só no próximo início
  const gen = infraGen;
  try {
    inf.tunnel = await openTunnel(tunnelConfig(), inf, gen);
    win?.webContents.send('tunnel:event', { type: 'changed', viewerUrl: `${inf.tunnel.publicUrl}${currentPath}` });
  } catch (e) {
    if (e instanceof Cancelled) return;
    win?.webContents.send('tunnel:event', { type: 'failed', message: (e as Error).message });
  }
}

async function shutdownInfra() {
  infraGen++;
  clearTimeout(idleTimer);
  const inf = infra;
  infra = null;
  infraPromise = null;
  infraPendingKey = '';
  allowedOrigins = [];
  // encerra TODOS os túneis vivos, não só o "atual"
  const tunnels = [...liveTunnels];
  // túnel ainda abrindo (ex.: fechou o app logo depois de abrir): encerra o cloudflared também
  for (const pid of startingPids) {
    try {
      process.kill(pid);
    } catch {
      /* já saiu */
    }
  }
  startingPids.clear();
  if (inf) await inf.sig.close().catch(() => {});
  await Promise.all(tunnels.map(stopTunnel));
  if (inf || tunnels.length) log('infra-stopped', { tunnels: tunnels.length });
}

/** Sobe o túnel do Cloudflare antes de alguém clicar em "Iniciar sessão". */
function warmUp() {
  clearTimeout(warmRetryTimer);
  if (quitting || currentRoomId) return;
  let cfg: TunnelConfig;
  try {
    cfg = tunnelConfig();
  } catch {
    return; // túnel nomeado sem configuração: espera o usuário
  }
  if (cfg.provider !== 'cloudflare-quick' && cfg.provider !== 'cloudflare-named') return; // LAN/local já são instantâneos
  const t0 = Date.now();
  ensureInfra()
    .then((inf) => {
      warmFails = 0;
      log('infra-warm', { ms: Date.now() - t0 });
      scheduleIdle();
    })
    .catch((e) => {
      if (e instanceof Cancelled) return;
      const code = (e as TunnelError).code ?? 'ERR';
      const wait = Math.max(WARM_RETRY_S[Math.min(warmFails, WARM_RETRY_S.length - 1)]!, code === 'RATE_LIMITED' ? 60 : 0);
      warmFails++;
      log('infra-warm-failed', { code, retryS: warmFails <= WARM_RETRY_S.length ? wait : null });
      if (warmFails <= WARM_RETRY_S.length) warmRetryTimer = setTimeout(warmUp, wait * 1000);
    });
}

function scheduleIdle() {
  clearTimeout(idleTimer);
  if (currentRoomId || !infra) return;
  idleTimer = setTimeout(() => {
    if (currentRoomId) return;
    log('infra-idle');
    void shutdownInfra();
  }, WARM_IDLE_MS);
}

/* ---------------- Sessão ---------------- */

async function startSession(): Promise<Result<SessionInfo>> {
  await endSession();
  const gen = ++sessionGen;
  clearTimeout(idleTimer);
  clearTimeout(warmRetryTimer);
  const check = () => {
    if (gen !== sessionGen) throw new Cancelled();
  };
  try {
    const t0 = Date.now();
    const inf = await ensureInfra();
    check();
    const sig = inf.sig;
    const tunnel = inf.tunnel!;
    // Repetidor: os espectadores conectam nele, não no navegador do app.
    const r = new Relay({
      getIceServers: () => currentIce,
      relayOnly: () => loadSettings().forceRelay && currentIce.some((s) => [s.urls].flat().some((u) => /^turns?:/i.test(u))),
      signal: (msg) => sig.sendFromHost(msg),
      onViewers: (list) => win?.webContents.send('relay:viewers', list),
      log,
    });
    relay = r;
    startPerf(r);
    unsubHost =sig.onHostMessage((m) => {
      if (m.type === 'peer-joined') void r.addViewer(m.viewerId).catch((e) => log('viewer-add-error', { message: String(e?.message ?? e) }));
      else if (m.type === 'peer-left') r.removeViewer(m.viewerId);
      else if (m.type === 'answer') void r.onAnswer(m.viewerId, m.sdp);
      else if (m.type === 'ice') void r.onIce(m.viewerId, m.candidate);
      else if (m.type === 'room-closed') {
        win?.webContents.send('signal:message', m);
        if (relay === r) void endSession();
      }
    });
    const { roomId, path: roomPath } = sig.createRoom(() => currentIce, {
      maxViewers: MAX_VIEWERS,
    });
    currentPath = roomPath;
    currentRoomId = roomId;
    currentIce = buildIceServers(roomId);
    log('session-started', { provider: tunnel.provider, verified: tunnel.verified, ms: Date.now() - t0 });
    // "só o jogo": avisa o renderer sempre que a janela ativa muda
    focusWatcher.start((f) => win?.webContents.send('focus:changed', f));
    return {
      ok: true,
      value: {
        viewerUrl: `${tunnel.publicUrl}${roomPath}`,
        maxViewers: MAX_VIEWERS,
        iceServers: currentIce,
        relayOnly: loadSettings().forceRelay && currentIce.some((s) => [s.urls].flat().some((u) => /^turns?:/i.test(u))),
        tunnelProvider: tunnel.provider,
        verified: tunnel.verified,
      },
    };
  } catch (e) {
    if (e instanceof Cancelled) {
      log('session-start-cancelled');
      return { ok: false, error: 'Início cancelado.' };
    }
    if (gen === sessionGen) {
      await endSession();
      await shutdownInfra(); // começa do zero na próxima tentativa
    }
    const err = e as Error;
    let msg = err.message;
    if (e instanceof TunnelError && e.code === 'SPAWN_FAILED')
      msg = 'Não encontrei o cloudflared. Reinstale o app ou veja o README.';
    else if (e instanceof TunnelError && e.code === 'TIMEOUT')
      msg = 'O túnel da Cloudflare não abriu a tempo. Verifique sua internet e tente de novo.';
    else if (e instanceof TunnelError && e.code === 'EXITED')
      msg = 'O cloudflared fechou ao abrir o túnel. Se existir um arquivo config.yml em %USERPROFILE%\\.cloudflared, renomeie-o e tente de novo.';
    log('session-start-failed', { code: (e as TunnelError).code ?? 'ERR' });
    return { ok: false, error: msg };
  }
}

/** Encerra a transmissão: o link da sala morre na hora; o túnel fica pronto para a próxima. */
async function endSession() {
  sessionGen++; // cancela qualquer início ainda em andamento
  const r = relay;
  relay = null;
  stopPerf();
  await r?.close().catch(() => {});
  unsubHost?.();
  unsubHost = null;
  const had = !!currentRoomId;
  if (had) infra?.sig.closeRoom('ended');
  currentRoomId = null;
  stopAudio();
  focusWatcher.stop();
  if (had) log('session-ended');
  scheduleIdle();
  if (had && !infra?.tunnel && !infraPromise) warmUp(); // túnel caiu durante a sessão: deixa outro pronto
}


/* ---------------- Fontes de captura ---------------- */

const GAME_RE = /counter-strike|cs2/i;
/** Janelas invisíveis/do sistema que não fazem sentido transmitir (overlays, barra de jogo, teclado...). */
const HIDDEN_SOURCES =
  /^(nvidia (geforce )?overlay|amd (software|radeon).*overlay|xbox game bar|game bar|discord overlay|steam overlay|program manager|experiência de entrada do windows|windows input experience|microsoft text input application|configurações|settings)$/i;

async function listSources(): Promise<SourceInfo[]> {
  const sources = await desktopCapturer.getSources({
    types: ['window', 'screen'],
    thumbnailSize: { width: 240, height: 135 },
    fetchWindowIcons: false,
  });
  const ownTitle = win?.getTitle();
  return sources
    .filter((s) => s.name !== ownTitle && !HIDDEN_SOURCES.test(s.name))
    .map((s) => ({
      id: s.id,
      name: s.name || (s.id.startsWith('screen') ? 'Tela' : 'Janela'),
      kind: s.id.startsWith('screen') ? ('screen' as const) : ('window' as const),
      thumbnail: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
      isGame: GAME_RE.test(s.name),
    }))
    .sort((a, b) => Number(b.isGame) - Number(a.isGame) || (a.kind === b.kind ? 0 : a.kind === 'window' ? -1 : 1));
}

/* ---------------- Janela ---------------- */

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0b0d10',
    title: 'CS Transmissão Privada',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(appRoot, 'dist/main/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  win.removeMenu();
  win.once('ready-to-show', () => win?.show());
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('render-process-gone', (_e, d) => {
    log('renderer-gone', { reason: d.reason });
    void endSession();
  });
  void win.loadURL('app://bundle/index.html');
  win.on('closed', () => {
    win = null;
  });
}

function setupTray() {
  const icon = (color: string) =>
    nativeImage.createFromDataURL(
      `data:image/svg+xml;base64,${Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6" fill="${color}"/></svg>`,
      ).toString('base64')}`,
    );
  try {
    tray = new Tray(icon('#6b7584'));
    tray.setToolTip('CS Transmissão Privada');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Mostrar', click: () => win?.show() },
        { label: 'Sair', click: () => app.quit() },
      ]),
    );
    ipcMain.on('capture:state', (e, on: boolean) => {
      if (!trusted(e)) return;
      tray?.setImage(icon(on ? '#ff3b47' : '#6b7584'));
      tray?.setToolTip(on ? 'CS Transmissão Privada — CAPTURANDO' : 'CS Transmissão Privada');
    });
  } catch {
    /* SVG em nativeImage pode não ser suportado: segue sem bandeja */
  }
}

/* ---------------- IPC ---------------- */

/* ---------------- Prioridade baixa (o jogo vem primeiro) ---------------- */

/**
 * Coloca todos os processos do app (e os helpers) em prioridade "abaixo do normal",
 * para o Windows sempre dar preferência ao CS2 quando a CPU apertar.
 */
function lowerPriority() {
  const below = osConstants.priority.PRIORITY_BELOW_NORMAL;
  const pids = new Set<number>([process.pid, ...app.getAppMetrics().map((m) => m.pid)]);
  for (const t of liveTunnels) if (t.pid) pids.add(t.pid);
  for (const pid of pids) {
    try {
      setPriority(pid, below);
    } catch {
      /* processo já saiu */
    }
  }
}
/** Só aceita IPC vindo da nossa página (app://bundle), no frame principal da nossa janela. */
function trusted(e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  const frame = e.senderFrame;
  const ok = !!win && e.sender === win.webContents && !!frame && frame === e.sender.mainFrame && frame.url.startsWith('app://bundle/');
  if (!ok) log('ipc-rejected');
  return ok;
}
type Handler = (e: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;
function handle(channel: string, fn: Handler) {
  ipcMain.handle(channel, (e, ...args) => {
    if (!trusted(e)) throw new Error('não autorizado');
    return fn(e, ...args);
  });
}
const SECRET_KEYS = ['namedToken', 'turnCredential', 'turnSecret'] as const;

function registerIpc() {
  handle('app:info', () => ({ version: app.getVersion(), audioSupported: audioProbe.available }));
  handle('sources:list', () => listSources());
  handle('sources:select', (_e, id: unknown) => {
    if (typeof id === 'string' && /^(window|screen):[\d:-]{1,40}$/.test(id)) selectedSourceId = id;
  });
  handle('session:start', () => startSession());
  handle('session:end', () => endSession());
  // Navegador do app → repetidor: uma única conexão (o vídeo é codificado uma vez)
  handle('relay:connect', async (_e, sdp: unknown, targetKbps: unknown, maxKbps: unknown) => {
    if (!relay) throw new Error('sem sessão');
    if (typeof sdp !== 'string' || sdp.length > 64 * 1024) throw new Error('oferta inválida');
    const clamp = (v: unknown, d: number) => Math.min(30000, Math.max(500, Math.round(Number(v) || d)));
    return relay.connectUpstream(sdp, clamp(targetKbps, 6000), clamp(maxKbps, 8000));
  });
  ipcMain.on('relay:control', (e, raw: unknown) => {
    if (!trusted(e)) return;
    const msg = parseMessage(ControlMessageSchema, raw);
    if (msg) relay?.control(msg);
  });
  ipcMain.on('relay:tracks', (e, raw: unknown) => {
    if (!trusted(e) || !Array.isArray(raw)) return;
    const list = raw
      .slice(0, MAX_AUDIO_TRACKS)
      .filter((t: any) => Number.isInteger(t?.index) && typeof t?.name === 'string' && typeof t?.active === 'boolean')
      .map((t: any) => ({ index: t.index as number, name: String(t.name).slice(0, 80), active: !!t.active }));
    relay?.setTracks(list);
  });
  handle('audio:windows', () => audioProbe.listWindows([process.pid]));
  handle('audio:start', async (e, slot: unknown, hwnd: unknown): Promise<Result<null>> => {
    if (!relay) return { ok: false, error: 'Inicie a sessão antes de ligar o áudio.' };
    if (typeof slot !== 'string' || !AUDIO_SLOT_RE.test(slot)) return { ok: false, error: 'Faixa inválida.' };
    stopAudio(slot);
    const cap = new AudioCapture(audioHelperPath, log);
    audioCaps.set(slot, cap);
    try {
      await cap.start(slot, String(hwnd), e.sender, (ev: AudioEvent) => win?.webContents.send('audio:event', ev));
      return { ok: true, value: null };
    } catch (err) {
      if (audioCaps.get(slot) === cap) stopAudio(slot);
      return { ok: false, error: (err as Error).message };
    }
  });
  handle('audio:stop', (_e, slot: unknown) => stopAudio(typeof slot === 'string' && AUDIO_SLOT_RE.test(slot) ? slot : undefined));
  handle('settings:get', () => view());
  handle('settings:save', (_e, s: unknown, secrets: unknown) => {
    const patch = s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
    const sec: Record<string, string> = {};
    if (secrets && typeof secrets === 'object') {
      for (const k of SECRET_KEYS) {
        const v = (secrets as Record<string, unknown>)[k];
        if (typeof v === 'string' && v.length <= 4096) sec[k] = v;
      }
    }
    const before = currentInfraKey();
    const saved = saveSettings(patch as any, sec);
    // mudou o túnel (ex.: rápido → nomeado): troca o que está pronto, se não estiver transmitindo
    if (!currentRoomId && currentInfraKey() !== before) void shutdownInfra().then(warmUp);
    return saved;
  });
  handle('clipboard:write', (_e, text: unknown) => {
    if (typeof text === 'string' && text.length <= 2048) clipboard.writeText(text);
  });
}

/* ---------------- Inicialização ---------------- */

app.whenReady().then(async () => {
  await cleanupStaleTunnel(pidFile()).then((killed) => killed && log('stale-tunnel-killed'));

  protocol.handle('app', (req) => {
    try {
      const { host, pathname } = new URL(req.url);
      if (host !== 'bundle') return new Response('Não encontrado', { status: 404 });
      const file = path.resolve(rendererDir, '.' + decodeURIComponent(pathname));
      if (!file.startsWith(rendererDir + path.sep)) return new Response('Não encontrado', { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    } catch {
      return new Response('Requisição inválida', { status: 400 });
    }
  });

  // Nega todas as permissões, exceto captura de tela (tratada abaixo).
  const allowed = new Set(['media', 'display-capture', 'clipboard-sanitized-write']);
  const ours = (wc: Electron.WebContents | null) => !!wc && wc === win?.webContents && wc.getURL().startsWith('app://bundle/');
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(ours(wc) && allowed.has(permission)));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => ours(wc) && allowed.has(permission));
  // nunca anexar webviews nem baixar arquivos
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
    contents.session.on('will-download', (ev) => ev.preventDefault());
  });
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_req, callback) => {
      const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 } });
      const src = sources.find((s) => s.id === selectedSourceId);
      if (!src) {
        log('capture-source-missing');
        // sem fonte: recusa
        (callback as (s: unknown) => void)({});
        return;
      }
      callback({ video: src });
    },
    { useSystemPicker: false },
  );

  registerIpc();
  createWindow();
  setupTray();
  lowerPriority();
  warmUp();
  setInterval(lowerPriority, 15_000);
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  void endSession()
    .then(shutdownInfra)
    .finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
