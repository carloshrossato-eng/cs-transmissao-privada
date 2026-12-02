// Teste de isolamento do helper de áudio (só Windows, precisa de saída de áudio ativa).
// Processo A toca um tom; processo B fica em silêncio. Capturar A deve ter som; capturar B, silêncio.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { root } from './aliases.mjs';

const helper = path.join(root, 'apps/audio-helper/target/release/audio-helper.exe');
const dir = mkdtempSync(path.join(os.tmpdir(), 'ah-'));
const wav = path.join(dir, 'tone.wav');

// WAV 440 Hz, 8 s, 48 kHz, mono 16-bit, volume baixo
const rate = 48000, secs = 8, n = rate * secs;
const buf = Buffer.alloc(44 + n * 2);
buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 3000), 44 + i * 2);
writeFileSync(wav, buf);

const ps = (cmd) => spawn('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true });
const A = ps(`(New-Object Media.SoundPlayer '${wav}').PlaySync()`);
const B = ps('Start-Sleep -Seconds 9');
await new Promise((r) => setTimeout(r, 1500));

function captureRms(pid, ms) {
  return new Promise((resolve) => {
    const h = spawn(helper, ['--pid', String(pid)], { windowsHide: true });
    let bytes = 0, sumSq = 0, samples = 0, events = '';
    h.stdout.on('data', (d) => {
      bytes += d.length;
      for (let i = 0; i + 1 < d.length; i += 2) { const s = d.readInt16LE(i); sumSq += s * s; samples++; }
    });
    h.stderr.on('data', (d) => (events += d));
    setTimeout(() => h.stdin.end(), ms);
    h.on('exit', (code) => resolve({ code, bytes, rms: samples ? Math.sqrt(sumSq / samples) : 0, events: events.trim() }));
  });
}

const a = await captureRms(A.pid, 2500);
const b = await captureRms(B.pid, 2500);
A.kill(); B.kill();
console.log('A (tocando):', a);
console.log('B (silencioso):', b);
const ok = a.rms > 300 && b.rms < 5;
console.log(ok ? 'PASSOU: só o processo-alvo foi capturado' : 'FALHOU');
process.exit(ok ? 0 : 1);
