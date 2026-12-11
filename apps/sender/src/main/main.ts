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
  screen,
  shell,
} from 'electron';
import { constants as osConstants, cpus, freemem, release as osRelease, setPriority, totalmem } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { existsSync, writeFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { ControlMessageSchema, MAX_AUDIO_TRACKS, MAX_VIEWERS, parseMessage, VIDEO_PRESETS, type IceServer } from '@cs/protocol';
import { createSignalingServer, createTurnCredentials, type SignalingServer } from '@cs/signaling';
import { cleanupStaleTunnel, startTunnel, TunnelError, type Tunnel, type TunnelConfig } from '@cs/tunnel';
import type { AudioEvent, EncoderCounters, Result, SessionInfo, SourceInfo } from '../shared/api';
import { loadSecrets, loadSettings, saveSettings, SECRET_KEYS, view } from './settings';
import { AudioCapture, FocusWatcher } from './audio';
import { Relay } from './relay';
import { Logger } from './logger';

/* ---------------- Flags do Chromium (antes do ready) ---------------- */

// Captura via Windows Graphics Capture e sem limite de autoplay para o AudioContext.
app.commandLine.appendSwitch('enable-features', 'AllowWgcScreenCapturer,AllowWgcWindowCapturer,AllowWgcZeroHz');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// A transmissão continua com a janela minimizada.
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Janela do app coberta pelo jogo não é tratada como "em segundo plano" (sem perder prioridade).
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

/* ---------------- Memória do processo principal ---------------- */

/**
 * O repetidor (werift) cria muitos objetos de vida curta a cada pacote, e o V8 deixa a "área dos
 * novos" do processo principal crescer até ~40 MB. Com 2 MB ela fica em ~4 MB: medido transmitindo
 * 1080p50 para 2 espectadores, o app todo foi de ~640 para ~570 MB, com a mesma CPU e o mesmo FPS.
 * O V8 do processo principal só aceita isso na linha de comando, então o app instalado se reabre
 * uma vez, sozinho, com a opção (uma fração de segundo a mais para abrir).
 */
const MAIN_JS_FLAGS = '--max-semi-space-size=2';
const RELAUNCH_ENV = 'CSTP_REABERTO';
function relaunchWithJsFlags(): boolean {
  // versão portátil: o lançador apaga a pasta temporária quando o 1º processo sai, então não reabre
  const portable = !!process.env.PORTABLE_EXECUTABLE_DIR;
  if (!app.isPackaged || portable || process.env[RELAUNCH_ENV] || process.argv.some((a) => a.startsWith('--js-flags'))) return false;
  process.env[RELAUNCH_ENV] = '1'; // o processo novo herda: nunca reabre em loop
  app.relaunch({ args: [...process.argv.slice(1), `--js-flags=${MAIN_JS_FLAGS}`] });
  app.exit(0);
  return true;
}
// mesma identidade do atalho (barra de tarefas) antes e depois de reabrir
app.setAppUserModelId('local.cs-transmissao-privada');
/** Este processo vai embora (outra cópia já aberta, ou reabrindo com a opção acima). */
let leaving = false;
if (!app.requestSingleInstanceLock()) {
  leaving = true;
  app.quit();
} else leaving = relaunchWithJsFlags();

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

// Pasta por dia, um arquivo por abertura do app (ver logger.ts)
let logger: Logger | null = null;
function log(event: string, data?: Record<string, unknown>) {
  logger ??= new Logger(app.getPath('userData'), !app.isPackaged);
  // texto de erro (daqui, do repetidor ou da sinalização) pode trazer o link do túnel ou o código da sala
  if (typeof data?.message === 'string') data = { ...data, message: scrub(data.message) };
  // últimas linhas do cloudflared quando o túnel falha: podem trazer o link
  if (Array.isArray(data?.last)) data = { ...data, last: data.last.map((l) => scrub(String(l))) };
  logger.write(event, data);
}

/**
 * Texto de erro sem nada que dê acesso à transmissão: links viram <link> e códigos longos
 * (sala, token do túnel, senha do TURN) viram <código>. Palavras sem número nem "-"/"_"
 * (ex.: setRemoteDescription) ficam, para o erro continuar legível.
 */
function scrub(text: string): string {
  return text
    .replace(/\b(?:https?|wss?):\/\/[^\s'"<>]+/gi, '<link>')
    .replace(/[A-Za-z0-9_-]{20,}/g, (w) => (/[\d_-]/.test(w) ? '<código>' : w))
    .slice(0, 200);
}
/** Mensagem de um erro qualquer (Error, texto ou outro valor). */
const errText = (e: unknown) => String((e as Error)?.message ?? e);

/** Cabeçalho do arquivo de log: o PC e as configurações (sem segredos), para comparar máquinas. */
async function logAppStart() {
  const s = loadSettings();
  const gpus: Array<Record<string, unknown>> = [];
  try {
    const info: any = await app.getGPUInfo('complete');
    for (const g of info?.gpuDevice ?? []) {
      gpus.push({ nome: g.deviceString || undefined, fabricante: g.vendorId, driver: g.driverVersion, ativa: !!g.active });
    }
  } catch {
    /* sem informação da GPU */
  }
  log('app-start', {
    versao: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    windows: osRelease(),
    cpu: cpus()[0]?.model?.trim(),
    nucleos: cpus().length,
    ramGB: Math.round(totalmem() / 1024 ** 3),
    gpus,
    telas: screen.getAllDisplays().map((d) => ({
      px: `${Math.round(d.size.width * d.scaleFactor)}x${Math.round(d.size.height * d.scaleFactor)}`,
      escala: d.scaleFactor,
      hz: d.displayFrequency,
      principal: d.id === screen.getPrimaryDisplay().id,
    })),
    config: {
      preset: s.presetId,
      kbps: s.maxBitrateKbps,
      tunel: s.tunnelProvider,
      turn: s.turnMode,
      ocultarIp: s.forceRelay,
      soJogo: s.gameOnly,
      microfone: s.sendMic,
      audioJogo: s.sendGameAudio,
      audioDiscord: s.sendDiscordAudio,
    },
  });
}

/* ---------------- Medição de desempenho (linha "perf" a cada 10 s durante a transmissão) ---------------- */

const PERF_MS = 10_000;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
let perfTimer: NodeJS.Timeout | undefined;
let linkTimer: NodeJS.Timeout | undefined;
const PROC_NAMES: Record<string, string> = { Browser: 'principal', Tab: 'tela', GPU: 'gpu' };

/** Últimos contadores de captura/codificação vindos da janela do app, e os do relatório anterior. */
let encNow: EncoderCounters | null = null;
let encPrev: EncoderCounters | null = null;

/**
 * "Só o jogo": a janela ativa não é o jogo, então nada é codificado de propósito.
 * Marcado na linha "perf" e fora das médias do resumo (antes parecia captura travada).
 */
let foraDoJogo = false;
/** Esteve fora do jogo em algum momento do intervalo atual da linha "perf". */
let foraDoJogoNoIntervalo = false;

/** Valida o que vem do renderer (só números finitos e textos curtos). */
function parseEncoderCounters(raw: unknown): EncoderCounters | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const n = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : 0);
  const nn = (k: string) => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : null);
  const t = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).slice(0, 120) : '');
  return {
    sourceFrames: n('sourceFrames'),
    trackTotal: nn('trackTotal'),
    trackDiscarded: nn('trackDiscarded'),
    framesEncoded: n('framesEncoded'),
    framesSent: n('framesSent'),
    keyFramesEncoded: n('keyFramesEncoded'),
    hugeFramesSent: n('hugeFramesSent'),
    totalEncodeTime: n('totalEncodeTime'),
    bytesSent: n('bytesSent'),
    limitCpu: n('limitCpu'),
    limitBandwidth: n('limitBandwidth'),
    limitOther: n('limitOther'),
    limitReason: t('limitReason'),
    resolutionChanges: n('resolutionChanges'),
    width: n('width'),
    height: n('height'),
    targetKbps: n('targetKbps'),
    encoder: t('encoder'),
  };
}

/**
 * Onde o FPS se perde, do lado de quem transmite (por segundo, desde o relatório anterior):
 * captura gerou → captura entregou → codificador codificou → enviado ao repetidor.
 */
function encoderReport(dt: number): Record<string, unknown> | null {
  const c = encNow;
  if (!c) return null;
  const p = encPrev && encPrev.framesEncoded <= c.framesEncoded ? encPrev : null; // nova conexão zera os contadores
  encPrev = c;
  if (!p) return { primeiraLeitura: true, encoder: c.encoder };
  const d = (k: keyof EncoderCounters) => (c[k] as number) - (p[k] as number);
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const encoded = d('framesEncoded');
  const out: Record<string, unknown> = {
    capturaFps: c.trackTotal !== null && p.trackTotal !== null ? r1((c.trackTotal - p.trackTotal) / dt) : null,
    capturaDescartadosFps: c.trackDiscarded !== null && p.trackDiscarded !== null ? r1((c.trackDiscarded - p.trackDiscarded) / dt) : null,
    // a fonte zera a contagem quando a resolução da tela muda (ex.: o jogo fecha): sem número negativo
    entregueFps: d('sourceFrames') >= 0 ? r1(d('sourceFrames') / dt) : null,
    codificadoFps: r1(encoded / dt),
    enviadoFps: r1(d('framesSent') / dt),
    msPorQuadro: encoded ? r1((d('totalEncodeTime') * 1000) / encoded) : null,
    kbps: Math.round((d('bytesSent') * 8) / dt / 1000),
    alvoKbps: c.targetKbps,
    chaves: d('keyFramesEncoded'),
    enormes: d('hugeFramesSent'),
    // % do intervalo em que o codificador estava limitado por CPU / banda / outro
    limitado: { cpu: Math.round((d('limitCpu') / dt) * 100), banda: Math.round((d('limitBandwidth') / dt) * 100), outro: Math.round((d('limitOther') / dt) * 100), agora: c.limitReason },
    trocasResolucao: d('resolutionChanges'),
    res: `${c.width}x${c.height}`,
    encoder: c.encoder,
  };
  return out;
}

function startPerf(r: Relay) {
  stopPerf();
  encNow = null;
  encPrev = null;
  let lastAt = Date.now();
  let sysPrev = cpuTimes();
  const fpsAlvo = VIDEO_PRESETS[loadSettings().presetId]?.fps ?? 30;
  foraDoJogo = false;
  foraDoJogoNoIntervalo = false;
  summary = { inicio: Date.now(), fpsAlvo, n: 0, foraDoJogo: 0, captura: 0, nCaptura: 0, codificado: 0, abaixo: 0, kbps: 0, cpuLimitado: 0, sistemaCpu: 0, sistemaMax: 0, atrasoMax: 0, espectadoresMax: 0, perdaMax: 0, chaves: 0 };
  app.getAppMetrics(); // a 1ª leitura de CPU sempre vem zerada
  loopDelay.reset();
  loopDelay.enable();
  log('perf-start', { nucleos: cpus().length, intervaloS: PERF_MS / 1000, fpsAlvo });
  // rede dos espectadores → janela do app, que ajusta a taxa (BitrateGovernor)
  linkTimer = setInterval(() => {
    if (relay !== r || !r.viewerCount) return;
    void r
      .linkStats()
      .then((s) => relay === r && win?.webContents.send('relay:links', s))
      .catch(() => {});
  }, 1000);
  perfTimer = setInterval(() => {
    // CPU em % de UM núcleo (100 = um núcleo inteiro), somada por tipo de processo
    const cpu: Record<string, number> = {};
    const ramKB: Record<string, number> = {};
    let appKB = 0;
    for (const m of app.getAppMetrics()) {
      const k = PROC_NAMES[m.type] ?? 'outros';
      cpu[k] = Math.round(((cpu[k] ?? 0) + m.cpu.percentCPUUsage) * 10) / 10;
      const kb = m.memory?.workingSetSize ?? 0;
      ramKB[k] = (ramKB[k] ?? 0) + kb;
      appKB += kb;
    }
    const ramMB = Object.fromEntries(Object.entries(ramKB).map(([k, kb]) => [k, Math.round(kb / 1024)]));
    // PC inteiro (jogo incluso): % de todos os núcleos ocupados e RAM livre
    const sysNow = cpuTimes();
    const sistemaCpu = sysNow.total > sysPrev.total ? Math.round(100 - ((sysNow.idle - sysPrev.idle) / (sysNow.total - sysPrev.total)) * 100) : null;
    sysPrev = sysNow;
    // ramAppMB: memória do próprio app (todos os processos); com o PC sem RAM livre, tudo engasga
    // ramMB: a mesma memória separada por processo (principal = repetidor, tela = janela do app)
    const pc = { cpuPct: sistemaCpu, ramLivreGB: Math.round((freemem() / 1024 ** 3) * 10) / 10, ramAppMB: Math.round(appKB / 1024), ramMB };
    // atraso do processo principal (onde o repetidor roda): alto = repasse engasgando
    const atrasoMs = { p99: Math.round(loopDelay.percentile(99) / 1e5) / 10, max: Math.round(loopDelay.max / 1e5) / 10 };
    loopDelay.reset();
    const now = Date.now();
    const app_ = encoderReport(Math.max(0.001, (now - lastAt) / 1000));
    lastAt = now;
    const fora = foraDoJogoNoIntervalo;
    foraDoJogoNoIntervalo = foraDoJogo;
    void r
      .perfReport()
      .then((rep) => {
        if (relay !== r) return;
        log('perf', { pc, cpu, atrasoMs, app: app_, ...(fora ? { foraDoJogo: true } : {}), ...rep });
        addToSummary(pc.cpuPct, atrasoMs.max, app_, rep, fora);
      })
      .catch(() => {});
  }, PERF_MS);
}

/** Soma dos tempos de todos os núcleos (para a CPU do PC inteiro). Barato: lê contadores do sistema. */
function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of cpus()) {
    idle += c.times.idle;
    total += c.times.idle + c.times.user + c.times.sys + c.times.irq + c.times.nice;
  }
  return { idle, total };
}

/** Acumulado da transmissão, para o resumo no fim (uma linha só para comparar sessões). */
let summary: {
  inicio: number;
  fpsAlvo: number;
  n: number;
  /** Intervalos (parte ou todo) fora do jogo: não entram nas médias de FPS/taxa. */
  foraDoJogo: number;
  captura: number;
  nCaptura: number;
  codificado: number;
  abaixo: number;
  kbps: number;
  cpuLimitado: number;
  sistemaCpu: number;
  sistemaMax: number;
  atrasoMax: number;
  espectadoresMax: number;
  perdaMax: number;
  chaves: number;
} | null = null;

function addToSummary(sistemaCpu: number | null, atrasoMax: number, a: Record<string, unknown> | null, rep: Record<string, unknown>, fora = false) {
  const s = summary;
  if (!s || !a || typeof a.codificadoFps !== 'number') return; // primeira leitura ou sem vídeo
  s.atrasoMax = Math.max(s.atrasoMax, atrasoMax);
  const viewers = (rep.espectadores as Array<Record<string, unknown>>) ?? [];
  s.espectadoresMax = Math.max(s.espectadoresMax, viewers.length);
  if (fora) {
    s.foraDoJogo++; // codificador parado de propósito: não conta como FPS baixo
    return;
  }
  s.n++;
  if (typeof a.capturaFps === 'number') {
    s.captura += a.capturaFps;
    s.nCaptura++;
  }
  s.codificado += a.codificadoFps;
  if (a.codificadoFps < s.fpsAlvo * 0.85) s.abaixo++;
  s.kbps += Number(a.kbps) || 0;
  s.cpuLimitado += Number((a.limitado as any)?.cpu) || 0;
  s.chaves += Number(a.chaves) || 0;
  if (sistemaCpu !== null) {
    s.sistemaCpu += sistemaCpu;
    s.sistemaMax = Math.max(s.sistemaMax, sistemaCpu);
  }
  for (const v of viewers) if (typeof v.perdaPct === 'number') s.perdaMax = Math.max(s.perdaMax, v.perdaPct);
}

function stopPerf() {
  clearInterval(perfTimer);
  perfTimer = undefined;
  clearInterval(linkTimer);
  linkTimer = undefined;
  loopDelay.disable();
  const s = summary;
  summary = null;
  if (!s) return;
  const avg = (v: number, n: number) => (n ? Math.round((v / n) * 10) / 10 : null);
  log('resumo-transmissao', {
    minutos: Math.round((Date.now() - s.inicio) / 6000) / 10,
    fpsAlvo: s.fpsAlvo,
    capturaFpsMedio: avg(s.captura, s.nCaptura),
    codificadoFpsMedio: avg(s.codificado, s.n),
    // % dos intervalos de 10 s com FPS codificado abaixo de 85% do alvo
    tempoComFpsBaixoPct: s.n ? Math.round((s.abaixo / s.n) * 100) : null,
    // % dos intervalos com "Só o jogo" segurando o vídeo (janela ativa não era o jogo)
    tempoForaDoJogoPct: s.n + s.foraDoJogo ? Math.round((s.foraDoJogo / (s.n + s.foraDoJogo)) * 100) : null,
    kbpsMedio: avg(s.kbps, s.n),
    codificadorLimitadoPorCpuPct: avg(s.cpuLimitado, s.n),
    cpuDoPcMedia: avg(s.sistemaCpu, s.n),
    cpuDoPcMax: s.sistemaMax,
    atrasoPrincipalMaxMs: s.atrasoMax,
    espectadoresMax: s.espectadoresMax,
    perdaMaxPct: s.perdaMax,
    quadrosChave: s.chaves,
  });
}

process.on('uncaughtException', (e) => log('uncaught', { message: errText(e) }));
process.on('unhandledRejection', (e) => log('unhandled-rejection', { message: errText(e) }));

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

/* ---------------- Túnel e ICE ---------------- */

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
  const room = currentRoomId;
  if (!room) return; // sem transmissão: sobe de novo só no próximo início
  const gen = infraGen;
  // a sessão pode ter acabado enquanto o túnel reabria: aí não há o que avisar
  const sameSession = () => infra === inf && currentRoomId === room;
  try {
    inf.tunnel = await openTunnel(tunnelConfig(), inf, gen);
    if (sameSession()) win?.webContents.send('tunnel:event', { type: 'changed', viewerUrl: `${inf.tunnel.publicUrl}${currentPath}` });
  } catch (e) {
    if (e instanceof Cancelled) return;
    if (sameSession()) win?.webContents.send('tunnel:event', { type: 'failed', message: (e as Error).message });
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
    .then(() => {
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
      // só em desenvolvimento: simula perda na rede dos espectadores (testar o controle de taxa)
      testViewerLossPct: app.isPackaged ? undefined : Number(process.env.DEV_VIEWER_LOSS) || undefined,
    });
    relay = r;
    startPerf(r);
    unsubHost = sig.onHostMessage((m) => {
      if (m.type === 'peer-joined') void r.addViewer(m.viewerId).catch((e) => log('viewer-add-error', { message: errText(e) }));
      else if (m.type === 'peer-left') r.removeViewer(m.viewerId);
      else if (m.type === 'answer') void r.onAnswer(m.viewerId, m.sdp);
      else if (m.type === 'ice') void r.onIce(m.viewerId, m.candidate);
      else if (m.type === 'room-closed') {
        win?.webContents.send('signal:message', m);
        if (relay === r) void endSession();
      }
    });
    const { roomId, path: roomPath } = sig.createRoom(() => currentIce, { maxViewers: MAX_VIEWERS });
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
  // primeiro para de receber a sinalização: nada chega ao repetidor enquanto ele fecha
  unsubHost?.();
  unsubHost = null;
  await r?.close().catch(() => {});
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

/* ---------------- Prioridades (o jogo vem primeiro, a transmissão não engasga) ---------------- */

/**
 * Processos por onde cada quadro passa: ACIMA do normal. Juntos usam ~2% de UM núcleo, então
 * não tiram nada que o jogo sinta; mas, se perdem a vez para o CS2, o quadro atrasa e o
 * espectador vê engasgo:
 *
 * - GPU: captura da janela + codificador da placa. No Windows a prioridade do processo também
 *   pesa na fila da placa de vídeo; "abaixo do normal" fazia a captura cair para ~14–22 FPS.
 * - principal: o repetidor, que copia cada pacote de vídeo/áudio para cada espectador.
 * - janela do app: o envio WebRTC (fila de envio, ritmo dos pacotes) e o áudio do jogo.
 * - serviços de rede, áudio e captura do Chromium (os pacotes UDP saem pelo de rede).
 *
 * O resto (túnel, que só leva a sinalização, e serviços ociosos): abaixo do normal.
 * Os helpers de áudio são colocados acima do normal ao iniciar (ver AudioCapture.start).
 */
const CRITICAL_SERVICE_RE = /network|audio|video_capture/i;
let priorityLogged = '';
function setPriorities() {
  const { PRIORITY_BELOW_NORMAL: below, PRIORITY_ABOVE_NORMAL: above } = osConstants.priority;
  const want = new Map<number, number>([[process.pid, above]]);
  const high: string[] = [];
  const low: string[] = [];
  for (const m of app.getAppMetrics()) {
    const critical =
      m.type === 'Browser' || m.type === 'GPU' || m.type === 'Tab' || (m.type === 'Utility' && CRITICAL_SERVICE_RE.test(m.serviceName ?? ''));
    want.set(m.pid, critical ? above : below);
    (critical ? high : low).push(m.type === 'Utility' ? (m.serviceName ?? m.name ?? 'Utility').replace(/\.mojom\..*/, '') : m.type);
  }
  for (const t of liveTunnels) if (t.pid) want.set(t.pid, below);
  for (const [pid, prio] of want) {
    try {
      setPriority(pid, prio);
    } catch {
      /* processo já saiu */
    }
  }
  keepFineTimer([...want].filter(([, prio]) => prio === above).map(([pid]) => pid));
  // grava só quando o conjunto de processos muda (ex.: o serviço de áudio sobe ao ligar o som)
  const key = `${high.sort().join(',')}|${low.sort().join(',')}`;
  if (key !== priorityLogged) {
    priorityLogged = key;
    log('prioridades', { acimaDoNormal: high.join(', '), abaixoDoNormal: [...low, liveTunnels.size ? 'tunel' : ''].filter(Boolean).join(', ') });
  }
}
/**
 * Windows 11: com a janela do app coberta pelo jogo (ou minimizada), o Windows deixa de honrar o
 * relógio fino que o Chromium pede e a captura só acorda a cada 15,625 ms — 30 FPS pedidos viram
 * 21–26 (medido). O helper marca os processos críticos do app para sempre honrar o relógio e
 * não entrar em modo de eficiência (SetProcessInformation / ProcessPowerThrottling).
 * Cada PID uma vez só; o resultado vai para o log (`relogio-fino`).
 */
const fineTimerDone = new Set<number>();
function keepFineTimer(pids: number[]) {
  if (process.platform !== 'win32' || !existsSync(audioHelperPath)) return;
  const todo = pids.filter((p) => p > 0 && !fineTimerDone.has(p));
  if (!todo.length) return;
  todo.forEach((p) => fineTimerDone.add(p));
  execFile(audioHelperPath, ['--no-throttle', ...todo.map(String)], { windowsHide: true, timeout: 5000 }, (err, out) => {
    let res: Array<{ ok?: boolean }> = [];
    try {
      res = JSON.parse(String(out));
    } catch {
      /* helper antigo ou erro: fica sem */
    }
    const ok = res.filter((r) => r.ok === true).length;
    log('relogio-fino', { processos: todo.length, ok, ...(err ? { erro: scrub(errText(err)).slice(0, 120) } : {}) });
  });
}

/* ---------------- IPC ---------------- */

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
/** Eventos que a janela do app pode gravar no log. */
const RENDERER_EVENTS = new Set(['captura-iniciada', 'captura-mudou', 'captura-parada', 'captura-ritmo', 'codificador', 'codificador-adaptacao', 'taxa-rede', 'aviso', 'fora-do-jogo', 'no-jogo']);
/** Só um nível, chaves curtas, números/booleanos e textos curtos (nada de objetos arbitrários no log). */
function sanitizeLogData(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw).slice(0, 24)) {
    if (!/^[a-zA-Z]{1,32}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.round(v * 100) / 100;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.replace(/https?:\/\/\S+/g, '[link]').slice(0, 160);
  }
  return out;
}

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
    // valor inválido: usa a taxa do preset escolhido
    const preset = VIDEO_PRESETS[loadSettings().presetId];
    const clamp = (v: unknown, d: number) => Math.min(30000, Math.max(500, Math.round(Number(v) || d)));
    return relay.connectUpstream(sdp, clamp(targetKbps, preset.bitrateKbps), clamp(maxKbps, preset.maxBitrateKbps));
  });
  // Botão "Logs": abre a pasta com o arquivo desta abertura do app já selecionado
  handle('logs:open', () => {
    log('logs-aberto');
    logger ??= new Logger(app.getPath('userData'), !app.isPackaged);
    shell.showItemInFolder(logger.file);
  });
  // Eventos da janela do app (captura, codificador, avisos): só nomes conhecidos e valores simples
  ipcMain.on('log:event', (e, event: unknown, data: unknown) => {
    if (!trusted(e) || typeof event !== 'string' || !RENDERER_EVENTS.has(event)) return;
    if (event === 'fora-do-jogo' || event === 'no-jogo') {
      foraDoJogo = event === 'fora-do-jogo';
      if (foraDoJogo) foraDoJogoNoIntervalo = true;
    }
    log(event, sanitizeLogData(data));
  });
  ipcMain.on('perf:encoder', (e, raw: unknown) => {
    if (!trusted(e) || !relay) return;
    const c = parseEncoderCounters(raw);
    if (c) encNow = c;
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
  handle('audio:find-app', async (_e, which: unknown) => {
    if (which !== 'game' && which !== 'discord') return null;
    const pid = await audioProbe.findApp(which);
    return pid ? `pid:${pid}` : null;
  });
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
  // sem faixa: para todas; faixa inválida: não para nada
  handle('audio:stop', (_e, slot: unknown) => {
    if (slot == null) stopAudio();
    else if (typeof slot === 'string' && AUDIO_SLOT_RE.test(slot)) stopAudio(slot);
  });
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
  if (leaving) return;
  void logAppStart().catch(() => {});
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
  setPriorities();
  warmUp();
  setInterval(setPriorities, 15_000);
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('before-quit', (e) => {
  // `leaving`: outra cópia já aberta ou reabrindo; este processo nem chegou a iniciar nada
  if (quitting || leaving) return;
  e.preventDefault();
  quitting = true;
  void endSession()
    .then(shutdownInfra)
    .then(() => {
      log('app-fechado');
      return logger?.close();
    })
    .finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());
