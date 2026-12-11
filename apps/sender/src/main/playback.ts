/**
 * Contadores acumulados que a página do espectador manda pelo canal de controle a cada ~5 s
 * (ver reportPlayback no viewer): o que de fato apareceu na tela dele. -1 = navegador não mede.
 */
export interface PlaybackSnap {
  t: number;
  dec: number;
  drop: number;
  frz: number;
  frzS: number;
  jbd: number;
  jbe: number;
  ifd: number;
  ifd2: number;
  pres: number;
  /** ms acumulados com a aba oculta (página antiga não manda: -1). */
  hid: number;
}
const PLAYBACK_KEYS = ['t', 'dec', 'drop', 'frz', 'frzS', 'jbd', 'jbe', 'ifd', 'ifd2', 'pres'] as const;
/** Chaves que páginas mais antigas não mandam: ausentes viram -1 (não medido). */
const OPTIONAL_KEYS = ['hid'] as const;

/** Mensagem vinda de fora (qualquer um com o link): só aceita números, nada vai além do log. */
export function parsePlayback(m: unknown): PlaybackSnap | null {
  const s = String(m);
  if (s.length > 600 || !s.startsWith('{')) return null;
  let o: any;
  try {
    o = JSON.parse(s);
  } catch {
    return null;
  }
  if (!o || o.type !== 'playback') return null;
  const out = {} as PlaybackSnap;
  for (const k of PLAYBACK_KEYS) {
    const v = o[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1e12) return null;
    out[k] = v;
  }
  for (const k of OPTIONAL_KEYS) {
    const v = o[k];
    if (v === undefined) out[k] = -1;
    else if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 1e12) return null;
    else out[k] = v;
  }
  return out;
}

/** O que o espectador viu entre dois relatórios: FPS decodificado e mostrado, travadas etc. */
export function playbackDelta(a: PlaybackSnap, b: PlaybackSnap) {
  const dt = (b.t - a.t) / 1000;
  if (dt < 1 || a.dec < 0 || b.dec < a.dec) return null;
  const d = (k: keyof PlaybackSnap) => (a[k] >= 0 && b[k] >= a[k] ? b[k] - a[k] : null);
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const dec = b.dec - a.dec;
  const pres = d('pres');
  const frzS = d('frzS');
  const jbd = d('jbd');
  const jbe = d('jbe');
  const ifd = d('ifd');
  const ifd2 = d('ifd2');
  const hid = d('hid');
  // Aba oculta: o navegador não desenha, e ao voltar os quadros acumulados entram de uma vez.
  // Sem saber (página antiga), um "mostrado" acima do decodificado também é esse acúmulo.
  const oculto = (hid !== null && hid > 0) || (pres !== null && pres > dec * 1.1 + 2);
  let irregularMs: number | null = null;
  if (ifd !== null && ifd2 !== null && dec > 1) {
    const mean = ifd / dec;
    irregularMs = Math.round(Math.sqrt(Math.max(0, ifd2 / dec - mean * mean)) * 1000);
  }
  return {
    fps: r1(dec / dt),
    mostradoFps: pres !== null && !oculto ? r1(pres / dt) : null,
    /** Segundos com a aba oculta no intervalo: travadas e "mostrado" desse trecho não são da rede. */
    ...(oculto ? { ocultoS: hid !== null ? r1(Math.min(hid / 1000, dt)) : null } : {}),
    travadas: d('frz'),
    travadoMs: frzS !== null ? Math.round(frzS * 1000) : null,
    descartados: d('drop'),
    bufferMs: jbd !== null && jbe ? Math.round((jbd / jbe) * 1000) : null,
    /** Desvio do intervalo entre quadros: perto de 0 = liso; dezenas de ms = aos trancos. */
    irregularMs,
  };
}
