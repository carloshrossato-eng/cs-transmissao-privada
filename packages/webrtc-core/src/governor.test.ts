import { describe, expect, it } from 'vitest';
import { BitrateGovernor, WARMUP_MS } from './governor';

const ok = (id = 'a', rttMs = 40) => ({ id, lossPct: 0, rttMs });
const lossy = (lossPct: number, id = 'a') => ({ id, lossPct, rttMs: 40 });
/** Governador com os espectadores já fora do período de entrada (t = 0 em diante conta). */
const make = (kbps: number, ids = ['a']) => {
  const g = new BitrateGovernor(kbps);
  g.update(-WARMUP_MS, ids.map((id) => ({ id, lossPct: null, rttMs: null })), 0);
  return g;
};

describe('BitrateGovernor', () => {
  it('rede limpa: fica na taxa escolhida', () => {
    const g = make(10000);
    for (let t = 0; t < 30_000; t += 1000) expect(g.update(t, [ok()], 9000)).toBeNull();
    expect(g.capKbps).toBe(10000);
  });

  it('uma leitura ruim isolada não muda nada', () => {
    const g = make(10000);
    expect(g.update(0, [lossy(30)], 9000)).toBeNull();
    expect(g.update(1000, [ok()], 9000)).toBeNull();
    expect(g.update(2000, [lossy(30)], 9000)).toBeNull();
    expect(g.capKbps).toBe(10000);
  });

  it('perda alta repetida: reduz a partir do que realmente sai, com intervalo entre reduções', () => {
    const g = make(10000);
    expect(g.update(0, [lossy(12)], 8000)).toBeNull();
    expect(g.update(1000, [lossy(12)], 8000)).toMatchObject({ capKbps: 6000, reason: 'perda' });
    // logo em seguida não reduz de novo (espera o efeito)
    expect(g.update(2000, [lossy(12)], 6000)).toBeNull();
    expect(g.update(3000, [lossy(12)], 6000)?.capKbps).toBe(4500);
  });

  it('fila crescendo (modem cheio) também reduz, mesmo sem perda', () => {
    const g = make(10000);
    for (let t = 0; t < 5000; t += 1000) g.update(t, [ok('a', 30)], 10000);
    expect(g.update(5000, [ok('a', 250)], 10000)).toBeNull();
    expect(g.update(6000, [ok('a', 260)], 10000)).toMatchObject({ capKbps: 7500, reason: 'fila' });
  });

  it('nunca desce do piso (30% da taxa, no mínimo 1500)', () => {
    const g = make(5000);
    for (let t = 0; t < 60_000; t += 1000) g.update(t, [lossy(30)], 10000);
    expect(g.capKbps).toBe(1500);
  });

  it('volta aos poucos quando a rede limpa', () => {
    const g = make(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    expect(g.capKbps).toBe(7500);
    // 10 s limpos antes de subir
    for (let t = 2000; t < 12_000; t += 1000) expect(g.update(t, [ok()], 7500)).toBeNull();
    expect(g.update(12_000, [ok()], 7500)).toMatchObject({ reason: 'recuperando', capKbps: 8350 });
    for (let t = 13_000; t < 60_000; t += 1000) g.update(t, [ok()], 9000);
    expect(g.capKbps).toBe(10000);
  });

  it('perda não recuperada pequena (entre 1% e 3%) segura onde está, sem subir nem descer', () => {
    const g = make(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    for (let t = 2000; t < 40_000; t += 1000) expect(g.update(t, [lossy(2)], 7500)).toBeNull();
    expect(g.capKbps).toBe(7500);
  });

  it('o pior espectador manda (vídeo é um só para todos); TV Box com fila cheia conta', () => {
    const g = make(8000, ['a', 'tv']);
    const tv = { id: 'tv', lossPct: null, rttMs: null, backlog: true };
    g.update(0, [ok('a'), tv], 8000);
    expect(g.update(1000, [ok('a'), tv], 8000)?.capKbps).toBe(6000);
  });

  it('perda logo depois de entrar não conta (primeiro relatório costuma vir torto)', () => {
    const g = new BitrateGovernor(10000);
    for (let t = 0; t < WARMUP_MS; t += 1000) expect(g.update(t, [lossy(80)], 10000)).toBeNull();
    expect(g.capKbps).toBe(10000);
  });

  it('relatório repetido (espectador parou de responder) não vira várias leituras ruins', () => {
    const g = make(10000);
    const r = (reports: number, lossPct: number) => ({ id: 'a', lossPct, rttMs: 40, reports });
    expect(g.update(0, [r(1, 80)], 10000)).toBeNull();
    for (let t = 1000; t < 10_000; t += 1000) expect(g.update(t, [r(1, 80)], 10000)).toBeNull();
    expect(g.capKbps).toBe(10000);
    // relatórios novos e ruins de verdade: reduz
    g.update(10_000, [r(2, 30)], 10000);
    expect(g.update(11_000, [r(3, 30)], 10000)?.capKbps).toBe(7500);
  });

  it('Wi-Fi perdendo um pouco mas o reenvio cobrindo (sem fila): não baixa a taxa', () => {
    // visto em partida: 5–10% reenviados, fila de 2–9 ms, quase nada perdido de vez
    const g = make(16000);
    const wifi = (retxPct: number) => ({ id: 'a', lossPct: 0.2, retxPct, rttMs: 5 });
    for (let t = 0; t < 60_000; t += 1000) expect(g.update(t, [wifi(t % 3000 ? 6 : 10)], 15000)).toBeNull();
    expect(g.capKbps).toBe(16000);
  });

  it('reenvio demais (rede muito ruim) baixa a taxa mesmo com o reenvio dando conta', () => {
    const g = make(16000);
    const bad = { id: 'a', lossPct: 0, retxPct: 25, rttMs: 5 };
    g.update(0, [bad], 16000);
    expect(g.update(1000, [bad], 16000)).toMatchObject({ reason: 'perda', capKbps: 12000, retxPct: 25 });
  });

  it('reenvio entre 10% e 20% segura a taxa (não volta a subir)', () => {
    const g = make(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    expect(g.capKbps).toBe(7500);
    for (let t = 2000; t < 40_000; t += 1000) expect(g.update(t, [{ id: 'a', lossPct: 0, retxPct: 12, rttMs: 40 }], 7500)).toBeNull();
    expect(g.capKbps).toBe(7500);
  });

  it('troca de preset recomeça na nova taxa', () => {
    const g = make(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    g.setCeiling(16000);
    expect(g.capKbps).toBe(16000);
  });
});
