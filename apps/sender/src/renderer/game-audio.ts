/**
 * Recebe o PCM dos helpers (uma porta por faixa, entregue pelo preload) e cria uma
 * MediaStreamTrack de áudio por faixa usando AudioWorklets num AudioContext único.
 */
interface Slot {
  node: AudioWorkletNode;
  dest: MediaStreamAudioDestinationNode;
  port: MessagePort | null;
  peak: number;
}

export class AudioHub {
  private ctx: AudioContext | null = null;
  private loading: Promise<AudioContext> | null = null;
  private slots = new Map<string, Slot>();
  private waitingPorts = new Map<string, MessagePort>();
  /** Diagnóstico (testes de fumaça). */
  readonly debug = { ports: 0, chunks: 0 };

  constructor() {
    window.addEventListener('message', (e) => {
      const d = e.data as { type?: string; slot?: string } | null;
      if (!d || d.type !== 'audio:port' || !e.ports[0] || typeof d.slot !== 'string') return;
      if (e.origin !== location.origin && e.source !== window) return;
      this.debug.ports++;
      this.attach(d.slot, e.ports[0]);
    });
    (window as any).__audioDebug = () => ({
      ...this.debug,
      ctx: this.ctx?.state ?? 'none',
      slots: [...this.slots.entries()].map(([k, s]) => ({ slot: k, peak: s.peak, track: s.dest.stream.getAudioTracks()[0]?.readyState })),
    });
  }

  private async context(): Promise<AudioContext> {
    if (this.ctx) return this.ctx;
    this.loading ??= (async () => {
      const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule('./pcm-worklet.js');
      await ctx.resume();
      this.ctx = ctx;
      return ctx;
    })();
    return this.loading;
  }

  track(slot: string): MediaStreamTrack | null {
    return this.slots.get(slot)?.dest.stream.getAudioTracks()[0] ?? null;
  }

  /** Prepara a faixa (antes de o helper começar a enviar). */
  async open(slot: string): Promise<MediaStreamTrack> {
    this.close(slot);
    const ctx = await this.context();
    const node = new AudioWorkletNode(ctx, 'pcm-player', { numberOfInputs: 0, outputChannelCount: [2] });
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    const s: Slot = { node, dest, port: null, peak: 0 };
    node.port.onmessage = (e) => {
      if (typeof e.data?.peak === 'number') s.peak = e.data.peak;
    };
    this.slots.set(slot, s);
    const waiting = this.waitingPorts.get(slot);
    if (waiting) {
      this.waitingPorts.delete(slot);
      this.attach(slot, waiting);
    }
    const t = dest.stream.getAudioTracks()[0]!;
    t.contentHint = 'music';
    return t;
  }

  private attach(slot: string, port: MessagePort) {
    const s = this.slots.get(slot);
    if (!s) {
      this.waitingPorts.get(slot)?.close();
      this.waitingPorts.set(slot, port);
      return;
    }
    s.port?.close();
    s.port = port;
    port.onmessage = (e) => {
      const data = e.data as Uint8Array;
      this.debug.chunks++;
      if (data?.byteLength) s.node.port.postMessage(data, [data.buffer]);
    };
    port.start();
  }

  close(slot: string) {
    const s = this.slots.get(slot);
    if (!s) return;
    this.slots.delete(slot);
    s.port?.close();
    s.node.disconnect();
    s.dest.stream.getTracks().forEach((t) => t.stop());
  }

  closeAll() {
    for (const k of [...this.slots.keys()]) this.close(k);
  }
}
