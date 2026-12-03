import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  CloseCode,
  MAX_MESSAGE_BYTES,
  MAX_VIEWERS,
  ROOM_SLUG_RE,
  ViewerToServerSchema,
  parseMessage,
  type HostToServer,
  type IceServer,
  type RoomClosedReason,
  type ServerToHost,
  type ServerToViewer,
} from '@cs/protocol';

export { createTurnCredentials } from './turn';

export interface SignalingOptions {
  /** Interface de escuta. Padrão 127.0.0.1 (só o próprio PC). */
  host?: string;
  /** 0 = porta livre aleatória. */
  port?: number;
  /** Pasta com o build da página do espectador (index.html + assets/). */
  viewerDir: string;
  /** Origins aceitos no upgrade do WebSocket (ex.: URL do túnel). */
  getAllowedOrigins: () => string[];
  roomTtlMs?: number;
  joinTimeoutMs?: number;
  heartbeatMs?: number;
  maxSockets?: number;
  joinAttemptsPerMinute?: number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export interface SignalingServer {
  readonly port: number;
  readonly localOrigin: string;
  /** Cria a sala. `slug` = nome fixo no link (ex.: "teamlibid"); sem ele, o id é aleatório. */
  createRoom(getIceServers: () => IceServer[], opts?: { slug?: string; maxViewers?: number }): { roomId: string; path: string };
  closeRoom(reason: RoomClosedReason): void;
  hasRoom(): boolean;
  viewerCount(): number;
  /** Mensagem do transmissor (in-process) para um espectador (por viewerId). */
  sendFromHost(msg: HostToServer): boolean;
  onHostMessage(cb: (msg: ServerToHost) => void): () => void;
  close(): Promise<void>;
}

export function randomId(bytes = 16): string {
  return randomBytes(bytes).toString('base64url');
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const HOST_RE = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;

/** Cabeçalhos de segurança. O connect-src só libera o WebSocket do próprio host (já validado). */
function securityHeaders(host?: string): Record<string, string> {
  const wsSrc = host && HOST_RE.test(host) ? ` wss://${host} ws://${host}` : '';
  return {
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'${wsSrc}; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), payment=()',
    'X-Robots-Tag': 'noindex, nofollow',
  };
}

interface Room {
  id: string;
  getIceServers: () => IceServer[];
  viewers: Map<string, { ws: WebSocket; resumeKey: string }>;
  maxViewers: number;
  ttlTimer: NodeJS.Timeout;
}

/** Trunca o roomId para logs (nunca registrar o id completo). */
const short = (id: string) => id.slice(0, 4);

export async function createSignalingServer(opts: SignalingOptions): Promise<SignalingServer> {
  const host = opts.host ?? '127.0.0.1';
  const roomTtlMs = opts.roomTtlMs ?? 6 * 60 * 60 * 1000;
  const joinTimeoutMs = opts.joinTimeoutMs ?? 5000;
  const heartbeatMs = opts.heartbeatMs ?? 5000;
  // espectadores + folga para reconexões e tentativas
  const maxSockets = opts.maxSockets ?? MAX_VIEWERS + 4;
  const joinLimit = opts.joinAttemptsPerMinute ?? 20;
  const log = opts.log ?? (() => {});

  let room: Room | null = null;
  const hostListeners = new Set<(m: ServerToHost) => void>();
  const joinAttempts: number[] = [];
  const emitHost = (m: ServerToHost) => hostListeners.forEach((cb) => cb(m));

  const send = (ws: WebSocket, msg: ServerToViewer) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const fail = (ws: WebSocket, code: ServerToViewer & { type: 'error' }, close: number) => {
    send(ws, code);
    ws.close(close, code.code);
  };

  /* ---------------- HTTP ---------------- */

  async function serveFile(res: ServerResponse, file: string, host: string, head: boolean) {
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        ...securityHeaders(host),
        'Content-Type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
        'Content-Length': String(body.length),
      });
      res.end(head ? undefined : body);
    } catch {
      plain(res, 404, 'Não encontrado');
    }
  }
  function plain(res: ServerResponse, status: number, text: string) {
    if (res.headersSent) return res.end();
    res.writeHead(status, { ...securityHeaders(), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(text);
  }

  /** Hosts aceitos (anti DNS rebinding): os das origens permitidas + o próprio 127.0.0.1/localhost. */
  function hostAllowed(hostHeader: string | undefined, localPort: number): boolean {
    if (!hostHeader) return false;
    const h = hostHeader.toLowerCase();
    if (h === `127.0.0.1:${localPort}` || h === `localhost:${localPort}`) return true;
    return opts.getAllowedOrigins().some((o) => {
      try {
        return new URL(o).host.toLowerCase() === h;
      } catch {
        return false;
      }
    });
  }

  const viewerRoot = path.resolve(opts.viewerDir);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') return plain(res, 405, 'Método não permitido');
      const url = new URL(req.url ?? '/', 'http://local');
      const p = url.pathname;
      // healthz é liberado sempre (usado para confirmar o túnel antes de sabermos o host público)
      if (p === '/healthz') return plain(res, 200, 'ok');
      const hostHeader = req.headers.host;
      if (!hostAllowed(hostHeader, port)) return plain(res, 421, 'Host não permitido');
      const head = method === 'HEAD';
      // /r/<qualquer coisa> serve sempre a mesma página; ela mostra "link inválido" se a sala não existir.
      if (/^\/r\/[A-Za-z0-9_-]{1,64}$/.test(p) || ROOM_SLUG_RE.test(p.slice(1))) {
        return void serveFile(res, path.join(viewerRoot, 'index.html'), hostHeader!, head);
      }
      if (p.startsWith('/assets/') || p === '/favicon.svg') {
        let decoded: string;
        try {
          decoded = decodeURIComponent(p);
        } catch {
          return plain(res, 400, 'Requisição inválida');
        }
        const file = path.resolve(viewerRoot, '.' + decoded);
        if (!file.startsWith(viewerRoot + path.sep)) return plain(res, 404, 'Não encontrado');
        return void serveFile(res, file, hostHeader!, head);
      }
      plain(res, 404, 'Não encontrado');
    } catch {
      plain(res, 400, 'Requisição inválida');
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.maxHeadersCount = 50;

  /* ---------------- WebSocket ---------------- */

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  server.on('upgrade', (req, socket: Socket, head) => {
    const reject = (status: number, text: string) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://local');
    } catch {
      return reject(400, 'Bad Request');
    }
    const origin = req.headers.origin ?? '';
    if (url.pathname !== '/ws') return reject(404, 'Not Found');
    if (!hostAllowed(req.headers.host, port)) return reject(421, 'Misdirected Request');
    if (!opts.getAllowedOrigins().includes(origin)) {
      log('ws-origin-rejected');
      return reject(403, 'Forbidden');
    }
    if (wss.clients.size >= maxSockets) return reject(503, 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  const alive = new WeakMap<WebSocket, boolean>();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, heartbeatMs);

  wss.on('connection', (ws) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    let myId: string | null = null;
    const joinTimer = setTimeout(() => {
      if (!myId) ws.close(CloseCode.JOIN_TIMEOUT, 'join timeout');
    }, joinTimeoutMs);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return ws.close(CloseCode.BAD_MESSAGE, 'binary');
      const msg = parseMessage(ViewerToServerSchema, data.toString());
      if (!msg) return fail(ws, { type: 'error', code: 'BAD_MESSAGE' }, CloseCode.BAD_MESSAGE);

      if (msg.type === 'join') {
        if (myId) return fail(ws, { type: 'error', code: 'BAD_MESSAGE' }, CloseCode.BAD_MESSAGE);
        const now = Date.now();
        while (joinAttempts.length && now - joinAttempts[0]! > 60_000) joinAttempts.shift();
        joinAttempts.push(now);
        if (joinAttempts.length > joinLimit) {
          log('join-rate-limited');
          return fail(ws, { type: 'error', code: 'RATE_LIMITED' }, CloseCode.RATE_LIMITED);
        }
        if (!room || msg.roomId !== room.id) {
          return fail(ws, { type: 'error', code: 'ROOM_NOT_FOUND' }, CloseCode.ROOM_NOT_FOUND);
        }
        // Reconexão do mesmo espectador (mesma resumeKey): assume a vaga dele.
        let resumedId: string | null = null;
        if (msg.resumeKey) {
          for (const [id, v] of room.viewers) {
            if (v.resumeKey === msg.resumeKey) resumedId = id;
          }
        }
        if (resumedId) {
          const old = room.viewers.get(resumedId)!;
          room.viewers.delete(resumedId); // evita peer-left ao fechar o socket antigo
          old.ws.close(CloseCode.REPLACED, 'replaced');
        } else if (room.viewers.size >= room.maxViewers) {
          return fail(ws, { type: 'error', code: 'ROOM_FULL' }, CloseCode.ROOM_FULL);
        }
        clearTimeout(joinTimer);
        myId = resumedId ?? randomId(8);
        const resumeKey = resumedId && msg.resumeKey ? msg.resumeKey : randomId(24);
        room.viewers.set(myId, { ws, resumeKey });
        send(ws, { type: 'joined', iceServers: room.getIceServers(), resumeKey, viewerId: myId });
        log('viewer-joined', { room: short(room.id), resumed: !!resumedId, viewers: room.viewers.size });
        emitHost({ type: 'peer-joined', viewerId: myId, resumed: !!resumedId });
        broadcastCount();
        return;
      }

      if (!myId || !room || room.viewers.get(myId)?.ws !== ws) {
        return fail(ws, { type: 'error', code: 'BAD_MESSAGE' }, CloseCode.BAD_MESSAGE);
      }
      if (msg.type === 'answer') emitHost({ type: 'answer', viewerId: myId, sdp: msg.sdp });
      else if (msg.type === 'ice') emitHost({ type: 'ice', viewerId: myId, candidate: msg.candidate });
    });

    ws.on('close', () => {
      clearTimeout(joinTimer);
      if (myId && room?.viewers.get(myId)?.ws === ws) {
        room.viewers.delete(myId);
        log('viewer-left', { room: short(room.id), viewers: room.viewers.size });
        emitHost({ type: 'peer-left', viewerId: myId });
        broadcastCount();
      }
    });
    ws.on('error', () => ws.terminate());
  });

  /** Envia a todos os espectadores quantas pessoas estão assistindo. */
  function broadcastCount() {
    if (!room) return;
    const msg: ServerToViewer = { type: 'viewers', count: room.viewers.size, max: room.maxViewers };
    for (const v of room.viewers.values()) send(v.ws, msg);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  log('signaling-listening', { host, port });

  function closeRoom(reason: RoomClosedReason) {
    if (!room) return;
    const r = room;
    room = null;
    clearTimeout(r.ttlTimer);
    for (const v of r.viewers.values()) {
      send(v.ws, { type: 'room-closed', reason });
      v.ws.close(CloseCode.ROOM_CLOSED, reason);
    }
    r.viewers.clear();
    log('room-closed', { room: short(r.id), reason });
    emitHost({ type: 'room-closed', reason });
  }

  return {
    port,
    localOrigin: `http://127.0.0.1:${port}`,
    createRoom(getIceServers, roomOpts = {}) {
      closeRoom('ended');
      const slug = roomOpts.slug && ROOM_SLUG_RE.test(roomOpts.slug) ? roomOpts.slug : null;
      const id = slug ?? randomId(16);
      room = {
        id,
        getIceServers,
        viewers: new Map(),
        maxViewers: Math.min(MAX_VIEWERS, Math.max(1, roomOpts.maxViewers ?? MAX_VIEWERS)),
        ttlTimer: setTimeout(() => closeRoom('expired'), roomTtlMs),
      };
      log('room-created', { room: short(id), named: !!slug });
      return { roomId: id, path: slug ? `/${slug}` : `/r/${id}` };
    },
    closeRoom,
    hasRoom: () => room !== null,
    viewerCount: () => room?.viewers.size ?? 0,
    sendFromHost(msg) {
      const ws = room?.viewers.get(msg.viewerId)?.ws;
      if (!ws) return false;
      if (msg.type === 'offer') send(ws, { type: 'offer', sdp: msg.sdp });
      else send(ws, { type: 'ice', candidate: msg.candidate });
      return true;
    },
    onHostMessage(cb) {
      hostListeners.add(cb);
      return () => hostListeners.delete(cb);
    },
    async close() {
      closeRoom('ended');
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      // fecha as conexões HTTP abertas junto, senão uma requisição em andamento segura o fim
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await done;
    },
  };
}
