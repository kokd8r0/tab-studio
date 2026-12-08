import { describe, expect, it } from 'vitest';
import { alignNotesToAudio, robustLine, type AlignNote } from './align';
import { synthPluck } from '../audio/pluckSynth';

const SR = 22050;
/** ベースっぽいフレーズ（8分音符、BPM120） */
function phrase(bars: number): AlignNote[] {
  const roots = [34, 42, 37, 44, 39, 41, 34, 32];
  const out: AlignNote[] = [];
  for (let b = 0; b < bars; b++) {
    for (let k = 0; k < 8; k++) {
      const p = roots[b % roots.length] + (k === 6 ? 7 : k === 7 ? 12 : 0);
      out.push({ pitch: p, start: b * 2 + k * 0.25, duration: 0.24 });
    }
  }
  return out;
}
/** 音源を作る：時刻 t のTABの音を warp(t) の時刻に鳴らす（前に lead 秒の雑音つき） */
function render(notes: AlignNote[], warp: (t: number) => number, total: number) {
  const y = new Float32Array(Math.ceil(total * SR));
  const cache = new Map<number, Float32Array>();
  for (const n of notes) {
    const s = cache.get(n.pitch) ?? synthPluck(SR, n.pitch, { seconds: 0.6 });
    cache.set(n.pitch, s);
    const s0 = Math.floor(warp(n.start) * SR);
    const len = Math.floor((warp(n.start + n.duration) - warp(n.start)) * SR);
    for (let i = 0; i < len && i < s.length && s0 + i < y.length; i++) y[s0 + i] += 0.4 * s[i];
  }
  let seed = 5;
  for (let i = 0; i < y.length; i++) {
    seed = (seed * 16807) % 2147483647;
    y[i] += 0.005 * ((seed / 2147483647) * 2 - 1);
  }
  return y;
}

describe('alignNotesToAudio', () => {
  it('テンポがちがって、前に余白がある音源に合わせる', () => {
    const notes = phrase(16); // 32秒ぶん
    const warp = (t: number) => 3.2 + t * 1.08;
    const y = render(notes, warp, 3.2 + 32 * 1.08 + 3);
    const r = alignNotesToAudio(notes, y, SR)!;
    expect(r).not.toBeNull();
    expect(r.linear).toBe(true);
    expect(r.scale).toBeCloseTo(1.08, 1);
    for (const t of [0, 8, 16, 31]) expect(Math.abs(r.map(t) - warp(t))).toBeLessThan(0.06);
    expect(r.score).toBeGreaterThan(0.5);
  });
  it('テンポが揺れる演奏にも、だいたい合わせる', () => {
    const notes = phrase(16);
    // 前半はゆっくり、後半は速く（だんだん速くなる）
    const warp = (t: number) => 1.5 + t * 1.1 - 0.004 * t * t;
    const y = render(notes, warp, warp(32) + 3);
    const r = alignNotesToAudio(notes, y, SR)!;
    let worst = 0;
    for (const n of notes) worst = Math.max(worst, Math.abs(r.map(n.start) - warp(n.start)));
    if (worst >= 0.2) console.log('linear', r.linear, 'errs', notes.filter((_, k) => k % 8 === 0).map((n) => (r.map(n.start) - warp(n.start)).toFixed(2)).join(' '));
    expect(worst).toBeLessThan(0.2);
  });
});

describe('robustLine', () => {
  it('外れた点に引っぱられない', () => {
    const pts: [number, number][] = Array.from({ length: 50 }, (_, i) => [i, 2 * i + 1] as [number, number]);
    pts.push([10, 100], [20, -50]);
    const l = robustLine(pts);
    expect(l.a).toBeCloseTo(2, 2);
    expect(l.b).toBeCloseTo(1, 1);
  });
});
