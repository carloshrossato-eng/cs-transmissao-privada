/**
 * Controle da taxa de vídeo pela rede dos espectadores.
 *
 * O repetidor só copia os pacotes: se a internet de quem envia (ou a de quem assiste) não der
 * conta da taxa escolhida, os pacotes se perdem ou ficam presos na fila do modem, e a imagem
 * trava. Aqui a TAXA é reduzida (resolução e FPS nunca mudam) e volta aos poucos quando a
 * rede melhora. Sinais, por espectador, vindos dos relatórios RTCP do navegador dele:
 *
 * - perda de pacotes (%);
 * - fila: quanto o RTT subiu acima do menor RTT visto no último minuto (modem enchendo).
 *
 * Puro (sem relógio próprio nem WebRTC) para ser testado.
 */

export interface LinkSample {
  id: string;
  /** Perda no último relatório do espectador (%), ou null se ainda não houve relatório. */
  lossPct: number | null;
  rttMs: number | null;
  /** Espectador pelo DataChannel (TV Box) com a fila de envio enchendo. */
  backlog?: boolean;
}

export interface GovernorDecision {
  capKbps: number;
  reason: 'perda' | 'fila' | 'recuperando';
  lossPct: number;
  queueMs: number;
}

/** Perda a partir da qual a taxa cai (perda pequena e esporádica o reenvio já cobre). */
export const LOSS_CONGESTED_PCT = 5;
/** Perda abaixo da qual a rede conta como limpa. */
export const LOSS_CLEAN_PCT = 1.5;
/** Fila (RTT acima do mínimo) que já gera travadinha com a folga de 150 ms do espectador. */
export const QUEUE_CONGESTED_MS = 150;
export const QUEUE_CLEAN_MS = 60;
/** Leituras ruins seguidas (~1/s) antes de reduzir. */
const CONGESTED_STRIKES = 2;
const DOWN_FACTOR = 0.75;
const DOWN_SPACING_MS = 2000;
/** Rede limpa por esse tempo antes de começar a subir; depois sobe um degrau a cada UP_STEP_MS. */
const CLEAN_BEFORE_UP_MS = 10_000;
const UP_STEP_MS = 3000;
const UP_FACTOR = 1.1;
const RTT_WINDOW_MS = 60_000;

export class BitrateGovernor {
  private ceiling: number;
  private cap: number;
  private lastDown = -Infinity;
  private lastUp = -Infinity;
  private cleanSince: number | null = null;
  private strikes = 0;
  private rtts = new Map<string, Array<{ t: number; v: number }>>();

  constructor(
    ceilingKbps: number,
    private readonly minKbps = 1500,
    /** Nunca abaixo desta fração da taxa escolhida (abaixo disso a imagem fica pior que travar um pouco). */
    private readonly floorRatio = 0.3,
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

    let loss = 0;
    let queue = 0;
    let backlog = false;
    for (const l of links) {
      if (l.lossPct !== null && Number.isFinite(l.lossPct)) loss = Math.max(loss, l.lossPct);
      queue = Math.max(queue, this.queueOf(now, l.id, l.rttMs));
      backlog ||= !!l.backlog;
    }

    const congested = loss >= LOSS_CONGESTED_PCT || queue >= QUEUE_CONGESTED_MS || backlog;
    // uma leitura ruim isolada (Wi-Fi, um relatório atrasado) não basta: precisa repetir
    this.strikes = congested ? this.strikes + 1 : 0;
    if (congested) {
      this.cleanSince = null;
      if (this.strikes < CONGESTED_STRIKES || now - this.lastDown < DOWN_SPACING_MS || this.cap <= this.floor) return null;
      const from = sentKbps > 0 ? Math.min(this.cap, sentKbps) : this.cap;
      const next = Math.max(this.floor, Math.round(from * DOWN_FACTOR));
      this.lastDown = now;
      if (next >= this.cap) return null;
      this.cap = next;
      return { capKbps: next, reason: loss >= LOSS_CONGESTED_PCT || backlog ? 'perda' : 'fila', lossPct: loss, queueMs: Math.round(queue) };
    }

    const clean = loss < LOSS_CLEAN_PCT && queue < QUEUE_CLEAN_MS;
    if (!clean) {
      this.cleanSince = null; // zona cinzenta: segura onde está
      return null;
    }
    this.cleanSince ??= now;
    if (this.cap >= this.ceiling || now - this.cleanSince < CLEAN_BEFORE_UP_MS || now - this.lastUp < UP_STEP_MS) return null;
    this.lastUp = now;
    const next = Math.min(this.ceiling, Math.round(this.cap * UP_FACTOR + 100));
    this.cap = next;
    return { capKbps: next, reason: 'recuperando', lossPct: loss, queueMs: Math.round(queue) };
  }
}
