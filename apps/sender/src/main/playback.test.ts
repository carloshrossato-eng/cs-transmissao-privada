import { describe, expect, it } from 'vitest';
import { parsePlayback, playbackDelta } from './playback';

const snap = (o: Record<string, number>) => JSON.stringify({ type: 'playback', t: 0, dec: 0, drop: 0, frz: 0, frzS: 0, jbd: 0, jbe: 0, ifd: 0, ifd2: 0, pres: 0, ...o });

describe('relatório de reprodução do espectador', () => {
  it('aceita só números e o formato certo', () => {
    expect(parsePlayback(snap({ dec: 10 }))?.dec).toBe(10);
    expect(parsePlayback(snap({ pres: -1 }))?.pres).toBe(-1); // navegador sem medição
    expect(parsePlayback('key')).toBeNull();
    expect(parsePlayback(JSON.stringify({ type: 'outro' }))).toBeNull();
    expect(parsePlayback(snap({ dec: 'x' as unknown as number }))).toBeNull();
    expect(parsePlayback(snap({ dec: -5 }))).toBeNull();
    expect(parsePlayback('{' + 'x'.repeat(700) + '}')).toBeNull();
  });

  it('calcula o que apareceu na tela entre dois relatórios', () => {
    const a = parsePlayback(snap({ t: 1000, dec: 100, pres: 100, frz: 1, frzS: 0.5, jbd: 10, jbe: 100, ifd: 3.3, ifd2: 0.11, drop: 2 }))!;
    // 10 s depois: 300 quadros (30 FPS) a 33,3 ms cada, cravados
    const b = parsePlayback(snap({ t: 11_000, dec: 400, pres: 390, frz: 3, frzS: 1.3, jbd: 55, jbe: 400, ifd: 13.3, ifd2: 0.11 + 300 * 0.0333 ** 2, drop: 2 }))!;
    const d = playbackDelta(a, b)!;
    expect(d.fps).toBe(30);
    expect(d.mostradoFps).toBe(29);
    expect(d.travadas).toBe(2);
    expect(d.travadoMs).toBe(800);
    expect(d.descartados).toBe(0);
    expect(d.bufferMs).toBe(150);
    expect(d.irregularMs).toBeLessThan(2); // intervalo uniforme
  });

  it('intervalo irregular aparece no desvio', () => {
    const a = parsePlayback(snap({ t: 0, dec: 0 }))!;
    // 300 quadros: metade a 16 ms, metade a 50 ms (média 33 ms, desvio 17 ms)
    const b = parsePlayback(snap({ t: 10_000, dec: 300, ifd: 150 * 0.016 + 150 * 0.05, ifd2: 150 * 0.016 ** 2 + 150 * 0.05 ** 2 }))!;
    expect(playbackDelta(a, b)!.irregularMs).toBe(17);
  });

  it('contador que voltou (página recarregada) não vira número negativo', () => {
    const a = parsePlayback(snap({ t: 0, dec: 500 }))!;
    const b = parsePlayback(snap({ t: 10_000, dec: 20 }))!;
    expect(playbackDelta(a, b)).toBeNull();
  });
});
