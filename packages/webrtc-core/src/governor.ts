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
/** Fila (RTT acima do mínimo) a partir da qual a taxa cai: o modem já está enchendo. */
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
 * RTT acima disto já é fila, mesmo sem saber o "normal" do espectador. Sem isso, quem entra
 * já congestionado (visto em partida: RTT de 2,5 s na primeira leitura, chegando a 7 s) tinha
 * o próprio congestionamento como referência e a fila parecia zero.
 */
const RTT_OK_MS = 400;
/**
 * Primeiros segundos de um espectador não contam: o primeiro relatório depois de entrar
 * costuma vir com perda alta que não é da rede (visto nos logs: 80% logo após entrar,
 * com quase nenhum pedido de reenvio).
 */
export const WARMUP_MS = 5000;
/** Piso para perda (Wi-Fi de quem assiste perdendo pacote): metade da taxa escolhida. */
const LOSS_FLOOR_RATIO = 0.5;
/** Piso para fila (a rede não aguenta a taxa): um quarto. */
const QUEUE_FLOOR_RATIO = 0.25;
/**
 * "Baixar ajudou?" Ao chegar no piso, espera o efeito (SETTLE_MS) e mede por EVAL_MS o espectador
 * que fez baixar. Se continua quase igual (≥ 60% do que era), baixar mais não resolve:
 * - só perda, sem fila: é o Wi-Fi dele, a taxa não muda isso → a perda DELE deixa de contar;
 * - fila (a rede dele não aguenta nem o piso) e há outros assistindo → ele deixa de mandar na
 *   taxa de todos (quem tem rede boa vê nítido; ele trava). Sozinho, fica no piso (melhor para ele).
 * Em ambos volta à taxa de antes, por IGNORE_MS, que dobra a cada vez seguida (até 16 min).
 */
const SETTLE_MS = 3000;
export const EVAL_MS = 8000;
const NO_HELP_RATIO = 0.6;
export const IGNORE_MS = 120_000;
const IGNORE_MAX_MS = 16 * 60_000;

type Signal = 'perda' | 'fila';
interface LinkScore {
  id: string;
  perda: number;
  fila: number;
  loss: number;
  retx: number;
  queue: number;
}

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
  /** Reduções em andamento: de onde partiu, por qual sinal, por causa de quem. */
  private episode: { startCap: number; kind: Signal; link: string; startScore: number; evalFrom: number | null; sum: number; qsum: number; n: number } | null = null;
  /** Espectadores que deixaram de mandar na taxa: só a perda deles, ou tudo. */
  private excluded = new Map<string, { until: number; what: 'perda' | 'tudo' }>();
  private ignoreMs = new Map<string, number>();

  constructor(
    ceilingKbps: number,
    private readonly minKbps = 1500,
  ) {
    this.ceiling = ceilingKbps;
    this.cap = ceilingKbps;
  }

  get capKbps() {
    return this.cap;
  }

  private floorFor(kind: Signal) {
    const ratio = kind === 'fila' ? QUEUE_FLOOR_RATIO : LOSS_FLOOR_RATIO;
    return Math.min(this.ceiling, Math.max(this.minKbps, Math.round(this.ceiling * ratio)));
  }

  /** Nova taxa escolhida (troca de preset): começa nela de novo, a rede dirá se precisa baixar. */
  setCeiling(kbps: number) {
    if (kbps === this.ceiling) return;
    this.ceiling = kbps;
    this.cap = kbps;
    this.cleanSince = null;
    this.episode = null;
  }

  /** Fila do espectador: quanto o RTT passou do menor dele no último minuto (ou do aceitável). */
  private queueOf(now: number, id: string, rtt: number | null): number {
    if (rtt === null || !Number.isFinite(rtt)) return 0;
    const list = (this.rtts.get(id) ?? []).filter((x) => now - x.t <= RTT_WINDOW_MS);
    list.push({ t: now, v: rtt });
    this.rtts.set(id, list);
    let min = Infinity;
    for (const x of list) if (x.v < min) min = x.v;
    return Math.max(0, rtt - min, rtt - RTT_OK_MS);
  }

  private exclusionOf(now: number, id: string) {
    const e = this.excluded.get(id);
    if (e && now >= e.until) {
      this.excluded.delete(id);
      return null;
    }
    return e ?? null;
  }

  /**
   * Chamado ~1×/s. `sentKbps`: o que o codificador está mandando agora (em cena parada pode ser
   * bem menos que o teto; a redução parte do que realmente sai, senão demoraria a fazer efeito).
   * Devolve a decisão quando o teto muda, ou null.
   */
  update(now: number, links: LinkSample[], sentKbps: number): GovernorDecision | null {
    const ids = new Set(links.map((l) => l.id));
    for (const m of [this.rtts, this.seen, this.excluded, this.ignoreMs] as Array<Map<string, unknown>>) {
      for (const id of [...m.keys()]) if (!ids.has(id)) m.delete(id);
    }

    let backlog = false;
    let backlogId = '';
    const fresh: LinkScore[] = [];
    for (const l of links) {
      if (l.backlog && !backlog) {
        backlog = true;
        backlogId = l.id;
      }
      const s = this.seen.get(l.id) ?? { since: now };
      this.seen.set(l.id, s);
      const stale = l.reports !== undefined && l.reports === s.reports;
      s.reports = l.reports;
      if (stale || now - s.since < WARMUP_MS) continue;
      const loss = l.lossPct !== null && Number.isFinite(l.lossPct) ? l.lossPct : 0;
      const retx = l.retxPct != null && Number.isFinite(l.retxPct) ? l.retxPct : 0;
      const queue = this.queueOf(now, l.id, l.rttMs);
      fresh.push({ id: l.id, loss, retx, queue, perda: Math.max(loss / LOSS_CONGESTED_PCT, retx / RETX_CONGESTED_PCT), fila: queue / QUEUE_CONGESTED_MS });
    }
    // nenhum relatório novo nesta leitura: nada a concluir (nem piorou, nem melhorou)
    if (!fresh.length && !backlog) return null;
    // leituras ruins só contam como "seguidas" se vierem próximas (relatórios a cada ~1 s)
    if (now - this.lastFresh > STRIKE_GAP_MS) this.strikes = 0;
    this.lastFresh = now;

    // quem conta para a taxa de todos (o excluído volta a contar se ficar sozinho)
    let counted = fresh.flatMap((f) => {
      const e = this.exclusionOf(now, f.id);
      if (e?.what === 'tudo') return [];
      return [e?.what === 'perda' ? { ...f, perda: 0, loss: 0, retx: 0 } : f];
    });
    if (!counted.length && fresh.length) {
      for (const f of fresh) if (this.excluded.get(f.id)?.what === 'tudo') this.excluded.delete(f.id);
      counted = fresh;
    }
    const worst = (k: Signal) => counted.reduce<LinkScore | null>((a, b) => (!a || b[k] > a[k] ? b : a), null);
    const wp = worst('perda');
    const wq = worst('fila');
    const loss = Math.max(0, ...counted.map((c) => c.loss));
    const retx = Math.max(0, ...counted.map((c) => c.retx));
    const queue = Math.max(0, ...counted.map((c) => c.queue));
    const decision = (capKbps: number, reason: GovernorDecision['reason']): GovernorDecision => ({
      capKbps,
      reason,
      lossPct: loss,
      retxPct: retx,
      queueMs: Math.round(queue),
    });

    // no piso: baixar resolveu para quem fez baixar? se não, ele deixa de mandar na taxa
    const ep = this.episode;
    if (ep && ep.evalFrom !== null && now >= ep.evalFrom) {
      const f = fresh.find((x) => x.id === ep.link);
      if (!ids.has(ep.link)) this.episode = null; // saiu: a taxa sobe sozinha com a rede limpa
      else if (f) {
        ep.sum += f[ep.kind];
        ep.qsum += f.fila;
        ep.n++;
      }
      if (this.episode && now - ep.evalFrom >= EVAL_MS) {
        this.episode = null;
        const avg = ep.n ? ep.sum / ep.n : 0;
        const others = fresh.some((x) => x.id !== ep.link && this.exclusionOf(now, x.id)?.what !== 'tudo');
        const noHelp = ep.n > 0 && avg >= 0.5 && avg >= NO_HELP_RATIO * ep.startScore;
        const wifiOnly = ep.kind === 'perda' && ep.qsum / ep.n < 0.4;
        if (noHelp && (wifiOnly || others)) {
          const ms = this.ignoreMs.get(ep.link) ?? IGNORE_MS;
          this.excluded.set(ep.link, { until: now + ms, what: wifiOnly ? 'perda' : 'tudo' });
          this.ignoreMs.set(ep.link, Math.min(IGNORE_MAX_MS, ms * 2));
          this.strikes = 0;
          this.cleanSince = null;
          if (ep.startCap > this.cap) {
            this.cap = ep.startCap;
            return decision(this.cap, 'sem-efeito');
          }
          return null;
        }
        if (!noHelp) this.ignoreMs.delete(ep.link); // ajudou: era banda mesmo
      }
    }

    const queued = (wq?.fila ?? 0) >= 1;
    const lossy = (wp?.perda ?? 0) >= 1 || backlog;
    const congested = lossy || queued;
    // uma leitura ruim isolada (Wi-Fi, um relatório atrasado) não basta: precisa repetir
    this.strikes = congested ? this.strikes + 1 : 0;
    if (congested) {
      this.cleanSince = null;
      // fila vale mais que perda (perda com fila costuma ser o modem transbordando)
      const kind: Signal = queued ? 'fila' : 'perda';
      const floor = this.floorFor(kind);
      if (this.strikes < CONGESTED_STRIKES || now - this.lastDown < DOWN_SPACING_MS || this.cap <= floor) return null;
      const from = sentKbps > 0 ? Math.min(this.cap, sentKbps) : this.cap;
      const next = Math.max(floor, Math.round(from * DOWN_FACTOR));
      this.lastDown = now;
      if (next >= this.cap) return null;
      // 'perda' sem ninguém perdendo de verdade = só a TV Box com fila cheia (backlog): a culpa é
      // dela, não do primeiro da lista (no empate, `wp` é só quem veio primeiro)
      const who = kind === 'fila' ? wq! : wp && wp.perda >= 1 ? wp : null;
      if (!this.episode || (kind === 'fila' && this.episode.kind === 'perda')) {
        // TV Box com fila cheia (backlog) não entra na conta do "não ajudou": lá baixar sempre ajuda
        const startScore = who ? who[kind] : 0;
        this.episode = { startCap: this.episode?.startCap ?? this.cap, kind, link: who?.id ?? backlogId, startScore, evalFrom: null, sum: 0, qsum: 0, n: 0 };
      }
      this.cap = next;
      if (next <= floor && this.episode.evalFrom === null) this.episode.evalFrom = now + SETTLE_MS;
      return decision(next, kind);
    }

    const clean = loss < LOSS_CLEAN_PCT && retx < RETX_CLEAN_PCT && queue < QUEUE_CLEAN_MS;
    if (!clean) {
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
