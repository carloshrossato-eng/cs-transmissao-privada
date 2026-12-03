import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants as osConstants, setPriority } from 'node:os';
import { MessageChannelMain, type WebContents } from 'electron';
import type { AudioApp, AudioEvent, AudioWindow } from '../shared/api';

/** Executáveis de cada programa com chave própria na tela. */
const APP_EXES: Record<AudioApp, string[]> = {
  game: ['cs2.exe'],
  discord: ['discord.exe', 'discordptb.exe', 'discordcanary.exe'],
};

/** Bytes por frame de áudio: estéreo, s16le. */
const FRAME_BYTES = 4;
/** Agrupa ~10 ms (480 frames) por mensagem. */
const CHUNK_BYTES = 480 * FRAME_BYTES;

/** Janelas do Windows e ferramentas que não tocam som útil: não aparecem na lista de áudio. */
const HIDDEN_EXES = new Set([
  'applicationframehost.exe',
  'systemsettings.exe',
  'textinputhost.exe',
  'explorer.exe',
  'shellexperiencehost.exe',
  'startmenuexperiencehost.exe',
  'searchhost.exe',
  'searchapp.exe',
  'lockapp.exe',
  'taskmgr.exe',
  'windowsterminal.exe',
  'cmd.exe',
  'powershell.exe',
  'conhost.exe',
  'claude.exe',
  'code.exe',
  'nvidia overlay.exe',
  'nvidia app.exe',
  'cs transmissão privada.exe',
]);

/** Nomes curtos para os programas mais comuns (o título da janela muda o tempo todo). */
const FRIENDLY: Record<string, string> = {
  'cs2.exe': 'Counter-Strike 2',
  'discord.exe': 'Discord',
  'chrome.exe': 'Google Chrome',
  'msedge.exe': 'Microsoft Edge',
  'firefox.exe': 'Firefox',
  'opera.exe': 'Opera',
  'brave.exe': 'Brave',
  'spotify.exe': 'Spotify',
  'steam.exe': 'Steam',
  'steamwebhelper.exe': 'Steam',
};

export class AudioCapture {
  private child: ChildProcessWithoutNullStreams | null = null;

  constructor(
    private helperPath: string,
    private log: (e: string, d?: Record<string, unknown>) => void,
  ) {}

  get available() {
    return process.platform === 'win32' && existsSync(this.helperPath);
  }

  /** Lista os programas com janela (um por processo), sem o próprio app. */
  listWindows(excludePids: number[] = []): Promise<AudioWindow[]> {
    return new Promise((resolve) => {
      if (!this.available) return resolve([]);
      execFile(this.helperPath, ['--list-windows'], { windowsHide: true, timeout: 5000 }, (err, out) => {
        if (err) return resolve([]);
        try {
          const seen = new Set(excludePids);
          const seenExe = new Set<string>();
          const list: AudioWindow[] = [];
          for (const w of JSON.parse(out) as Array<AudioWindow & { exe?: string }>) {
            const exe = String(w.exe ?? '').toLowerCase();
            if (seen.has(w.pid) || !w.title.trim() || HIDDEN_EXES.has(exe) || seenExe.has(exe)) continue;
            seen.add(w.pid);
            if (exe) seenExe.add(exe);
            list.push({ hwnd: w.hwnd, pid: w.pid, title: FRIENDLY[exe] ?? w.title });
          }
          resolve(list);
        } catch {
          resolve([]);
        }
      });
    });
  }

  /**
   * Processo principal de um programa conhecido (o "pai" de todos com o mesmo exe), mesmo sem
   * janela visível: o Discord costuma ficar minimizado na bandeja. A captura inclui os filhos
   * dele (é num deles que o Discord toca a call). Snapshot do sistema: não abre handle em nada.
   */
  findApp(app: AudioApp): Promise<number | null> {
    const exes = APP_EXES[app];
    return new Promise((resolve) => {
      if (!this.available) return resolve(null);
      execFile(this.helperPath, ['--list-processes'], { windowsHide: true, timeout: 5000 }, (err, out) => {
        if (err) return resolve(null);
        try {
          const list = JSON.parse(out) as Array<{ pid: number; ppid: number; exe: string }>;
          const mine = list.filter((p) => exes.includes(p.exe.toLowerCase()));
          const pids = new Set(mine.map((p) => p.pid));
          // raiz: o processo do programa cujo pai não é do mesmo programa
          const root = mine.find((p) => !pids.has(p.ppid)) ?? mine[0];
          resolve(root?.pid ?? null);
        } catch {
          resolve(null);
        }
      });
    });
  }

  /**
   * Inicia a captura do processo dono da janela `hwnd`, ou do processo `pid:<n>` (programa achado
   * por findApp). Resolve quando o helper confirma o início.
   */
  start(slot: string, hwnd: string, wc: WebContents, onEvent: (e: AudioEvent) => void): Promise<void> {
    this.stop();
    if (!this.available) return Promise.reject(new Error('Helper de áudio não encontrado.'));
    const byPid = /^pid:(\d{1,10})$/.exec(hwnd);
    if (!byPid && !/^\d+$/.test(hwnd)) return Promise.reject(new Error('Janela inválida.'));
    if (byPid && Number(byPid[1]) === process.pid) return Promise.reject(new Error('Processo inválido.'));

    const child = spawn(this.helperPath, byPid ? ['--pid', byPid[1]!] : ['--hwnd', hwnd], { windowsHide: true, stdio: 'pipe' });
    this.child = child;
    try {
      // acima do normal: com o jogo pesado, "abaixo do normal" deixava o som picotar.
      // A captura usa uma fração mínima de CPU (só copia o áudio já mixado do programa).
      if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {
      /* ignora */
    }
    const { port1, port2 } = new MessageChannelMain();
    wc.postMessage('audio:port', { slot }, [port2]);

    let pending: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= CHUNK_BYTES) {
        const piece = pending.subarray(0, CHUNK_BYTES);
        pending = pending.subarray(CHUNK_BYTES);
        port1.postMessage(new Uint8Array(piece));
      }
    });

    return new Promise((resolve, reject) => {
      let started = false;
      let errBuf = '';
      child.stderr.on('data', (d: Buffer) => {
        errBuf += d.toString();
        let i: number;
        while ((i = errBuf.indexOf('\n')) >= 0) {
          const line = errBuf.slice(0, i).trim();
          errBuf = errBuf.slice(i + 1);
          if (!line) continue;
          let ev: AudioEvent;
          try {
            const raw = JSON.parse(line) as { event?: string; code?: string };
            if (!['started', 'process-exited', 'stopped', 'error'].includes(String(raw.event))) continue;
            ev = { ...(raw as any), slot };
          } catch {
            continue;
          }
          this.log('audio-helper', { slot, event: ev.event });
          if (ev.event === 'started' && !started) {
            started = true;
            resolve();
          } else if (ev.event === 'error' && !started) {
            reject(new Error(helperErrorText(ev.code)));
          }
          onEvent(ev);
        }
      });
      child.on('error', (e) => !started && reject(e));
      child.on('exit', (code) => {
        port1.close();
        if (this.child === child) this.child = null;
        if (!started) reject(new Error(`O helper de áudio fechou (código ${code}).`));
        else onEvent({ event: 'stopped', slot });
      });
    });
  }

  stop() {
    const c = this.child;
    this.child = null;
    if (!c) return;
    c.stdin.end(); // o helper encerra sozinho quando o stdin fecha
    setTimeout(() => {
      if (c.exitCode === null) c.kill();
    }, 1500);
  }
}

/** Observa qual janela está em primeiro plano (helper --watch-foreground). */
export class FocusWatcher {
  private child: ChildProcessWithoutNullStreams | null = null;

  constructor(private helperPath: string) {}

  start(onChange: (f: { pid: number; title: string }) => void) {
    this.stop();
    if (process.platform !== 'win32' || !existsSync(this.helperPath)) return;
    const child = spawn(this.helperPath, ['--watch-foreground'], { windowsHide: true, stdio: 'pipe' });
    this.child = child;
    try {
      if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* ignora */
    }
    let buf = '';
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        try {
          const f = JSON.parse(line) as { pid?: unknown; title?: unknown };
          onChange({ pid: Number(f.pid) || 0, title: String(f.title ?? '').slice(0, 200) });
        } catch {
          /* linha inválida */
        }
      }
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
    });
  }

  stop() {
    const c = this.child;
    this.child = null;
    if (!c) return;
    c.stdin.end();
    setTimeout(() => c.exitCode === null && c.kill(), 1000);
  }
}

/** Erro do helper em texto para a tela (vale para o jogo, o Discord ou outro programa). */
function helperErrorText(code: string): string {
  switch (code) {
    case 'UNSUPPORTED_OS':
      return 'Seu Windows não suporta captura do áudio de um programa só (requer Windows 10 2004 ou mais novo).';
    case 'PROCESS_NOT_FOUND':
      return 'Não encontrei o processo do programa. Ele está aberto?';
    case 'ACTIVATION_FAILED':
      return 'O Windows recusou a captura do áudio do programa.';
    default:
      return 'Falha ao capturar o áudio do programa.';
  }
}
