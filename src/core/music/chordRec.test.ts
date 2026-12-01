import { describe, expect, it } from 'vitest';
import { computeChroma, estimateBeatGrid, recognizeChords, parseChordName, chordLabel, estimateKey } from './chordRec';

const SR = 22050;
const mf = (m: number) => 440 * 2 ** ((m - 69) / 12);
/** コード進行を合成する（倍音のある音＋ベース＋拍ごとのアタック） */
function synth(chords: { root: number; iv: number[] }[], bpm: number, beatsPer = 4, noise = 0) {
  const beat = 60 / bpm;
  const len = Math.ceil(chords.length * beatsPer * beat * SR) + SR;
  const out = new Float32Array(len);
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  chords.forEach((c, ci) => {
    const t0 = ci * beatsPer * beat;
    const notes = [c.root + 48 - 12, ...c.iv.map((x) => c.root + 60 + x)];
    for (let b = 0; b < beatsPer; b++) {
      const s0 = Math.floor((t0 + b * beat) * SR);
      const n = Math.floor(beat * SR);
      for (const m of notes) {
        const f = mf(m);
        for (let i = 0; i < n; i++) {
          const env = Math.exp(-i / (SR * 0.6));
          let v = 0;
          for (let h = 1; h <= 5; h++) v += Math.sin((2 * Math.PI * f * h * i) / SR) / h;
          out[s0 + i] += 0.08 * env * v;
        }
      }
      if (noise) for (let i = 0; i < n; i++) out[s0 + i] += noise * rnd();
    }
  });
  return out;
}
const C = { root: 0, iv: [0, 4, 7] }, G = { root: 7, iv: [0, 4, 7] }, Am = { root: 9, iv: [0, 3, 7] }, F = { root: 5, iv: [0, 4, 7] };
const E7 = { root: 4, iv: [0, 4, 7, 10] }, Dm = { root: 2, iv: [0, 3, 7] };

describe('recognizeChords', () => {
  it('C G Am F を小節ごとに当てる', () => {
    const y = synth([C, G, Am, F, C, G, Am, F], 120);
    const ch = computeChroma(y, SR);
    const r = recognizeChords(ch, { bpm: 120, offset: 0, beatsPerBar: 4 });
    const names = r.spans.filter((s) => s.name !== 'N.C.').map((s) => s.name);
    expect(names.slice(0, 8)).toEqual(['C', 'G', 'Am', 'F', 'C', 'G', 'Am', 'F']);
    expect(r.keyName).toBe('C');
  });
  it('セブンスと雑音まじりでも、だいたい当たる', () => {
    const y = synth([Am, Dm, E7, Am, F, G, C, E7], 100, 4, 0.02);
    const r = recognizeChords(computeChroma(y, SR), { bpm: 100, offset: 0, beatsPerBar: 4 });
    const names = r.spans.filter((s) => s.name !== 'N.C.').map((s) => s.name);
    const want = ['Am', 'Dm', 'E7', 'Am', 'F', 'G', 'C', 'E7'];
    const hit = want.filter((w, i) => names[i] === w).length;
    if (hit < 7) console.log('got', names.join(' '));
    expect(hit).toBeGreaterThanOrEqual(7);
  });
  it('1拍目がずれていても、コードの変わり目に合わせて選び直す', () => {
    // 本当の1拍目は0秒。2拍ずらした位置を渡す
    const y = synth([C, G, Am, F, C, G, Am, F], 120);
    const r = recognizeChords(computeChroma(y, SR), { bpm: 120, offset: 1.0, beatsPerBar: 4, adjustDownbeat: true });
    expect(Math.abs((r.offset % 2) - 0) < 0.05 || Math.abs((r.offset % 2) - 2) < 0.05).toBe(true);
  });
  it('どの区間にも候補と自信がつく', () => {
    const r = recognizeChords(computeChroma(synth([C, G], 120), SR), { bpm: 120, offset: 0, beatsPerBar: 4 });
    for (const s of r.spans) {
      expect(s.conf).toBeGreaterThanOrEqual(0);
      expect(s.conf).toBeLessThanOrEqual(1);
      expect(s.alts.length).toBeGreaterThan(0);
    }
  });
});

describe('estimateBeatGrid', () => {
  it('クリックのテンポを当てる', () => {
    const bpm = 128;
    const y = new Float32Array(SR * 20);
    for (let k = 0; k * (60 / bpm) < 19.5; k++) {
      const s0 = Math.floor((0.3 + k * (60 / bpm)) * SR);
      for (let i = 0; i < 400; i++) y[s0 + i] += Math.sin(i * 0.7) * Math.exp(-i / 80) * (k % 4 === 0 ? 1 : 0.6);
    }
    const g = estimateBeatGrid(y, SR);
    expect(Math.abs(g.bpm - bpm) < 2 || Math.abs(g.bpm - bpm / 2) < 1 || Math.abs(g.bpm - bpm * 2) < 3).toBe(true);
    const beat = 60 / g.bpm;
    const ph = ((g.offset - 0.3) / beat) % 1;
    expect(Math.min(Math.abs(ph), 1 - Math.abs(ph))).toBeLessThan(0.15);
  });
});

describe('名前', () => {
  it('読み書き', () => {
    expect(parseChordName('C#m7/G#')).toEqual({ root: 1, q: 'm7', bass: 8 });
    expect(parseChordName('Bbmaj7')).toEqual({ root: 10, q: 'maj7' });
    expect(parseChordName('Cadd9')).toBeNull();
    expect(chordLabel({ root: 10, q: '7' }, 'flat')).toBe('Bb7');
    expect(chordLabel({ root: 6, q: '' }, 'flat')).toBe('Gb');
    expect(chordLabel({ root: 10, q: '7' }, 'sharp')).toBe('A#7');
    expect(chordLabel({ root: 0, q: '', bass: 4 })).toBe('C/E');
  });
  it('調', () => {
    const c = new Float32Array([5, 0, 3, 0, 4, 3, 0, 5, 0, 3, 0, 2]);
    expect(estimateKey(c)).toEqual({ tonic: 0, minor: false });
  });
});
