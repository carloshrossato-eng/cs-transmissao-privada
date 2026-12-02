import { afterEach, describe, expect, it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startTunnel, getLanIp, TunnelError, type Tunnel } from './index';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-cloudflared.mjs');
const cfg = { provider: 'cloudflare-quick' as const, cloudflaredPath: process.execPath, argsPrefix: [fake] };

let t: Tunnel | null = null;
afterEach(async () => {
  await t?.stop();
  t = null;
  delete process.env.FAKE_MODE;
});

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('túnel cloudflare-quick (cloudflared falso)', () => {
  it('extrai a URL pública e grava/remove o PID', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'tun-'));
    const pidFile = path.join(dir, 'cf.pid');
    t = await startTunnel(cfg, 1234, { healthCheckMs: 0, pidFile });
    expect(t.publicUrl).toBe('https://fake-tunnel-abc.trycloudflare.com');
    expect(t.verified).toBe(false);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(isAlive(pid)).toBe(true);
    await t.stop();
    t = null;
    await new Promise((r) => setTimeout(r, 200));
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(pidFile)).toBe(false);
  });

  it('avisa a URL antes da checagem de saúde e expõe o PID', async () => {
    let early = '';
    t = await startTunnel(cfg, 1234, { healthCheckMs: 0, onUrl: (u) => (early = u) });
    expect(early).toBe('https://fake-tunnel-abc.trycloudflare.com');
    expect(t.pid).toBeGreaterThan(0);
  });

  it('falha se o cloudflared sai antes de abrir', async () => {
    process.env.FAKE_MODE = 'exit';
    await expect(startTunnel(cfg, 1, { healthCheckMs: 0 })).rejects.toMatchObject({ code: 'EXITED' });
  });

  it('falha por timeout', async () => {
    process.env.FAKE_MODE = 'silent';
    await expect(startTunnel(cfg, 1, { healthCheckMs: 0, timeoutMs: 300 })).rejects.toBeInstanceOf(TunnelError);
  });

  it('avisa quando o túnel cai', async () => {
    process.env.FAKE_MODE = 'die-later';
    t = await startTunnel(cfg, 1, { healthCheckMs: 0 });
    const reason = await new Promise<string>((r) => t!.onDown(r));
    expect(reason).toMatch(/cloudflared saiu/);
  });

  it('binário inexistente gera SPAWN_FAILED', async () => {
    await expect(
      startTunnel({ provider: 'cloudflare-quick', cloudflaredPath: 'Z:/nao/existe.exe' }, 1, { healthCheckMs: 0 }),
    ).rejects.toMatchObject({ code: 'SPAWN_FAILED' });
  });
});

describe('outros provedores', () => {
  it('none usa 127.0.0.1', async () => {
    t = await startTunnel({ provider: 'none' }, 5555);
    expect(t.publicUrl).toBe('http://127.0.0.1:5555');
  });
  it('lan usa IP local', async () => {
    if (!getLanIp()) return;
    t = await startTunnel({ provider: 'lan' }, 5555);
    expect(t.publicUrl).toMatch(/^http:\/\/\d+\.\d+\.\d+\.\d+:5555$/);
  });
});
