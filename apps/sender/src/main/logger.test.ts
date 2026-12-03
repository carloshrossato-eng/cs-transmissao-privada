import { mkdirSync, mkdtempSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Logger, dayFolderName, startFileName } from './logger';

describe('Logger', () => {
  it('cria pasta do dia e um arquivo por abertura com a hora de início', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cslog-'));
    const when = new Date(2026, 11, 2, 9, 5, 7);
    const a = new Logger(dir, false, when);
    const b = new Logger(dir, false, when); // aberto de novo no mesmo segundo
    expect(dayFolderName(when)).toBe('2026-12-02');
    expect(startFileName(when)).toBe('09h05m07s.log');
    expect(a.file).toBe(path.join(dir, 'logs', '2026-12-02', '09h05m07s.log'));
    expect(b.file).not.toBe(a.file);
    a.write('perf', { fps: 30 });
    await a.close();
    await b.close();
    expect(readFileSync(a.file, 'utf8')).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} perf \{"fps":30\}\n$/);
  });

  it('apaga só pastas de dias com mais de 30 dias', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cslog-'));
    for (const d of ['2026-10-01', '2026-11-20', 'outra-pasta']) mkdirSync(path.join(dir, 'logs', d), { recursive: true });
    const l = new Logger(dir, false, new Date(2026, 11, 2, 12, 0, 0));
    await l.close();
    const left = readdirSync(path.join(dir, 'logs')).sort();
    expect(left).toEqual(['2026-11-20', '2026-12-02', 'outra-pasta']);
    expect(existsSync(l.file)).toBe(true);
  });
});
