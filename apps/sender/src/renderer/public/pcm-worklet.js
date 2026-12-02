// Recebe PCM s16le estéreo 48 kHz do helper de áudio e toca no grafo de áudio.
// Buffer circular: alvo ~40 ms; acima de 120 ms descarta o excesso para não acumular atraso.
const RATE = 48000;
const CAPACITY = RATE; // 1 s
const TARGET = Math.round(RATE * 0.04);
const MAX = Math.round(RATE * 0.12);

class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = new Float32Array(CAPACITY);
    this.right = new Float32Array(CAPACITY);
    this.read = 0;
    this.write = 0;
    this.size = 0;
    this.primed = false;
    this.peak = 0;
    this.blocks = 0;
    this.port.onmessage = (e) => this.push(e.data);
  }

  push(buf) {
    const view = new Int16Array(buf.buffer ?? buf, buf.byteOffset ?? 0, (buf.byteLength ?? 0) >> 1);
    const frames = view.length >> 1;
    for (let i = 0; i < frames; i++) {
      this.left[this.write] = view[2 * i] / 32768;
      this.right[this.write] = view[2 * i + 1] / 32768;
      this.write = (this.write + 1) % CAPACITY;
      if (this.size < CAPACITY) this.size++;
      else this.read = (this.read + 1) % CAPACITY;
    }
    if (this.size > MAX) {
      const drop = this.size - TARGET;
      this.read = (this.read + drop) % CAPACITY;
      this.size -= drop;
    }
    if (this.size >= TARGET) this.primed = true;
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const l = out[0];
    const r = out[1] ?? out[0];
    const n = l.length;
    if (!this.primed || this.size < n) {
      l.fill(0);
      r.fill(0);
      if (this.size < n) this.primed = false;
      return true;
    }
    for (let i = 0; i < n; i++) {
      l[i] = this.left[this.read];
      r[i] = this.right[this.read];
      const a = Math.abs(l[i]);
      if (a > this.peak) this.peak = a;
      this.read = (this.read + 1) % CAPACITY;
    }
    this.size -= n;
    if (++this.blocks % 188 === 0) {
      // ~0,5 s: informa o pico (diagnóstico)
      this.port.postMessage({ peak: this.peak });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor('pcm-player', PcmPlayer);
