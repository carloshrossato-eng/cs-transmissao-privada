import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  FrameReassembler,
  H264Depacketizer,
  encodeFrameChunks,
  fromAvcc,
  isParamSet,
  mp4Fragment,
  mp4Init,
  nalType,
  parseSps,
  toAvcc,
  type H264Frame,
  type RtpLike,
} from './h264';

/** Separa um fluxo Annex B (00 00 01 / 00 00 00 01) em NALs. */
function splitAnnexB(b: Uint8Array): Uint8Array[] {
  const starts: Array<[number, number]> = [];
  for (let i = 0; i + 3 <= b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
      starts.push([i, i + 3]);
      i += 2;
    }
  }
  return starts.map(([, s], k) => {
    let e = k + 1 < starts.length ? starts[k + 1]![0] : b.length;
    while (e > s && b[e - 1] === 0) e--;
    return b.subarray(s, e);
  });
}

/** Agrupa NALs em quadros (um quadro termina em cada fatia: tipos 1 e 5). */
function annexBFrames(nals: Uint8Array[]): Uint8Array[][] {
  const frames: Uint8Array[][] = [];
  let cur: Uint8Array[] = [];
  for (const n of nals) {
    cur.push(n);
    const t = nalType(n);
    if (t === 1 || t === 5) {
      frames.push(cur);
      cur = [];
    }
  }
  return frames;
}

/** Empacota como o Chrome: SPS+PPS em STAP-A, NAL grande em FU-A, o resto sozinha. */
function packetize(frames: Uint8Array[][], mtu = 1200): RtpLike[] {
  const out: RtpLike[] = [];
  let seq = 65530; // passa pela virada do número de sequência
  frames.forEach((nals, f) => {
    const ts = (4294960000 + f * 3000) >>> 0; // e pela virada do timestamp
    const pkts: Uint8Array[] = [];
    const params = nals.filter((n) => nalType(n) === 7 || nalType(n) === 8);
    if (params.length) {
      const parts: number[] = [24];
      for (const p of params) parts.push(p.length >> 8, p.length & 0xff, ...p);
      pkts.push(new Uint8Array(parts));
    }
    for (const n of nals.filter((n) => nalType(n) !== 7 && nalType(n) !== 8)) {
      if (n.length <= mtu) {
        pkts.push(n);
        continue;
      }
      for (let i = 1; i < n.length; i += mtu) {
        const end = i + mtu >= n.length;
        const fu = new Uint8Array(2 + Math.min(mtu, n.length - i));
        fu[0] = (n[0]! & 0xe0) | 28;
        fu[1] = (i === 1 ? 0x80 : 0) | (end ? 0x40 : 0) | (n[0]! & 0x1f);
        fu.set(n.subarray(i, i + mtu), 2);
        pkts.push(fu);
      }
    }
    pkts.forEach((payload, i) => {
      out.push({ sequenceNumber: seq, timestamp: ts, marker: i === pkts.length - 1, payload });
      seq = (seq + 1) & 0xffff;
    });
  });
  return out;
}

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('H.264 por DataChannel + MP4 fragmentado', () => {
  it.skipIf(!hasFfmpeg())('RTP → quadros → pedaços → MP4 que o ffprobe lê inteiro', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'h264-'));
    const es = path.join(dir, 'in.h264');
    // Baseline, 1280x720 (altura recortada de 736), quadro-chave só no começo, como o WebRTC
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-frames:v', '60', '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '1000', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', es]);
    const raw = new Uint8Array(readFileSync(es));
    const pkts = packetize(annexBFrames(splitAnnexB(raw)));

    const dep = new H264Depacketizer();
    const frames: H264Frame[] = [];
    for (const p of pkts) {
      const r = dep.push(p);
      expect(r).not.toBe('lost');
      if (r && r !== 'lost') frames.push(r);
    }
    expect(frames.length).toBe(60);
    expect(frames[0]!.key).toBe(true);
    expect(frames.slice(1).every((f) => !f.key)).toBe(true);

    // pelo "DataChannel": pedaços pequenos e remontagem
    const re = new FrameReassembler();
    const got: Array<{ timestamp: number; key: boolean; avcc: Uint8Array }> = [];
    for (const f of frames) {
      for (const c of encodeFrameChunks(f.timestamp, f.key, toAvcc(f.nals), 4096)) {
        expect(c.length).toBeLessThanOrEqual(4096);
        const r = re.push(c);
        if (r) got.push(r);
      }
    }
    expect(got.length).toBe(60);
    expect(got[1]!.timestamp).toBe(frames[1]!.timestamp);

    const first = fromAvcc(got[0]!.avcc);
    const sps = first.find((n) => nalType(n) === 7)!;
    const pps = first.find((n) => nalType(n) === 8)!;
    const info = parseSps(sps);
    expect(info).toMatchObject({ width: 1280, height: 720, codec: 'avc1.42c01f' });

    const parts = [mp4Init(sps, pps)];
    got.forEach((g, i) => {
      const sample = toAvcc(fromAvcc(g.avcc).filter((n) => !isParamSet(n)));
      parts.push(mp4Fragment(i + 1, i * 3000, 3000, g.key, sample));
    });
    const mp4 = path.join(dir, 'out.mp4');
    writeFileSync(mp4, Buffer.concat(parts.map((p) => Buffer.from(p))));
    const probe = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,nb_read_frames,codec_name', '-of', 'json', mp4]).toString(),
    ).streams[0];
    expect(probe).toMatchObject({ codec_name: 'h264', width: 1280, height: 720, nb_read_frames: '60' });
    // e decodifica sem erro
    execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', mp4, '-f', 'null', '-']);
  });

  it('pacote perdido: descarta o quadro e avisa', () => {
    const dep = new H264Depacketizer();
    const nal = (t: number, n: number) => new Uint8Array([0x60 | t, ...new Array(n).fill(7)]);
    const big = nal(1, 3000);
    const pkts = packetize([[nal(7, 10), nal(8, 4), nal(5, 50)], [big], [nal(1, 30)]], 1000);
    expect(pkts.length).toBe(6); // STAP-A + IDR, FU-A em 3 pacotes, 1 NAL
    expect(dep.push(pkts[0]!)).toBe(null);
    expect(dep.push(pkts[1]!)).toMatchObject({ key: true });
    // segundo quadro perde o pacote do meio
    expect(dep.push(pkts[2]!)).toBe(null);
    expect(dep.push(pkts[4]!)).toBe('lost');
    expect(dep.push(pkts[5]!)).toMatchObject({ key: false });
  });

  it('quadro-chave sem SPS/PPS recebe os últimos vistos', () => {
    const dep = new H264Depacketizer();
    const n = (t: number) => new Uint8Array([0x60 | t, 1, 2, 3]);
    dep.push({ sequenceNumber: 1, timestamp: 0, marker: true, payload: new Uint8Array([24, 0, 4, ...n(7), 0, 4, ...n(8), 0, 4, ...n(5)]) });
    const f = dep.push({ sequenceNumber: 2, timestamp: 3000, marker: true, payload: n(5) }) as H264Frame;
    expect(f.key).toBe(true);
    expect(f.nals.map(nalType)).toEqual([7, 8, 5]);
  });
});
