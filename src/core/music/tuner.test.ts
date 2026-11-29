import { describe, expect, it } from 'vitest';
import { STANDARD_TUNING } from '../types';
import { midiToFreq } from './noteNames';
import { detectPitch, nearestString, noteNameOf } from './tuner';

/** 決まった順に同じ乱数を出す（テストを毎回同じにするため） */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
/** 正規分布の乱数（ノイズ用） */
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

const cents = (f: number, ref: number) => 1200 * Math.log2(f / ref);

function sine(freq: number, sr: number, n: number, amp = 0.5): Float32Array {
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) b[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return b;
}

/** 弦をはじいたような音：倍音たっぷり（1/h の強さ）、高い倍音ほど早く減衰、位相はばらばら */
function pluck(freq: number, sr: number, n: number, seed = 1, harmonics: number[] | null = null, noise = 0): Float32Array {
  const r = rng(seed);
  const amps = harmonics ?? Array.from({ length: 10 }, (_, i) => 1 / (i + 1));
  const ph = amps.map(() => 2 * Math.PI * r());
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    for (let h = 0; h < amps.length; h++) {
      if (freq * (h + 1) > sr / 2) break;
      v += amps[h] * Math.exp(-t * (1 + h) * 1.5) * Math.sin(2 * Math.PI * freq * (h + 1) * t + ph[h]);
    }
    b[i] = 0.2 * v + noise * gauss(r);
  }
  return b;
}

const OPEN = STANDARD_TUNING.map(midiToFreq); // 1弦〜6弦

describe('detectPitch', () => {
  for (const sr of [44100, 48000]) {
    for (const n of [2048, 4096]) {
      it(`サイン波：開放弦すべて ±1セント（${sr}Hz, ${n}サンプル）`, () => {
        for (const f of OPEN) {
          const r = detectPitch(sine(f, sr, n), sr);
          expect(r).not.toBeNull();
          expect(Math.abs(cents(r!.freq, f))).toBeLessThan(1);
          expect(r!.clarity).toBeGreaterThan(0.95);
        }
      });
      it(`倍音の多いはじいた音：開放弦すべて ±1セント（${sr}Hz, ${n}サンプル）`, () => {
        OPEN.forEach((f, i) => {
          const r = detectPitch(pluck(f, sr, n, i + 1), sr);
          expect(r).not.toBeNull();
          expect(Math.abs(cents(r!.freq, f))).toBeLessThan(1);
        });
      });
    }
  }
  it('ノイズありでも ±3セント', () => {
    OPEN.forEach((f, i) => {
      const r = detectPitch(pluck(f, 48000, 4096, 10 + i, null, 0.02), 48000);
      expect(r).not.toBeNull();
      expect(Math.abs(cents(r!.freq, f))).toBeLessThan(3);
    });
  });
  it('少しずれた音（+7セント, -12セント）も正しく測る', () => {
    for (const c of [7, -12]) {
      const f = OPEN[5] * Math.pow(2, c / 1200);
      const r = detectPitch(pluck(f, 44100, 4096, 3), 44100);
      expect(cents(r!.freq, OPEN[5])).toBeCloseTo(c, 0);
    }
  });
  it('低いE：2倍音が基音の2倍の強さでも 82.4Hz（オクターブ上と間違えない）', () => {
    for (const sr of [44100, 48000]) {
      const b = pluck(OPEN[5], sr, 4096, 5, [1, 2, 0.6, 0.4, 0.3, 0.2]);
      const r = detectPitch(b, sr);
      expect(r).not.toBeNull();
      expect(Math.abs(cents(r!.freq, OPEN[5]))).toBeLessThan(1);
    }
    // 2048 サンプルでも
    const r2 = detectPitch(pluck(OPEN[5], 48000, 2048, 6, [1, 2, 0.5]), 48000);
    expect(Math.abs(cents(r2!.freq, OPEN[5]))).toBeLessThan(1);
  });
  it('高い音（〜1000Hz）も測れる', () => {
    for (const f of [440, 659.26, 987.77]) {
      const r = detectPitch(pluck(f, 48000, 2048, 7), 48000);
      expect(Math.abs(cents(r!.freq, f))).toBeLessThan(2);
    }
  });
  it('無音・ノイズだけなら null', () => {
    expect(detectPitch(new Float32Array(4096), 48000)).toBeNull();
    expect(detectPitch(sine(110, 48000, 4096, 0.001), 48000)).toBeNull(); // 小さすぎる
    const r = rng(9);
    const noise = Float32Array.from({ length: 4096 }, () => 0.3 * gauss(r));
    expect(detectPitch(noise, 48000)).toBeNull();
  });
  it('速い（4096サンプルで 5ms 未満）', () => {
    const b = pluck(OPEN[5], 48000, 4096, 8);
    detectPitch(b, 48000); // 準備（FFT の表を作る）
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) detectPitch(b, 48000);
    expect((performance.now() - t0) / 50).toBeLessThan(5);
  });
});

describe('nearestString / noteNameOf', () => {
  it('いちばん近い弦とずれ', () => {
    const s6 = nearestString(82.41 * Math.pow(2, 10 / 1200), STANDARD_TUNING);
    expect(s6.string).toBe(6);
    expect(s6.targetMidi).toBe(40);
    expect(s6.cents).toBeCloseTo(10, 0);
    const s1 = nearestString(329.63, STANDARD_TUNING);
    expect(s1.string).toBe(1);
    expect(Math.abs(s1.cents)).toBeLessThan(0.1);
    expect(nearestString(196, STANDARD_TUNING).string).toBe(3); // G3
    expect(nearestString(140, STANDARD_TUNING).string).toBe(4); // D3(146.8) に近い
  });
  it('音名とオクターブ', () => {
    expect(noteNameOf(82.41)).toMatchObject({ name: 'E', octave: 2 });
    expect(noteNameOf(440).name).toBe('A');
    expect(noteNameOf(440).octave).toBe(4);
    expect(noteNameOf(261.63).octave).toBe(4); // C4
    expect(noteNameOf(233.08).name).toBe('Bb');
    expect(noteNameOf(185).name).toBe('F#');
    const n = noteNameOf(440 * Math.pow(2, -20 / 1200));
    expect(n.cents).toBeCloseTo(-20, 5);
  });
});
