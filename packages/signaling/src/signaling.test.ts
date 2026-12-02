import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { CloseCode, type ServerToHost } from '@cs/protocol';
import { createSignalingServer, createTurnCredentials, randomId, type SignalingServer } from './index';

let viewerDir: string;
beforeAll(() => {
  viewerDir = mkdtempSync(path.join(os.tmpdir(), 'viewer-'));
  writeFileSync(path.join(viewerDir, 'index.html'), '<!doctype html><title>viewer</title>');
  mkdirSync(path.join(viewerDir, 'assets'));
  writeFileSync(path.join(viewerDir, 'assets', 'app.js'), 'console.log(1)');
});

let srv: SignalingServer | null = null;
afterEach(async () => {
  await srv?.close();
  srv = null;
});

async function start(extra: Partial<Parameters<typeof createSignalingServer>[0]> = {}) {
  srv = await createSignalingServer({
    viewerDir,
    getAllowedOrigins: () => [srv ? srv.localOrigin : ''],
    heartbeatMs: 60_000,
    ...extra,
  });
  return srv;
}

interface Client {
  ws: WebSocket;
  msgs: any[];
  closed: Promise<number>;
  next(type: string): Promise<any>;
}
function connect(s: SignalingServer, origin = s.localOrigin): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`, { headers: { Origin: origin } });
    const msgs: any[] = [];
    const waiters: Array<{ type: string; resolve: (m: any) => void }> = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      msgs.push(m);
      const i = waiters.findIndex((w) => w.type === m.type);
      if (i >= 0) waiters.splice(i, 1)[0]!.resolve(m);
    });
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
    ws.on('open', () =>
      resolve({
        ws,
        msgs,
        closed,
        next: (type) =>
          new Promise((r) => {
            const found = msgs.find((m) => m.type === type);
            if (found) return r(found);
            waiters.push({ type, resolve: r });
          }),
      }),
    );
    ws.on('error', reject);
    ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

function hostEvents(s: SignalingServer) {
  const events: ServerToHost[] = [];
  s.onHostMessage((m) => events.push(m));
  return events;
}
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

describe('IDs', () => {
  it('têm 22 caracteres base64url e são únicos', () => {
    const set = new Set<string>();
    for (let i = 0; i < 100_000; i++) {
      const id = randomId(16);
      expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
      set.add(id);
    }
    expect(set.size).toBe(100_000);
  });
});

describe('HTTP', () => {
  it('serve viewer, healthz, assets e 404', async () => {
    const s = await start();
    const base = s.localOrigin;
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const page = await fetch(`${base}/r/AAAAAAAAAAAAAAAAAAAAAA`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect((await fetch(`${base}/assets/app.js`)).status).toBe(200);
    expect((await fetch(`${base}/assets/..%2F..%2Fsecret`)).status).toBe(404);
    expect((await fetch(`${base}/api/rooms`)).status).toBe(404);
    expect((await fetch(`${base}/`)).status).toBe(404);
  });

  it('recusa Host desconhecido (DNS rebinding) e URL malformada', async () => {
    const s = await start();
    const http = await import('node:http');
    const get = (p: string, host: string) =>
      new Promise<number>((resolve) =>
        http.get({ host: '127.0.0.1', port: s.port, path: p, headers: { Host: host } }, (r) => {
          r.resume();
          resolve(r.statusCode ?? 0);
        }),
      );
    expect(await get('/r/AAAAAAAAAAAAAAAAAAAAAA', 'evil.example')).toBe(421);
    expect(await get('/healthz', 'evil.example')).toBe(200);
    expect(await get('/assets/%E0%A4%A', `127.0.0.1:${s.port}`)).toBe(400);
    const page = await fetch(`${s.localOrigin}/r/AAAAAAAAAAAAAAAAAAAAAA`);
    expect(page.headers.get('content-security-policy')).toContain(`wss://127.0.0.1:${s.port}`);
    expect(page.headers.get('content-security-policy')).not.toMatch(/connect-src[^;]*\bwss: /);
  });

  it('escuta só em 127.0.0.1 por padrão', async () => {
    const s = await start();
    expect(s.localOrigin).toBe(`http://127.0.0.1:${s.port}`);
  });
});

describe('WebSocket', () => {
  it('fluxo completo: join, offer/answer/ice, encerramento', async () => {
    const s = await start();
    const events = hostEvents(s);
    const { roomId } = s.createRoom(() => [{ urls: 'stun:x' }]);
    const v = await connect(s);
    v.ws.send(JSON.stringify({ type: 'join', roomId }));
    const joined = await v.next('joined');
    expect(joined.iceServers).toEqual([{ urls: 'stun:x' }]);
    const viewerId = joined.viewerId;
    expect(viewerId).toMatch(/^[A-Za-z0-9_-]{8,16}$/);
    expect(await v.next('viewers')).toEqual({ type: 'viewers', count: 1, max: 5 });
    await tick();
    expect(events).toContainEqual({ type: 'peer-joined', viewerId, resumed: false });

    expect(s.sendFromHost({ type: 'offer', viewerId, sdp: 'v=0' })).toBe(true);
    expect(s.sendFromHost({ type: 'offer', viewerId: 'naoexiste1', sdp: 'v=0' })).toBe(false);
    expect((await v.next('offer')).sdp).toBe('v=0');
    v.ws.send(JSON.stringify({ type: 'answer', sdp: 'v=0 a' }));
    v.ws.send(JSON.stringify({ type: 'ice', candidate: null }));
    await tick();
    expect(events).toContainEqual({ type: 'answer', viewerId, sdp: 'v=0 a' });
    expect(events).toContainEqual({ type: 'ice', viewerId, candidate: null });

    s.closeRoom('ended');
    expect((await v.next('room-closed')).reason).toBe('ended');
    expect(await v.closed).toBe(CloseCode.ROOM_CLOSED);
    expect(s.hasRoom()).toBe(false);

    // link antigo não funciona mais
    const v2 = await connect(s);
    v2.ws.send(JSON.stringify({ type: 'join', roomId }));
    expect((await v2.next('error')).code).toBe('ROOM_NOT_FOUND');
    expect(await v2.closed).toBe(CloseCode.ROOM_NOT_FOUND);
  });

  it('aceita até 5 espectadores, conta todos e recusa o sexto', async () => {
    const s = await start();
    const events = hostEvents(s);
    const { roomId } = s.createRoom(() => []);
    const vs: Client[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await connect(s);
      c.ws.send(JSON.stringify({ type: 'join', roomId }));
      await c.next('joined');
      vs.push(c);
    }
    expect(s.viewerCount()).toBe(5);
    await tick();
    expect(vs[0]!.msgs.filter((m) => m.type === 'viewers').at(-1)).toEqual({ type: 'viewers', count: 5, max: 5 });
    expect(new Set(events.filter((e) => e.type === 'peer-joined').map((e: any) => e.viewerId)).size).toBe(5);
    const extra = await connect(s);
    extra.ws.send(JSON.stringify({ type: 'join', roomId }));
    expect((await extra.next('error')).code).toBe('ROOM_FULL');
    expect(await extra.closed).toBe(CloseCode.ROOM_FULL);
    // um sai: os outros recebem a contagem nova
    vs[4]!.ws.close();
    await tick(150);
    expect(vs[0]!.msgs.filter((m) => m.type === 'viewers').at(-1)).toEqual({ type: 'viewers', count: 4, max: 5 });
  });

  it('limite configurável por sala', async () => {
    const s = await start();
    const { roomId } = s.createRoom(() => [], { maxViewers: 1 });
    const a = await connect(s);
    a.ws.send(JSON.stringify({ type: 'join', roomId }));
    await a.next('joined');
    const b = await connect(s);
    b.ws.send(JSON.stringify({ type: 'join', roomId }));
    expect((await b.next('error')).code).toBe('ROOM_FULL');
  });

  it('sala com nome fixo (teamlibid)', async () => {
    const s = await start();
    const r = s.createRoom(() => [], { slug: 'teamlibid' });
    expect(r).toEqual({ roomId: 'teamlibid', path: '/teamlibid' });
    expect((await fetch(`${s.localOrigin}/teamlibid`)).status).toBe(200);
    const a = await connect(s);
    a.ws.send(JSON.stringify({ type: 'join', roomId: 'teamlibid' }));
    await a.next('joined');
    // nome inválido vira id aleatório
    expect(s.createRoom(() => [], { slug: 'Nome Inválido!' }).path).toMatch(/^\/r\/[A-Za-z0-9_-]{22}$/);
  });

  it('o mesmo espectador pode reconectar com resumeKey', async () => {
    const s = await start();
    const events = hostEvents(s);
    const { roomId } = s.createRoom(() => []);
    const a = await connect(s);
    a.ws.send(JSON.stringify({ type: 'join', roomId }));
    const { resumeKey, viewerId } = await a.next('joined');
    const b = await connect(s);
    b.ws.send(JSON.stringify({ type: 'join', roomId, resumeKey }));
    expect((await b.next('joined')).viewerId).toBe(viewerId);
    expect(await a.closed).toBe(CloseCode.REPLACED);
    await tick();
    expect(events.filter((e) => e.type === 'peer-left')).toHaveLength(0);
    expect(events).toContainEqual({ type: 'peer-joined', viewerId, resumed: true });
    expect(s.viewerCount()).toBe(1);
  });

  it('peer-left quando o espectador sai', async () => {
    const s = await start();
    const events = hostEvents(s);
    const { roomId } = s.createRoom(() => []);
    const a = await connect(s);
    a.ws.send(JSON.stringify({ type: 'join', roomId }));
    const { viewerId } = await a.next('joined');
    a.ws.close();
    await tick(100);
    expect(events).toContainEqual({ type: 'peer-left', viewerId });
  });

  it('mensagem malformada fecha com 4400', async () => {
    const s = await start();
    const a = await connect(s);
    a.ws.send('{isso não é json');
    expect(await a.closed).toBe(CloseCode.BAD_MESSAGE);
  });

  it('mensagem antes do join é rejeitada', async () => {
    const s = await start();
    s.createRoom(() => []);
    const a = await connect(s);
    a.ws.send(JSON.stringify({ type: 'answer', sdp: 'x' }));
    expect(await a.closed).toBe(CloseCode.BAD_MESSAGE);
  });

  it('origin não permitido é recusado', async () => {
    const s = await start();
    await expect(connect(s, 'https://evil.example')).rejects.toThrow(/403/);
  });

  it('sem join no prazo, fecha', async () => {
    const s = await start({ joinTimeoutMs: 100 });
    const a = await connect(s);
    expect(await a.closed).toBe(CloseCode.JOIN_TIMEOUT);
  });

  it('limita tentativas de join', async () => {
    const s = await start({ joinAttemptsPerMinute: 3 });
    s.createRoom(() => []);
    const codes: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await connect(s);
      c.ws.send(JSON.stringify({ type: 'join', roomId: 'BBBBBBBBBBBBBBBBBBBBBB' }));
      codes.push((await c.next('error')).code);
      await c.closed;
    }
    expect(codes).toEqual(['ROOM_NOT_FOUND', 'ROOM_NOT_FOUND', 'ROOM_NOT_FOUND', 'RATE_LIMITED']);
  });

  it('limita conexões simultâneas', async () => {
    const s = await start({ maxSockets: 2 });
    await connect(s);
    await connect(s);
    await expect(connect(s)).rejects.toThrow(/503/);
  });

  it('sala expira', async () => {
    const s = await start({ roomTtlMs: 100 });
    const events = hostEvents(s);
    s.createRoom(() => []);
    await tick(200);
    expect(s.hasRoom()).toBe(false);
    expect(events).toContainEqual({ type: 'room-closed', reason: 'expired' });
  });
});

describe('TURN', () => {
  it('gera credenciais HMAC compatíveis com coturn', () => {
    const servers = createTurnCredentials(
      ['stun:s'],
      { mode: 'hmac', urls: ['turn:t'], secret: 'segredo' },
      'abcd',
      3600,
      1_000_000_000,
    );
    expect(servers[0]).toEqual({ urls: ['stun:s'] });
    const user = `${1_000_000 + 3600}:abcd`;
    expect(servers[1]).toEqual({
      urls: ['turn:t'],
      username: user,
      credential: createHmac('sha1', 'segredo').update(user).digest('base64'),
    });
  });

  it('sem TURN devolve só STUN', () => {
    expect(createTurnCredentials(['stun:s'], { mode: 'off' }, 'x', 1)).toEqual([{ urls: ['stun:s'] }]);
  });
});
