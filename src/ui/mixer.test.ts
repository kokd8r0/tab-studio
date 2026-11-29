import { describe, it, expect } from 'vitest';
import { mixTracks, effectiveGain, applyPreset, type StemTrack } from './mixer';

const tr = (name: string, v: number, extra: Partial<StemTrack> = {}): StemTrack => ({ name, label: name, data: new Float32Array([v, v, v]), original: null, gain: 1, mute: false, solo: false, ...extra });

describe('mixer', () => {
  it('音量どおりに足し算する', () => {
    const m = mixTracks([tr('guitar', 0.2), tr('bass', 0.1, { gain: 0.5 })]);
    expect(m[0]).toBeCloseTo(0.25);
  });
  it('消音とソロ', () => {
    const all = [tr('guitar', 0.2, { mute: true }), tr('drums', 0.3), tr('bass', 0.1)];
    expect(mixTracks(all)[0]).toBeCloseTo(0.4);
    const solo = [tr('guitar', 0.2), tr('drums', 0.3, { solo: true }), tr('bass', 0.1)];
    expect(effectiveGain(solo[0], solo)).toBe(0);
    expect(mixTracks(solo)[0]).toBeCloseTo(0.3);
  });
  it('割れそうなときは全体を下げる', () => {
    const m = mixTracks([tr('a', 0.8), tr('b', 0.8)]);
    expect(Math.max(...m)).toBeLessThanOrEqual(0.98 + 1e-6);
  });
  it('プリセット：ギター抜き・ドラムだけ', () => {
    const t = [tr('guitar', 0.2), tr('drums', 0.3), tr('vocals', 0.1)];
    expect(mixTracks(applyPreset(t, 'noGuitar'))[0]).toBeCloseTo(0.4);
    expect(mixTracks(applyPreset(t, 'drumsOnly'))[0]).toBeCloseTo(0.3);
  });
});
