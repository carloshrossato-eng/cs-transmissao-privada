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
    const g = make(16000);
    expect(g.update(0, [lossy(12)], 12000)).toBeNull();
    expect(g.update(1000, [lossy(12)], 12000)).toMatchObject({ capKbps: 9000, reason: 'perda' });
    // logo em seguida não reduz de novo (espera o efeito)
    expect(g.update(2000, [lossy(12)], 9000)).toBeNull();
    expect(g.update(3000, [lossy(12)], 9000)?.capKbps).toBe(8000); // 6750, mas o piso é a metade
  });

  it('fila crescendo (modem cheio) também reduz, mesmo sem perda', () => {
    const g = make(10000);
    for (let t = 0; t < 5000; t += 1000) g.update(t, [ok('a', 30)], 10000);
    expect(g.update(5000, [ok('a', 250)], 10000)).toBeNull();
    expect(g.update(6000, [ok('a', 260)], 10000)).toMatchObject({ capKbps: 7500, reason: 'fila' });
  });

  it('nunca desce do piso (metade da taxa, no mínimo 1500)', () => {
    const g = make(5000);
    for (let t = 0; t < 10_000; t += 1000) g.update(t, [lossy(30)], 10000);
    expect(g.capKbps).toBe(2500);
    const tiny = make(2000);
    for (let t = 0; t < 10_000; t += 1000) tiny.update(t, [lossy(30)], 10000);
    expect(tiny.capKbps).toBe(1500);
  });

  it('perda que não melhora nem no piso (Wi-Fi ruim de um espectador): volta à taxa e ignora por um tempo', () => {
    // visto em partida: 20–25% de reenvio no celular, igual em 10 e em 3 Mbps
    const g = make(10000);
    const wifi = { id: 'a', lossPct: 0, retxPct: 25, rttMs: 40 };
    const decisions = [];
    for (let t = 0; t < 30_000; t += 1000) {
      const d = g.update(t, [wifi], g.capKbps);
      if (d) decisions.push(d);
    }
    expect(decisions.map((d) => d.reason)).toEqual(['perda', 'perda', 'perda', 'sem-efeito']);
    expect(decisions.at(-2)!.capKbps).toBe(5000);
    expect(g.capKbps).toBe(10000);
    // por 2 min a perda desse tipo não derruba a taxa
    for (let t = 30_000; t < 120_000; t += 1000) expect(g.update(t, [wifi], 10000)).toBeNull();
    expect(g.capKbps).toBe(10000);
    // a fila continua valendo nesse meio tempo (modem cheio de verdade)
    for (let t = 120_000; t < 125_000; t += 1000) g.update(t, [{ ...wifi, rttMs: 40 }], 10000);
    g.update(125_000, [{ ...wifi, rttMs: 300 }], 10000);
    expect(g.update(126_000, [{ ...wifi, rttMs: 310 }], 10000)).toMatchObject({ reason: 'fila' });
  });

  it('perda que some ao baixar (falta de banda de verdade): fica baixo e só sobe com a rede limpa', () => {
    const g = make(10000);
    // a rede aguenta ~6 Mbps: acima disso perde 12%
    const link = () => ({ id: 'a', lossPct: g.capKbps > 6000 ? 12 : 0, retxPct: g.capKbps > 6000 ? 15 : 0, rttMs: 40 });
    const reasons: string[] = [];
    for (let t = 0; t < 30_000; t += 1000) {
      const d = g.update(t, [link()], g.capKbps);
      if (d) reasons.push(d.reason);
    }
    expect(reasons).not.toContain('sem-efeito');
    expect(reasons[0]).toBe('perda');
    expect(reasons).toContain('recuperando'); // limpa no piso: começa a subir
  });

  it('espectador que entra já congestionado (RTT de segundos) conta como fila desde o início', () => {
    // visto em partida: RTT 2,5 s na primeira leitura; antes a fila parecia zero
    const g = make(10000, ['b']);
    const b = { id: 'b', lossPct: 0, retxPct: 0, rttMs: 2500 };
    g.update(0, [b], 10000);
    expect(g.update(1000, [b], 10000)).toMatchObject({ reason: 'fila', capKbps: 7500 });
  });

  it('um espectador com rede que não aguenta nem o piso não derruba a imagem de quem tem rede boa', () => {
    // a: RTT 2 ms (rede boa); b: fila de segundos que não melhora em nenhuma taxa
    const g = make(10000, ['a', 'b']);
    const a = { id: 'a', lossPct: 0, retxPct: 0, rttMs: 2 };
    const b = { id: 'b', lossPct: 25, retxPct: 0, rttMs: 3000 };
    const reasons: string[] = [];
    let lowest = 10000;
    for (let t = 0; t < 30_000; t += 1000) {
      const d = g.update(t, [a, b], g.capKbps);
      if (d) reasons.push(d.reason);
      lowest = Math.min(lowest, g.capKbps);
    }
    expect(lowest).toBe(2500); // tentou: desceu até 1/4
    expect(reasons.at(-1)).toBe('sem-efeito');
    expect(g.capKbps).toBe(10000);
    // por 2 min o b não manda mais na taxa
    for (let t = 30_000; t < 120_000; t += 1000) expect(g.update(t, [a, b], 10000)).toBeNull();
  });

  it('sozinho com a rede que não aguenta: fica no piso (é o melhor para ele), não volta', () => {
    const g = make(10000, ['b']);
    const b = { id: 'b', lossPct: 25, retxPct: 0, rttMs: 3000 };
    const reasons: string[] = [];
    for (let t = 0; t < 60_000; t += 1000) {
      const d = g.update(t, [b], g.capKbps);
      if (d) reasons.push(d.reason);
    }
    expect(reasons).not.toContain('sem-efeito');
    expect(g.capKbps).toBe(2500);
  });

  it('o excluído volta a contar quando quem tem rede boa sai', () => {
    const g = make(10000, ['a', 'b']);
    const a = { id: 'a', lossPct: 0, retxPct: 0, rttMs: 2 };
    const b = { id: 'b', lossPct: 25, retxPct: 0, rttMs: 3000 };
    for (let t = 0; t < 30_000; t += 1000) g.update(t, [a, b], g.capKbps);
    expect(g.capKbps).toBe(10000);
    g.update(30_000, [b], 10000);
    expect(g.update(31_000, [b], 10000)).toMatchObject({ reason: 'fila' });
  });

  it('se ignorar não resolveu da primeira vez, ignora por mais tempo na seguinte', () => {
    const g = make(10000);
    const wifi = { id: 'a', lossPct: 0, retxPct: 25, rttMs: 40 };
    const when: number[] = [];
    for (let t = 0; t < 400_000; t += 1000) if (g.update(t, [wifi], g.capKbps)?.reason === 'sem-efeito') when.push(t);
    expect(when.length).toBe(2);
    // 1ª: ignora 2 min; 2ª: 4 min (a terceira ficaria depois dos 400 s)
    expect(when[1]! - when[0]!).toBeGreaterThan(120_000);
    expect(when[1]! - when[0]!).toBeLessThan(160_000);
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

  it('TV Box com fila cheia: a redução é por causa dela, não de quem só perde um pouco', () => {
    // a: perda pequena (abaixo do que derruba a taxa); antes a culpa caía nele e, no piso,
    // "não ajudou" devolvia a taxa cheia com a fila da TV ainda enchendo
    const g = make(8000, ['a', 'tv']);
    const a = { id: 'a', lossPct: 1.5, rttMs: 40 };
    const tv = { id: 'tv', lossPct: null, rttMs: null, backlog: true };
    const reasons: string[] = [];
    for (let t = 0; t < 30_000; t += 1000) {
      const d = g.update(t, [a, tv], g.capKbps);
      if (d) reasons.push(d.reason);
    }
    expect(reasons).not.toContain('sem-efeito');
    expect(g.capKbps).toBe(4000);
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
