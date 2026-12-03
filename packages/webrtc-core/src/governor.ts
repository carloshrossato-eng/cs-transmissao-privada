/**
 * Controle da taxa de vídeo pela rede dos espectadores.
 *
 * O repetidor só copia os pacotes: se a internet de quem envia (ou a de quem assiste) não der
 * conta da taxa escolhida, os pacotes se perdem ou ficam presos na fila do modem, e a imagem
 * trava. Aqui a TAXA é reduzida (resolução e FPS nunca mudam) e volta aos poucos quando a
 * rede melhora. Sinais, por espectador, vindos dos relatórios RTCP do navegador dele:
 *
 * - fila: quanto o RTT subiu acima do menor RTT visto no último minuto (modem enchendo) —
 *   o sinal de que a taxa passou do que a rede aguenta;
 * - perda que o reenvio NÃO salvou (vira travada na tela);
 * - reenvios: perda no caminho que o reenvio cobriu. Wi-Fi perde um pouco o tempo todo sem
 *   estar cheio, e baixar a taxa não muda isso (medido em partida: 5–10% reenviados com fila
 *   de 2–9 ms, e a perda voltava igual em 8 Mbps). Só conta quando é muita.
 *
 * Puro (sem relógio próprio nem WebRTC) para ser testado.
 */

export interface LinkSample {
  id: string;
  /** Perda que nem o reenvio salvou no intervalo (%), ou null se ainda não há dado. */
  lossPct: number | null;
  /** Pacotes reenviados ÷ enviados no intervalo (%): perda no caminho já coberta. */
  retxPct?: number | null;
  rttMs: number | null;
  /**
   * Quantos relatórios RTCP desse espectador já chegaram (contador). Se não mudou desde a
   * última leitura, perda/RTT são os do relatório velho e não contam de novo — antes, um
   * celular que parou de responder repetia a mesma "perda de 80%" a cada segundo e a taxa
   * despencava por causa de um único relatório.
   */
  reports?: number;
  /** Espectador pelo DataChannel (TV Box) com a fila de envio enchendo. */
  backlog?: boolean;
}

export interface GovernorDecision {
  capKbps: number;
  /** 'sem-efeito': baixar até o piso não melhorou nada, voltou à taxa de antes. */
  reason: 'perda' | 'fila' | 'recuperando' | 'sem-efeito';
  lossPct: number;
  retxPct: number;
  queueMs: number;
}

/** Perda não recuperada a partir da qual a taxa cai (já aparece na tela). */
export const LOSS_CONGESTED_PCT = 3;
/** Perda não recuperada abaixo da qual a rede conta como limpa. */
export const LOSS_CLEAN_PCT = 1;
/** Reenvios a partir dos quais a taxa cai mesmo com o reenvio dando conta (rede muito ruim). */
export const RETX_CONGESTED_PCT = 20;
/** Reenvios acima disso seguram a taxa onde está (não sobe). */
export const RETX_CLEAN_PCT = 10;
/** Fila (RTT acima do mínimo) que já gera travadinha com a folga de 150 ms do espectador. */
export const QUEUE_CONGESTED_MS = 150;
export const QUEUE_CLEAN_MS = 60;
/** Leituras ruins seguidas (~1/s) antes de reduzir. */
const CONGESTED_STRIKES = 2;
const STRIKE_GAP_MS = 3000;
const DOWN_FACTOR = 0.75;
const DOWN_SPACING_MS = 2000;
/** Rede limpa por esse tempo antes de começar a subir; depois sobe um degrau a cada UP_STEP_MS. */
const CLEAN_BEFORE_UP_MS = 10_000;
const UP_STEP_MS = 3000;
const UP_FACTOR = 1.1;
const RTT_WINDOW_MS = 60_000;
/**
 * Primeiros segundos de um espectador não contam: o primeiro relatório depois de entrar
 * costuma vir com perda alta que não é da rede (visto nos logs: 80% logo após entrar,
 * com quase nenhum pedido de reenvio).
 */
export const WARMUP_MS = 5000;
/**
 * "Baixar ajudou?" Ao chegar no piso, espera o efeito (SETTLE_MS) e mede por EVAL_MS. Se o
 * sinal que fez baixar continua quase igual (≥ 60% do que era), não é falta de banda (é o
 * Wi-Fi de quem assiste perdendo pacote, celular economizando energia…): volta à taxa de antes
 * e ignora esse sinal por IGNORE_MS, que dobra a cada vez seguida (até 16 min). Visto em
 * partida: um espectador com 20–25% de reenvio continuou igual em 3 Mbps, e o outro, com rede
 * boa, viu a imagem a 4 Mbps em vez de 10 à toa.
 */
const SETTLE_MS = 3000;
export const EVAL_MS = 8000;
const NO_HELP_RATIO = 0.6;
export const IGNORE_MS = 120_000;
const IGNORE_MAX_MS = 16 * 60_000;

type Signal = 'perda' | 'fila';

export class BitrateGovernor {
  private ceiling: number;
  private cap: number;
  private lastDown = -Infinity;
  private lastUp = -Infinity;
  private cleanSince: number | null = null;
  private strikes = 0;
  private rtts = new Map<string, Array<{ t: number; v: number }>>();
  private seen = new Map<string, { since: number; reports?: number }>();
  private lastFresh = -Infinity;
  /** Reduções em andamento: de onde partiu, por qual sinal e quão ruim ele estava. */
  private episode: { startCap: number; kind: Signal; startScore: number; evalFrom: number | null; sum: number; n: number } | null = null;
  private ignoreUntil: Record<Signal, number> = { perda: -Infinity, fila: -Infinity };
  private ignoreMs: Record<Signal, number> = { perda: IGNORE_MS, fila: IGNORE_MS };

  constructor(
    ceilingKbps: number,
    private readonly minKbps = 1500,
    /** Nunca abaixo desta fração da taxa escolhida (abaixo disso a imagem fica pior que travar um pouco). */
    private readonly floorRatio = 0.5,
  ) {
    this.ceiling = ceilingKbps;
    this.cap = ceilingKbps;
  }

  get capKbps() {
    return this.cap;
  }

  private get floor() {
    return Math.min(this.ceiling, Math.max(this.minKbps, Math.round(this.ceiling * this.floorRatio)));
  }

  /** Nova taxa escolhida (troca de preset): começa nela de novo, a rede dirá se precisa baixar. */
  setCeiling(kbps: number) {
    if (kbps === this.ceiling) return;
    this.ceiling = kbps;
    this.cap = kbps;
    this.cleanSince = null;
    this.episode = null;
  }

  /** Fila do espectador: RTT agora menos o menor RTT dele no último minuto. */
  private queueOf(now: number, id: string, rtt: number | null): number {
    if (rtt === null || !Number.isFinite(rtt)) return 0;
    const list = (this.rtts.get(id) ?? []).filter((x) => now - x.t <= RTT_WINDOW_MS);
    list.push({ t: now, v: rtt });
    this.rtts.set(id, list);
    let min = Infinity;
    for (const x of list) if (x.v < min) min = x.v;
    return Math.max(0, rtt - min);
  }

  /**
   * Chamado ~1×/s. `sentKbps`: o que o codificador está mandando agora (em cena parada pode ser
   * bem menos que o teto; a redução parte do que realmente sai, senão demoraria a fazer efeito).
   * Devolve a decisão quando o teto muda, ou null.
   */
  update(now: number, links: LinkSample[], sentKbps: number): GovernorDecision | null {
    const ids = new Set(links.map((l) => l.id));
    for (const id of [...this.rtts.keys()]) if (!ids.has(id)) this.rtts.delete(id);
    for (const id of [...this.seen.keys()]) if (!ids.has(id)) this.seen.delete(id);

    let loss = 0;
    let retx = 0;
    let queue = 0;
    let backlog = false;
    let fresh = 0;
    for (const l of links) {
      backlog ||= !!l.backlog;
      const s = this.seen.get(l.id) ?? { since: now };
      this.seen.set(l.id, s);
      const stale = l.reports !== undefined && l.reports === s.reports;
      s.reports = l.reports;
      if (stale || now - s.since < WARMUP_MS) continue;
      fresh++;
      if (l.lossPct !== null && Number.isFinite(l.lossPct)) loss = Math.max(loss, l.lossPct);
      if (l.retxPct != null && Number.isFinite(l.retxPct)) retx = Math.max(retx, l.retxPct);
      queue = Math.max(queue, this.queueOf(now, l.id, l.rttMs));
    }
    // nenhum relatório novo nesta leitura: nada a concluir (nem piorou, nem melhorou)
    if (!fresh && !backlog) return null;
    // leituras ruins só contam como "seguidas" se vierem próximas (relatórios a cada ~1 s)
    if (now - this.lastFresh > STRIKE_GAP_MS) this.strikes = 0;
    this.lastFresh = now;

    // quão ruim está cada sinal (1 = no limite de baixar)
    const score: Record<Signal, number> = {
      perda: Math.max(loss / LOSS_CONGESTED_PCT, retx / RETX_CONGESTED_PCT),
      fila: queue / QUEUE_CONGESTED_MS,
    };
    const ignored = (k: Signal) => now < this.ignoreUntil[k];
    const decision = (capKbps: number, reason: GovernorDecision['reason']): GovernorDecision => ({
      capKbps,
      reason,
      lossPct: loss,
      retxPct: retx,
      queueMs: Math.round(queue),
    });

    // no piso: baixar resolveu? se o sinal continua quase igual, desfaz
    const ep = this.episode;
    if (ep && ep.evalFrom !== null && now >= ep.evalFrom) {
      ep.sum += score[ep.kind];
      ep.n++;
      if (now - ep.evalFrom >= EVAL_MS) {
        this.episode = null;
        const avg = ep.sum / ep.n;
        if (avg >= 0.5 && avg >= NO_HELP_RATIO * ep.startScore) {
          this.ignoreUntil[ep.kind] = now + this.ignoreMs[ep.kind];
          this.ignoreMs[ep.kind] = Math.min(IGNORE_MAX_MS, this.ignoreMs[ep.kind] * 2);
          this.strikes = 0;
          this.cleanSince = null;
          if (ep.startCap > this.cap) {
            this.cap = ep.startCap;
            return decision(this.cap, 'sem-efeito');
          }
        } else {
          this.ignoreMs[ep.kind] = IGNORE_MS; // ajudou: era banda mesmo
        }
      }
    }

    const lossy = (!ignored('perda') && score.perda >= 1) || backlog;
    const queued = !ignored('fila') && score.fila >= 1;
    const congested = lossy || queued;
    // uma leitura ruim isolada (Wi-Fi, um relatório atrasado) não basta: precisa repetir
    this.strikes = congested ? this.strikes + 1 : 0;
    if (congested) {
      this.cleanSince = null;
      if (this.strikes < CONGESTED_STRIKES || now - this.lastDown < DOWN_SPACING_MS || this.cap <= this.floor) return null;
      const from = sentKbps > 0 ? Math.min(this.cap, sentKbps) : this.cap;
      const next = Math.max(this.floor, Math.round(from * DOWN_FACTOR));
      this.lastDown = now;
      if (next >= this.cap) return null;
      const kind: Signal = lossy ? 'perda' : 'fila';
      // TV Box com fila cheia (backlog) não entra na conta do "não ajudou": lá baixar sempre ajuda
      this.episode ??= { startCap: this.cap, kind, startScore: backlog && score.perda < 1 ? 0 : score[kind], evalFrom: null, sum: 0, n: 0 };
      this.cap = next;
      if (next <= this.floor && this.episode.evalFrom === null) this.episode.evalFrom = now + SETTLE_MS;
      return decision(next, kind);
    }

    const lossClean = ignored('perda') || (loss < LOSS_CLEAN_PCT && retx < RETX_CLEAN_PCT);
    const queueClean = ignored('fila') || queue < QUEUE_CLEAN_MS;
    if (!lossClean || !queueClean) {
      this.cleanSince = null; // zona cinzenta: segura onde está
      return null;
    }
    this.cleanSince ??= now;
    if (this.cap >= this.ceiling || now - this.cleanSince < CLEAN_BEFORE_UP_MS || now - this.lastUp < UP_STEP_MS) return null;
    this.lastUp = now;
    this.episode = null; // subindo: a redução anterior cumpriu o papel
    this.cap = Math.min(this.ceiling, Math.round(this.cap * UP_FACTOR + 100));
    return decision(this.cap, 'recuperando');
  }
}
