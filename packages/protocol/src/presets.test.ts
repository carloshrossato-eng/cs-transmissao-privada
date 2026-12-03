import { describe, expect, it } from 'vitest';
import { DEFAULT_PRESET, LEGACY_PRESETS, VIDEO_PRESETS } from './index';

describe('presets de vídeo', () => {
  it('só 30 e 50 FPS, em 1080p e 720p', () => {
    expect(Object.keys(VIDEO_PRESETS).sort()).toEqual(['1080p30', '1080p50', '720p30', '720p50']);
    for (const p of Object.values(VIDEO_PRESETS)) expect([30, 50]).toContain(p.fps);
    expect(VIDEO_PRESETS[DEFAULT_PRESET]).toBeDefined();
  });

  it('quem tinha 60 FPS salvo passa para 50 na mesma resolução', () => {
    for (const [old, now] of Object.entries(LEGACY_PRESETS)) {
      expect(VIDEO_PRESETS[now]).toBeDefined();
      expect(old.slice(0, old.indexOf('p') + 1)).toBe(now.slice(0, now.indexOf('p') + 1));
    }
  });
});
