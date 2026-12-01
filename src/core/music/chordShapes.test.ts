import { describe, expect, it } from 'vitest';
import { guitarShape, bassShape } from './chordShapes';

const STD = [40, 45, 50, 55, 59, 64];
const pcs = (frets: number[], capo = 0) => new Set(frets.map((f, i) => (f < 0 ? -1 : (STD[i] + capo + f) % 12)).filter((x) => x >= 0));
const TONES: Record<string, number[]> = { '': [0, 4, 7], m: [0, 3, 7], '7': [0, 4, 7, 10], m7: [0, 3, 7, 10], maj7: [0, 4, 7, 11], sus4: [0, 5, 7], dim: [0, 3, 6] };

describe('guitarShape', () => {
  it('オープンコード', () => {
    expect(guitarShape({ root: 0, q: '' }).frets).toEqual([-1, 3, 2, 0, 1, 0]);
    expect(guitarShape({ root: 9, q: 'm' }).frets).toEqual([-1, 0, 2, 2, 1, 0]);
  });
  it('Fはセーハ（1フレット）', () => {
    const s = guitarShape({ root: 5, q: '' });
    expect(s.frets).toEqual([1, 3, 3, 2, 1, 1]);
    expect(s.barre).toMatchObject({ fret: 1 });
  });
  it('どのコードでも、鳴る音がそのコードの音だけ', () => {
    for (let r = 0; r < 12; r++) {
      for (const q of Object.keys(TONES)) {
        const s = guitarShape({ root: r, q });
        const want = new Set(TONES[q].map((x) => (r + x) % 12));
        for (const p of pcs(s.frets)) expect(want.has(p), `${r}${q}: ${s.frets}`).toBe(true);
        expect(pcs(s.frets).has(r)).toBe(true);
        expect(Math.max(...s.frets)).toBeLessThanOrEqual(14);
      }
    }
  });
  it('カポ2なら、Aは「Gの形」', () => {
    expect(guitarShape({ root: 9, q: '' }, 2).frets).toEqual([3, 2, 0, 0, 0, 3]);
  });
});

describe('bassShape', () => {
  it('ルート・5度・オクターブ', () => {
    const s = bassShape({ root: 10, q: 'm' }); // Bbm：A弦1フレット
    expect(s.frets).toEqual([-1, 1, 3, 3]);
    const a = bassShape({ root: 0, q: '' }); // C：A弦3フレット
    expect(a.frets).toEqual([-1, 3, 5, 5]);
  });
});
