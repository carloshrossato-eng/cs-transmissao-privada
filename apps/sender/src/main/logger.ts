import path from 'node:path';
import { createWriteStream, mkdirSync, openSync, readdirSync, rmSync, statSync, type WriteStream } from 'node:fs';

/**
 * Log local, sem tokens nem links completos.
 *
 *   <userData>/logs/2026-12-02/14h32m05s.log   ← um arquivo por abertura do app
 *
 * Pasta por dia no formato ano-mês-dia (fica em ordem no Explorer). Pastas com mais de
 * KEEP_DAYS dias são apagadas ao abrir o app. Cada arquivo para de crescer em MAX_BYTES.
 *
 * Leve de propósito: a escrita é assíncrona (o processo principal também repassa o vídeo
 * e não pode esperar o disco), e só há poucas linhas por minuto (eventos + "perf" a cada 10 s,
 * ~1 KB cada → uns 400 KB por hora de transmissão).
 */
const KEEP_DAYS = 30;
const MAX_BYTES = 20 * 1024 * 1024;

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export const dayFolderName = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const startFileName = (d: Date) => `${pad(d.getHours())}h${pad(d.getMinutes())}m${pad(d.getSeconds())}s.log`;
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;

export class Logger {
  private readonly root: string;
  readonly file: string;
  private out: WriteStream | null = null;
  private bytes = 0;
  private full = false;

  constructor(userData: string, private echo = false, now = new Date()) {
    this.root = path.join(userData, 'logs');
    // terminal fechado no meio (EPIPE): para de ecoar em vez de derrubar o app
    if (echo) process.stdout.on('error', () => (this.echo = false));
    const dir = path.join(this.root, dayFolderName(now));
    let file = path.join(dir, startFileName(now));
    let fd: number | null = null;
    try {
      mkdirSync(dir, { recursive: true });
      // 'wx' reserva o nome na hora: duas aberturas no mesmo segundo não misturam os arquivos
      for (let i = 2; fd === null && i < 100; i++) {
        try {
          fd = openSync(file, 'wx');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          file = path.join(dir, startFileName(now).replace('.log', `-${i}.log`));
        }
      }
      if (fd !== null) {
        this.out = createWriteStream('', { fd });
        this.out.on('error', () => (this.out = null)); // sem disco: segue sem log
      }
    } catch {
      this.out = null;
    }
    this.file = file;
    this.prune(now);
  }

  write(event: string, data?: Record<string, unknown>) {
    const line = `${clock(new Date())} ${event}${data ? ' ' + JSON.stringify(data) : ''}\n`;
    if (this.echo) process.stdout.write(line);
    if (this.full || !this.out) return;
    const size = Buffer.byteLength(line);
    if (this.bytes + size > MAX_BYTES) {
      this.full = true;
      this.out.write(`${clock(new Date())} log-cheio {"limiteMB":${MAX_BYTES / 1024 / 1024}}\n`);
      return;
    }
    this.out.write(line);
    this.bytes += size;
  }

  /** Grava o que falta (ao fechar o app). */
  close(): Promise<void> {
    const out = this.out;
    this.out = null;
    return new Promise((resolve) => (out ? out.end(resolve) : resolve()));
  }

  /** Apaga pastas de dias antigos (só as que têm o formato ano-mês-dia). */
  private prune(now: Date) {
    try {
      const limit = new Date(now.getFullYear(), now.getMonth(), now.getDate() - KEEP_DAYS);
      for (const name of readdirSync(this.root)) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(name);
        if (!m) continue;
        const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        const full = path.join(this.root, name);
        if (day < limit && statSync(full).isDirectory()) rmSync(full, { recursive: true, force: true });
      }
    } catch {
      /* ignora */
    }
  }
}
