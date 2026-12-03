import { describe, expect, it } from 'vitest';
import { BitrateGovernor } from './governor';

const ok = (id = 'a', rttMs = 40) => ({ id, lossPct: 0, rttMs });
const lossy = (lossPct: number, id = 'a') => ({ id, lossPct, rttMs: 40 });

describe('BitrateGovernor', () => {
  it('rede limpa: fica na taxa escolhida', () => {
    const g = new BitrateGovernor(10000);
    for (let t = 0; t < 30_000; t += 1000) expect(g.update(t, [ok()], 9000)).toBeNull();
    expect(g.capKbps).toBe(10000);
  });

  it('uma leitura ruim isolada não muda nada', () => {
    const g = new BitrateGovernor(10000);
    expect(g.update(0, [lossy(30)], 9000)).toBeNull();
    expect(g.update(1000, [ok()], 9000)).toBeNull();
    expect(g.update(2000, [lossy(30)], 9000)).toBeNull();
    expect(g.capKbps).toBe(10000);
  });

  it('perda alta repetida: reduz a partir do que realmente sai, com intervalo entre reduções', () => {
    const g = new BitrateGovernor(10000);
    expect(g.update(0, [lossy(12)], 8000)).toBeNull();
    expect(g.update(1000, [lossy(12)], 8000)).toMatchObject({ capKbps: 6000, reason: 'perda' });
    // logo em seguida não reduz de novo (espera o efeito)
    expect(g.update(2000, [lossy(12)], 6000)).toBeNull();
    expect(g.update(3000, [lossy(12)], 6000)?.capKbps).toBe(4500);
  });

  it('fila crescendo (modem cheio) também reduz, mesmo sem perda', () => {
    const g = new BitrateGovernor(10000);
    for (let t = 0; t < 5000; t += 1000) g.update(t, [ok('a', 30)], 10000);
    expect(g.update(5000, [ok('a', 250)], 10000)).toBeNull();
    expect(g.update(6000, [ok('a', 260)], 10000)).toMatchObject({ capKbps: 7500, reason: 'fila' });
  });

  it('nunca desce do piso (30% da taxa, no mínimo 1500)', () => {
    const g = new BitrateGovernor(5000);
    for (let t = 0; t < 60_000; t += 1000) g.update(t, [lossy(30)], 10000);
    expect(g.capKbps).toBe(1500);
  });

  it('volta aos poucos quando a rede limpa', () => {
    const g = new BitrateGovernor(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    expect(g.capKbps).toBe(7500);
    // 10 s limpos antes de subir
    for (let t = 2000; t < 12_000; t += 1000) expect(g.update(t, [ok()], 7500)).toBeNull();
    expect(g.update(12_000, [ok()], 7500)).toMatchObject({ reason: 'recuperando', capKbps: 8350 });
    for (let t = 13_000; t < 60_000; t += 1000) g.update(t, [ok()], 9000);
    expect(g.capKbps).toBe(10000);
  });

  it('perda pequena (entre 1,5% e 5%) segura onde está, sem subir nem descer', () => {
    const g = new BitrateGovernor(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    for (let t = 2000; t < 40_000; t += 1000) expect(g.update(t, [lossy(3)], 7500)).toBeNull();
    expect(g.capKbps).toBe(7500);
  });

  it('o pior espectador manda (vídeo é um só para todos); TV Box com fila cheia conta', () => {
    const g = new BitrateGovernor(8000);
    const tv = { id: 'tv', lossPct: null, rttMs: null, backlog: true };
    g.update(0, [ok('a'), tv], 8000);
    expect(g.update(1000, [ok('a'), tv], 8000)?.capKbps).toBe(6000);
  });

  it('troca de preset recomeça na nova taxa', () => {
    const g = new BitrateGovernor(10000);
    g.update(0, [lossy(20)], 10000);
    g.update(1000, [lossy(20)], 10000);
    g.setCeiling(16000);
    expect(g.capKbps).toBe(16000);
  });
});
