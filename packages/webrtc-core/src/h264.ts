/**
 * Vídeo H.264 fora do WebRTC, para aparelhos cujo navegador não decodifica H.264 no WebRTC
 * (TV Box com WebView antiga), mas toca H.264 num <video> comum (Media Source Extensions).
 *
 * Repetidor: monta os quadros a partir dos pacotes RTP (depacketizer) e manda cada quadro em
 * pedaços por um DataChannel. Espectador: remonta os quadros e os empacota em MP4 fragmentado.
 *
 * Tudo aqui roda tanto no Node (repetidor) quanto em navegadores antigos (sem APIs novas).
 */

/* ---------------- RTP → quadros (RFC 6184, packetization-mode=1) ---------------- */

export interface H264Frame {
  /** Timestamp RTP (relógio de 90 kHz). */
  timestamp: number;
  /** Quadro-chave (tem IDR), já com SPS e PPS na frente. */
  key: boolean;
  /** Unidades NAL, sem prefixo. */
  nals: Uint8Array[];
}

export interface RtpLike {
  sequenceNumber: number;
  timestamp: number;
  marker: boolean;
  payload: Uint8Array;
}

const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;

/**
 * Junta pacotes RTP em quadros completos. Se faltar um pacote, o quadro é descartado e
 * `push` devolve 'lost' (os quadros seguintes dependem dele: é hora de pedir um quadro-chave).
 */
export class H264Depacketizer {
  private nals: Uint8Array[] = [];
  private fu: Uint8Array[] | null = null;
  private ts = -1;
  private lastSeq = -1;
  private broken = false;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;

  reset() {
    this.nals = [];
    this.fu = null;
    this.ts = -1;
    this.lastSeq = -1;
    this.broken = false;
  }

  push(p: RtpLike): H264Frame | 'lost' | null {
    let gap = false;
    if (this.lastSeq >= 0) {
      const diff = (p.sequenceNumber - this.lastSeq) & 0xffff;
      if (diff === 0 || diff > 0x8000) return null; // repetido ou atrasado
      gap = diff !== 1;
    }
    this.lastSeq = p.sequenceNumber;

    let prevIncomplete = false;
    if (p.timestamp !== this.ts) {
      // começou outro quadro sem o fim (marker) do anterior: o anterior ficou incompleto
      prevIncomplete = this.ts >= 0;
      this.nals = [];
      this.fu = null;
      this.ts = p.timestamp;
      // pacotes perdidos entre dois quadros podem ser o começo deste
      this.broken = gap;
    } else if (gap) {
      this.broken = true;
    }

    this.parse(p.payload);
    if (!p.marker) return prevIncomplete ? 'lost' : null;

    const nals = this.nals;
    const broken = prevIncomplete || this.broken || !!this.fu;
    this.nals = [];
    this.fu = null;
    this.ts = -1;
    this.broken = false;
    if (broken) return 'lost';
    if (!nals.length) return null;
    return this.finish(p.timestamp, nals);
  }

  private parse(b: Uint8Array) {
    if (b.length < 1) return;
    const type = b[0]! & 0x1f;
    if (type >= 1 && type <= 23) {
      this.nals.push(b);
    } else if (type === 24) {
      // STAP-A: [tamanho de 16 bits][NAL]...
      let i = 1;
      while (i + 2 <= b.length) {
        const size = (b[i]! << 8) | b[i + 1]!;
        i += 2;
        if (!size || i + size > b.length) {
          this.broken = true;
          return;
        }
        this.nals.push(b.subarray(i, i + size));
        i += size;
      }
    } else if (type === 28) {
      // FU-A: uma NAL grande dividida em vários pacotes
      if (b.length < 2) return;
      const start = (b[1]! & 0x80) !== 0;
      const end = (b[1]! & 0x40) !== 0;
      if (start) {
        const head = new Uint8Array([(b[0]! & 0xe0) | (b[1]! & 0x1f)]);
        this.fu = [head, b.subarray(2)];
      } else if (this.fu) {
        this.fu.push(b.subarray(2));
      } else {
        this.broken = true; // pegou a NAL pela metade
        return;
      }
      if (end && this.fu) {
        this.nals.push(concat(this.fu));
        this.fu = null;
      }
    } else {
      this.broken = true; // STAP-B, MTAP, FU-B: não usados com packetization-mode=1
    }
  }

  private finish(timestamp: number, nals: Uint8Array[]): H264Frame {
    let key = false;
    let hasSps = false;
    let hasPps = false;
    const out: Uint8Array[] = [];
    for (const n of nals) {
      const t = n[0]! & 0x1f;
      if (t === NAL_AUD) continue;
      if (t === NAL_SPS) {
        this.sps = n.slice();
        hasSps = true;
      } else if (t === NAL_PPS) {
        this.pps = n.slice();
        hasPps = true;
      } else if (t === NAL_IDR) key = true;
      out.push(n);
    }
    if (key) {
      // quadro-chave sem SPS/PPS: repete os últimos (quem entra agora precisa deles)
      if (!hasPps && this.pps) out.unshift(this.pps);
      if (!hasSps && this.sps) out.unshift(this.sps);
      if (!this.sps || !this.pps) key = false;
    }
    return { timestamp, key, nals: out };
  }
}

/* ---------------- Quadro → pedaços para o DataChannel ---------------- */

/**
 * Cada mensagem: [flags][timestamp de 32 bits, só no primeiro pedaço][dados].
 * Pedaços de até 16 KiB: tamanho que qualquer implementação de DataChannel aceita.
 */
export const CHUNK_FIRST = 1;
export const CHUNK_LAST = 2;
export const CHUNK_KEY = 4;
export const CHUNK_BYTES = 16 * 1024;

/** Quadro em AVCC (cada NAL com 4 bytes de tamanho na frente). */
export function toAvcc(nals: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const n of nals) size += 4 + n.length;
  const out = new Uint8Array(size);
  let o = 0;
  for (const n of nals) {
    out[o] = n.length >>> 24;
    out[o + 1] = (n.length >>> 16) & 0xff;
    out[o + 2] = (n.length >>> 8) & 0xff;
    out[o + 3] = n.length & 0xff;
    out.set(n, o + 4);
    o += 4 + n.length;
  }
  return out;
}

export function fromAvcc(data: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  let i = 0;
  while (i + 4 <= data.length) {
    const size = ((data[i]! << 24) | (data[i + 1]! << 16) | (data[i + 2]! << 8) | data[i + 3]!) >>> 0;
    i += 4;
    if (!size || i + size > data.length) break;
    nals.push(data.subarray(i, i + size));
    i += size;
  }
  return nals;
}

export function encodeFrameChunks(timestamp: number, key: boolean, avcc: Uint8Array, chunkBytes = CHUNK_BYTES): Uint8Array[] {
  const out: Uint8Array[] = [];
  let i = 0;
  do {
    const first = i === 0;
    const head = first ? 5 : 1;
    const n = Math.min(chunkBytes - head, avcc.length - i);
    const last = i + n >= avcc.length;
    const msg = new Uint8Array(head + n);
    msg[0] = (first ? CHUNK_FIRST : 0) | (last ? CHUNK_LAST : 0) | (key ? CHUNK_KEY : 0);
    if (first) {
      msg[1] = timestamp >>> 24;
      msg[2] = (timestamp >>> 16) & 0xff;
      msg[3] = (timestamp >>> 8) & 0xff;
      msg[4] = timestamp & 0xff;
    }
    msg.set(avcc.subarray(i, i + n), head);
    out.push(msg);
    i += n;
  } while (i < avcc.length);
  return out;
}

/** Remonta os quadros a partir dos pedaços (DataChannel ordenado e confiável). */
export class FrameReassembler {
  private parts: Uint8Array[] | null = null;
  private ts = 0;
  private key = false;

  push(msg: Uint8Array): { timestamp: number; key: boolean; avcc: Uint8Array } | null {
    if (!msg.length) return null;
    const flags = msg[0]!;
    if (flags & CHUNK_FIRST) {
      if (msg.length < 5) return null;
      this.ts = ((msg[1]! << 24) | (msg[2]! << 16) | (msg[3]! << 8) | msg[4]!) >>> 0;
      this.key = (flags & CHUNK_KEY) !== 0;
      this.parts = [msg.subarray(5)];
    } else if (this.parts) {
      this.parts.push(msg.subarray(1));
    } else {
      return null;
    }
    if (!(flags & CHUNK_LAST)) return null;
    const avcc = concat(this.parts);
    this.parts = null;
    return { timestamp: this.ts, key: this.key, avcc };
  }
}

/* ---------------- SPS: tamanho da imagem e codec ---------------- */

export interface SpsInfo {
  profile: number;
  compat: number;
  level: number;
  width: number;
  height: number;
  /** Ex.: "avc1.42001f" (para MediaSource.isTypeSupported / addSourceBuffer). */
  codec: string;
}

class Bits {
  private i = 0;
  constructor(private b: Uint8Array) {}
  bit(): number {
    const byte = this.b[this.i >> 3];
    if (byte === undefined) throw new Error('fim do SPS');
    const v = (byte >> (7 - (this.i & 7))) & 1;
    this.i++;
    return v;
  }
  bits(n: number): number {
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 2 + this.bit();
    return v;
  }
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0) if (++zeros > 31) throw new Error('SPS inválido');
    return (2 ** zeros - 1) + this.bits(zeros);
  }
  se(): number {
    const v = this.ue();
    return v & 1 ? (v + 1) / 2 : -v / 2;
  }
}

/** Tira os bytes de prevenção de emulação (00 00 03 → 00 00). */
function unescapeRbsp(n: Uint8Array): Uint8Array {
  const out = new Uint8Array(n.length);
  let o = 0;
  let zeros = 0;
  for (let i = 0; i < n.length; i++) {
    const b = n[i]!;
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    zeros = b === 0 ? zeros + 1 : 0;
    out[o++] = b;
  }
  return out.subarray(0, o);
}

const hex2 = (v: number) => (v < 16 ? '0' : '') + v.toString(16);

export function parseSps(sps: Uint8Array): SpsInfo {
  const r = new Bits(unescapeRbsp(sps.subarray(1)));
  const profile = r.bits(8);
  const compat = r.bits(8);
  const level = r.bits(8);
  r.ue(); // seq_parameter_set_id
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].indexOf(profile) >= 0) {
    chroma = r.ue();
    if (chroma === 3) r.bit(); // separate_colour_plane_flag
    r.ue(); // bit_depth_luma
    r.ue(); // bit_depth_chroma
    r.bit(); // qpprime_y_zero_transform_bypass
    if (r.bit()) {
      // seq_scaling_matrix_present: pula as listas
      const lists = chroma === 3 ? 12 : 8;
      for (let i = 0; i < lists; i++) {
        if (!r.bit()) continue;
        const size = i < 6 ? 16 : 64;
        let last = 8;
        let next = 8;
        for (let j = 0; j < size; j++) {
          if (next !== 0) next = (last + r.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  r.ue(); // log2_max_frame_num
  const pocType = r.ue();
  if (pocType === 0) r.ue();
  else if (pocType === 1) {
    r.bit();
    r.se();
    r.se();
    const n = r.ue();
    for (let i = 0; i < n; i++) r.se();
  }
  r.ue(); // max_num_ref_frames
  r.bit(); // gaps_in_frame_num_allowed
  const wMbs = r.ue() + 1;
  const hMap = r.ue() + 1;
  const frameMbsOnly = r.bit();
  if (!frameMbsOnly) r.bit();
  r.bit(); // direct_8x8_inference
  let cl = 0;
  let cr = 0;
  let ct = 0;
  let cb = 0;
  if (r.bit()) {
    cl = r.ue();
    cr = r.ue();
    ct = r.ue();
    cb = r.ue();
  }
  const subW = chroma === 1 || chroma === 2 ? 2 : 1;
  const subH = chroma === 1 ? 2 : 1;
  const unitX = chroma === 0 ? 1 : subW;
  const unitY = (chroma === 0 ? 1 : subH) * (2 - frameMbsOnly);
  const width = wMbs * 16 - (cl + cr) * unitX;
  const height = (2 - frameMbsOnly) * hMap * 16 - (ct + cb) * unitY;
  return { profile, compat, level, width, height, codec: `avc1.${hex2(profile)}${hex2(compat)}${hex2(level)}` };
}

/* ---------------- MP4 fragmentado (para Media Source Extensions) ---------------- */

/** Relógio dos timestamps do MP4: o mesmo do RTP. */
export const MP4_TIMESCALE = 90000;

function u32(v: number): number[] {
  return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}
function u16(v: number): number[] {
  return [(v >>> 8) & 0xff, v & 0xff];
}
function str(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}
function box(type: string, ...parts: Array<Uint8Array | number[]>): Uint8Array {
  let size = 8;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  out.set(u32(size), 0);
  out.set(str(type), 4);
  let o = 8;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const full = (type: string, version: number, flags: number, ...parts: Array<Uint8Array | number[]>) =>
  box(type, [version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], ...parts);
const zeros = (n: number) => new Array<number>(n).fill(0);
const MATRIX = [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)];

/** Segmento de inicialização (ftyp + moov) para um SPS/PPS. */
export function mp4Init(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const info = parseSps(sps);
  const avcC = box(
    'avcC',
    [1, info.profile, info.compat, info.level, 0xff, 0xe1, ...u16(sps.length)],
    sps,
    [1, ...u16(pps.length)],
    pps,
  );
  const avc1 = box(
    'avc1',
    [...zeros(6), ...u16(1), ...zeros(16), ...u16(info.width), ...u16(info.height), ...u32(0x480000), ...u32(0x480000), ...u32(0), ...u16(1)],
    zeros(32),
    [...u16(0x18), ...u16(0xffff)],
    avcC,
  );
  const stbl = box(
    'stbl',
    full('stsd', 0, 0, u32(1), avc1),
    full('stts', 0, 0, u32(0)),
    full('stsc', 0, 0, u32(0)),
    full('stsz', 0, 0, u32(0), u32(0)),
    full('stco', 0, 0, u32(0)),
  );
  const minf = box('minf', full('vmhd', 0, 1, zeros(8)), box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))), stbl);
  const mdia = box(
    'mdia',
    full('mdhd', 0, 0, u32(0), u32(0), u32(MP4_TIMESCALE), u32(0), u16(0x55c4), u16(0)),
    full('hdlr', 0, 0, u32(0), str('vide'), zeros(12), [...str('Video'), 0]),
    minf,
  );
  const tkhd = full(
    'tkhd',
    0,
    3,
    [...u32(0), ...u32(0), ...u32(1), ...u32(0), ...u32(0), ...zeros(8), ...u16(0), ...u16(0), ...u16(0), ...u16(0)],
    MATRIX,
    [...u32(info.width * 65536), ...u32(info.height * 65536)],
  );
  const mvhd = full(
    'mvhd',
    0,
    0,
    [...u32(0), ...u32(0), ...u32(1000), ...u32(0), ...u32(0x10000), ...u16(0x100), ...zeros(10)],
    MATRIX,
    [...zeros(24), ...u32(2)],
  );
  const mvex = box('mvex', full('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
  const moov = box('moov', mvhd, box('trak', tkhd, mdia), mvex);
  const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso5'), str('avc1'), str('mp41'));
  return concat([ftyp, moov]);
}

/** Um quadro como fragmento (moof + mdat). `dts` e `duration` no relógio de 90 kHz. */
export function mp4Fragment(seq: number, dts: number, duration: number, key: boolean, sample: Uint8Array): Uint8Array {
  const hi = Math.floor(dts / 0x100000000);
  const lo = dts >>> 0;
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | 0x000400;
  const sampleFlags = key ? 0x02000000 : 0x01010000;
  const build = (offset: number) =>
    box(
      'moof',
      full('mfhd', 0, 0, u32(seq)),
      box(
        'traf',
        full('tfhd', 0, 0x020000, u32(1)),
        full('tfdt', 1, 0, [...u32(hi), ...u32(lo)]),
        full('trun', 0, trunFlags, u32(1), u32(offset), u32(duration), u32(sample.length), u32(sampleFlags)),
      ),
    );
  const moofSize = build(0).length;
  const moof = build(moofSize + 8);
  return concat([moof, box('mdat', sample)]);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** NAL de SPS/PPS/AUD fica no segmento de inicialização, não na amostra. */
export function isParamSet(nal: Uint8Array): boolean {
  const t = nal[0]! & 0x1f;
  return t === NAL_SPS || t === NAL_PPS || t === NAL_AUD;
}
export function nalType(nal: Uint8Array): number {
  return nal[0]! & 0x1f;
}
export { NAL_SPS, NAL_PPS, NAL_IDR };
