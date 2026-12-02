import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';

export type TunnelProvider = 'cloudflare-quick' | 'cloudflare-named' | 'lan' | 'none';

export type TunnelConfig =
  | { provider: 'cloudflare-quick'; cloudflaredPath: string; argsPrefix?: string[] }
  | { provider: 'cloudflare-named'; cloudflaredPath: string; token: string; hostname: string; argsPrefix?: string[] }
  | { provider: 'lan' }
  | { provider: 'none' };

export interface Tunnel {
  readonly provider: TunnelProvider;
  readonly publicUrl: string;
  /** false quando o túnel subiu mas o /healthz público ainda não respondeu. */
  readonly verified: boolean;
  /** PID do cloudflared (quando houver). */
  readonly pid?: number;
  onDown(cb: (reason: string) => void): void;
  stop(): Promise<void>;
}

export interface StartOptions {
  timeoutMs?: number;
  /** Tempo máximo extra tentando /healthz pela URL pública. 0 desliga. */
  healthCheckMs?: number;
  /** Arquivo onde o PID do cloudflared é gravado (para limpar órfãos após crash). */
  pidFile?: string;
  /** Chamado assim que a URL pública é conhecida (antes da checagem de saúde). */
  onUrl?: (url: string) => void;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const REGISTERED_RE = /Registered tunnel connection|Connection [0-9a-f-]+ registered/i;

export class TunnelError extends Error {
  constructor(
    public code: 'SPAWN_FAILED' | 'TIMEOUT' | 'EXITED' | 'NO_LAN_IP',
    message: string,
  ) {
    super(message);
  }
}

/** IPv4 privado da máquina (para o modo LAN). */
export function getLanIp(): string | null {
  const candidates: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) candidates.push(ni.address);
    }
  }
  const isPrivate = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  return candidates.find(isPrivate) ?? candidates[0] ?? null;
}

export async function startTunnel(cfg: TunnelConfig, localPort: number, opts: StartOptions = {}): Promise<Tunnel> {
  const log = opts.log ?? (() => {});
  if (cfg.provider === 'none') {
    return staticTunnel('none', `http://127.0.0.1:${localPort}`);
  }
  if (cfg.provider === 'lan') {
    const ip = getLanIp();
    if (!ip) throw new TunnelError('NO_LAN_IP', 'Nenhum endereço de rede local encontrado.');
    return staticTunnel('lan', `http://${ip}:${localPort}`);
  }

  const timeoutMs = opts.timeoutMs ?? 30_000;
  const prefix = cfg.argsPrefix ?? [];
  const args =
    cfg.provider === 'cloudflare-quick'
      ? [...prefix, 'tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${localPort}`]
      : [...prefix, 'tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${localPort}`];
  const env = { ...process.env };
  if (cfg.provider === 'cloudflare-named') env.TUNNEL_TOKEN = cfg.token; // fora da linha de comando

  let child: ChildProcess;
  try {
    child = spawn(cfg.cloudflaredPath, args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new TunnelError('SPAWN_FAILED', `Não foi possível iniciar o cloudflared: ${(e as Error).message}`);
  }
  if (opts.pidFile && child.pid) await writeFile(opts.pidFile, String(child.pid)).catch(() => {});

  const downCbs: Array<(r: string) => void> = [];
  let stopping = false;
  let exited = false;
  const exitPromise = new Promise<void>((resolve) =>
    child.once('exit', (code) => {
      exited = true;
      if (opts.pidFile) void rm(opts.pidFile, { force: true });
      if (!stopping) downCbs.forEach((cb) => cb(`cloudflared saiu (código ${code})`));
      resolve();
    }),
  );

  const stop = async () => {
    stopping = true;
    if (!exited) {
      child.kill();
      await Promise.race([exitPromise, delay(3000)]);
      if (!exited && child.pid) await killPid(child.pid);
    }
  };

  let publicUrl: string | null = cfg.provider === 'cloudflare-named' ? `https://${cfg.hostname}` : null;
  let registered = false;
  /** Últimas linhas do cloudflared, para o log quando ele fecha sozinho. */
  const tail: string[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new TunnelError('TIMEOUT', 'O túnel demorou demais para abrir.')),
        timeoutMs,
      );
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString();
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          tail.push(line.trim().slice(0, 300));
          if (tail.length > 8) tail.shift();
          if (!publicUrl) {
            const m = QUICK_URL_RE.exec(line);
            if (m) publicUrl = m[0];
          }
          if (REGISTERED_RE.test(line)) registered = true;
          if (publicUrl && registered) {
            clearTimeout(timer);
            resolve();
          }
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('error', (e) => {
        clearTimeout(timer);
        reject(new TunnelError('SPAWN_FAILED', `Não foi possível iniciar o cloudflared: ${e.message}`));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (!(publicUrl && registered)) log('cloudflared-exited', { code, last: tail.filter(Boolean) });
        const rateLimited = tail.some((l) => /status 429|too many requests/i.test(l));
        reject(
          new TunnelError(
            'EXITED',
            rateLimited
              ? 'O Cloudflare recusou criar um link novo agora (muitas tentativas seguidas). Espere uns 10 minutos e tente de novo.'
              : `O cloudflared fechou antes de abrir o túnel (código ${code}).`,
          ),
        );
      });
    });
  } catch (e) {
    await stop();
    throw e;
  }

  const url = publicUrl as unknown as string;
  log('tunnel-registered', { provider: cfg.provider });
  opts.onUrl?.(url);
  const verified = await waitHealthy(url, opts.healthCheckMs ?? 15_000, () => exited);
  if (exited) {
    await stop();
    throw new TunnelError('EXITED', 'O cloudflared fechou logo depois de abrir o túnel.');
  }
  if (!verified) log('tunnel-healthcheck-pending');

  return {
    provider: cfg.provider,
    publicUrl: url,
    verified,
    pid: child.pid,
    onDown: (cb) => downCbs.push(cb),
    stop,
  };
}

function staticTunnel(provider: TunnelProvider, publicUrl: string): Tunnel {
  return { provider, publicUrl, verified: true, onDown: () => {}, stop: async () => {} };
}

async function waitHealthy(url: string, maxMs: number, aborted: () => boolean = () => false): Promise<boolean> {
  if (maxMs <= 0) return false;
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline && !aborted()) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch(`${url}/healthz`, { signal: ctrl.signal, cache: 'no-store' });
      clearTimeout(t);
      if (res.ok) return true;
    } catch {
      /* DNS ainda propagando */
    }
    await delay(1000);
  }
  return false;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function killPid(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve());
    else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* já saiu */
      }
      resolve();
    }
  });
}

/**
 * Mata um cloudflared que ficou órfão de uma execução anterior (crash do app).
 * Só mata se o PID gravado ainda pertence a um processo chamado cloudflared.
 */
export async function cleanupStaleTunnel(pidFile: string): Promise<boolean> {
  const raw = await readFile(pidFile, 'utf8').catch(() => null);
  if (!raw) return false;
  await rm(pidFile, { force: true });
  if (process.platform !== 'win32') return false;
  let killed = false;
  // o arquivo pode ter vários PIDs (um por linha)
  for (const part of raw.split(/\s+/)) {
    const pid = Number(part);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = await new Promise<string>((resolve) =>
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], (_e, out) => resolve(String(out ?? ''))),
    );
    if (!/cloudflared/i.test(name)) continue;
    await killPid(pid);
    killed = true;
  }
  return killed;
}
