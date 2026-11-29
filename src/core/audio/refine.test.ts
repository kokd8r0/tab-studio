// 出だしの合わせ直し（refine.ts）のテスト。AIモデルは使わず、時刻が分かっている「はじいた音」を合成して確かめる。
import { describe, expect, it } from 'vitest';
import { refineOnsets, REFINE_DEFAULTS } from './refine';
import { notesFromRaw } from './transcribe';
import type { RawOutput } from './postprocess';
import type { NoteEvent } from '../types';

const SR = 22050;
const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

/** 決まった順に同じ乱数を出す */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** startSec からはじいた弦のような音（倍音つき・だんだん小さく）を足し込む */
function pluck(buf: Float32Array, midi: number, startSec: number, durSec: number, gain = 0.3) {
  const f0 = midiToHz(midi);
  const s0 = Math.round(startSec * SR);
  const n = Math.min(buf.length - s0, Math.floor(durSec * SR));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let v = 0;
    for (let k = 1; k <= 8; k++) {
      if (f0 * k > SR / 2) break;
      v += (1 / k) * Math.exp(-t * (2 + 0.8 * k)) * Math.sin(2 * Math.PI * f0 * k * t);
    }
    const attack = Math.min(1, t / 0.001);
    const release = Math.min(1, (n - i) / (0.01 * SR));
    buf[s0 + i] += gain * attack * release * v;
  }
}

let idn = 0;
const note = (pitch: number, start: number, duration: number): NoteEvent => ({ id: `t${idn++}`, pitch, start, duration, velocity: 0.8 });
const end = (n: NoteEvent) => n.start + n.duration;
const byId = (ns: NoteEvent[], id: string) => ns.find((n) => n.id === id)!;

describe('refineOnsets', () => {
  it('単音: 予想が早くても遅くても、実際の出だし（±2ミリ秒）に合わせる。終わりは動かさない', () => {
    const x = new Float32Array(SR * 3);
    pluck(x, 57, 0.5, 0.6);
    pluck(x, 64, 1.3, 0.6);
    pluck(x, 45, 2.1, 0.6);
    const ns = [note(57, 0.5 - 0.011, 0.5), note(64, 1.3 + 0.008, 0.5), note(45, 2.1 - 0.004, 0.5)];
    const out = refineOnsets(ns, x, 0);
    expect(byId(out, ns[0].id).start).toBeCloseTo(0.5, 2);
    expect(Math.abs(byId(out, ns[0].id).start - 0.5)).toBeLessThan(0.002);
    expect(Math.abs(byId(out, ns[1].id).start - 1.3)).toBeLessThan(0.002);
    expect(Math.abs(byId(out, ns[2].id).start - 2.1)).toBeLessThan(0.002);
    for (const n of ns) expect(end(byId(out, n.id))).toBeCloseTo(end(n), 9);
    // 入力は変えない・ID と高さと強さはそのまま
    expect(ns[0].start).toBeCloseTo(0.489, 9);
    expect(out.map((n) => n.id).sort()).toEqual(ns.map((n) => n.id).sort());
    for (const n of ns) {
      expect(byId(out, n.id).pitch).toBe(n.pitch);
      expect(byId(out, n.id).velocity).toBe(n.velocity);
    }
  });

  it('立ち上がりが無ければ（無音・鳴りっぱなし）平均的なずれ（biasMs）だけ直す', () => {
    const silent = new Float32Array(SR * 2);
    const out = refineOnsets([note(60, 1.0, 0.3)], silent, 0);
    expect(out[0].start).toBeCloseTo(1.0 + REFINE_DEFAULTS.biasMs / 1000, 9);
    expect(end(out[0])).toBeCloseTo(1.3, 9);

    // 0.2秒から鳴り続けている音の途中（1.0秒）に予想があっても、0.2秒の出だしまでは探しに行かない
    const x = new Float32Array(SR * 2);
    pluck(x, 60, 0.2, 1.7);
    const o2 = refineOnsets([note(60, 1.0, 0.3)], x, 0, { biasMs: 0 });
    expect(o2[0].start).toBeCloseTo(1.0, 9);
  });

  it('timeOffset: 切り出した音の中の時刻として探し、結果は音源の先頭からの秒', () => {
    const x = new Float32Array(SR * 2);
    pluck(x, 52, 0.7, 0.8);
    const out = refineOnsets([note(52, 100.7 - 0.009, 0.4)], x, 100);
    expect(Math.abs(out[0].start - 100.7)).toBeLessThan(0.002);
    expect(end(out[0])).toBeCloseTo(100.7 - 0.009 + 0.4, 9);
  });

  it('ストローク（4ミリ秒ずつずれた和音）: 悪くせず、別の弦の出だしへ飛ばない', () => {
    const x = new Float32Array(SR * 2);
    const t0 = 0.8;
    const chord = [40, 47, 52, 56, 59, 64]; // E メジャー（倍音がたくさん重なる、いちばん難しい形）
    chord.forEach((m, k) => pluck(x, m, t0 + k * 0.004, 1.0, 0.2));
    // AI はだいたい同じフレームに置く（ここでは全部 ストロークの真ん中より少し前 = t0 + 6ms）
    const ns = chord.map((m) => note(m, t0 + 0.006, 0.8));
    const out = refineOnsets(ns, x, 0);
    let before = 0;
    let after = 0;
    chord.forEach((m, k) => {
      const r = byId(out, ns[k].id).start;
      const truth = t0 + k * 0.004;
      before += Math.abs(ns[k].start - truth);
      after += Math.abs(r - truth);
      // 1音ずつ見ても、元の予想より大きく悪くならない（別の弦の出だしへ飛ばない）
      expect(Math.abs(r - truth)).toBeLessThan(Math.abs(ns[k].start - truth) + 0.006);
    });
    expect(after).toBeLessThan(before); // 全体ではよくなる
    const starts = out.map((n) => n.start);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(0.035);
  });

  it('倍音の重ならない2音の和音は、予想がずれていてもそれぞれ自分の出だし（±3ミリ秒）へ', () => {
    const x = new Float32Array(SR * 2);
    pluck(x, 45, 0.8, 1.0, 0.25); // A2
    pluck(x, 63, 0.812, 1.0, 0.2); // D#4（A2 の倍音とは重ならない）
    const ns = [note(45, 0.8 + 0.009, 0.8), note(63, 0.812 - 0.008, 0.8)];
    const out = refineOnsets(ns, x, 0);
    expect(Math.abs(byId(out, ns[0].id).start - 0.8)).toBeLessThan(0.003);
    expect(Math.abs(byId(out, ns[1].id).start - 0.812)).toBeLessThan(0.003);
  });

  it('同じ高さの前の音の出だしは越えない。前の音と重なったら前の音の終わりを縮める', () => {
    const x = new Float32Array(SR * 2);
    pluck(x, 55, 0.5, 0.06);
    pluck(x, 55, 0.56, 0.5); // 60ミリ秒後に同じ音を弾き直す
    const a = note(55, 0.5, 0.075); // AI は前の音を 0.575 まで、
    const b = note(55, 0.575, 0.4); // 次の音を 0.575 からとした（15ミリ秒遅い）
    const out = refineOnsets([a, b], x, 0);
    const ra = byId(out, a.id);
    const rb = byId(out, b.id);
    expect(Math.abs(rb.start - 0.56)).toBeLessThan(0.005);
    expect(end(rb)).toBeCloseTo(0.975, 9);
    expect(ra.start).toBeLessThan(rb.start);
    expect(end(ra)).toBeLessThanOrEqual(rb.start + 1e-9); // 重ならない
    expect(ra.duration).toBeGreaterThan(0);

    // 2つ目の予想の前には「前の音の出だし」しか無い → そこまでは戻らない
    const y = new Float32Array(SR * 2);
    pluck(y, 55, 0.5, 0.6);
    const c = note(55, 0.5, 0.02);
    const d = note(55, 0.52, 0.3);
    const o2 = refineOnsets([c, d], y, 0);
    expect(byId(o2, d.id).start).toBeGreaterThanOrEqual(byId(o2, c.id).start + 0.02 - 1e-9);
  });

  it('ちがう高さの音の出だしにはつられない（単音の予想の 15ミリ秒前に別の高さの音がある）', () => {
    const x = new Float32Array(SR * 2);
    pluck(x, 45, 0.985, 0.8, 0.3); // A2（別の音、15ミリ秒前）
    pluck(x, 66, 1.0, 0.8, 0.2); // F#4（この音）
    const ns = [note(45, 0.985, 0.6), note(66, 0.995, 0.6)];
    const out = refineOnsets(ns, x, 0);
    expect(Math.abs(byId(out, ns[1].id).start - 1.0)).toBeLessThan(0.003);
    expect(Math.abs(byId(out, ns[0].id).start - 0.985)).toBeLessThan(0.003);
  });

  it('空・短すぎる音源でも落ちない', () => {
    expect(refineOnsets([], new Float32Array(SR), 0)).toEqual([]);
    const ns = [note(60, 0.001, 0.1)];
    expect(refineOnsets(ns, new Float32Array(10), 0)).toEqual(ns);
  });

  it('90秒・約500音でも速い（目安: Node で 1.5 秒未満）', () => {
    const x = new Float32Array(SR * 90);
    const r = rng(7);
    const ns: NoteEvent[] = [];
    for (let t = 0.3; t < 89; t += 0.18) {
      const m = 40 + Math.floor(r() * 40);
      pluck(x, m, t, 0.4, 0.15);
      ns.push(note(m, t + (r() - 0.6) * 0.02, 0.3));
      if (r() < 0.3) ns.push(note(m + 7, t + 0.004, 0.3)); // ときどき和音（倍音にも重なる）
    }
    const t0 = performance.now();
    const out = refineOnsets(ns, x, 0);
    const ms = performance.now() - t0;
    expect(out.length).toBe(ns.length);
    expect(ms).toBeLessThan(1500);
  });
});

describe('notesFromRaw の refineTiming', () => {
  /** 2音だけの確率の表（0.5秒・1.0秒あたりに出だし） */
  function rawOf(): RawOutput {
    const nf = 200;
    const frames = Array.from({ length: nf }, () => new Array(88).fill(0));
    const onsets = Array.from({ length: nf }, () => new Array(88).fill(0));
    for (const [p, f0] of [
      [57, 43],
      [64, 86],
    ]) {
      onsets[f0][p - 21] = 0.9;
      for (let f = f0; f < f0 + 30; f++) frames[f][p - 21] = 0.8;
    }
    return { frames, onsets, contours: [] };
  }

  it('波形を渡すと合わせ直す／渡さない・refineTiming:false なら AI の時刻のまま', () => {
    const raw = rawOf();
    const plain = notesFromRaw(raw, {}, 0);
    const off = notesFromRaw(raw, { refineTiming: false }, 0, new Float32Array(SR * 2));
    expect(off.map((n) => n.start)).toEqual(plain.map((n) => n.start));

    // 本当の出だしを AI の時刻の 7ミリ秒後に置いた音
    const x = new Float32Array(SR * 2);
    for (const n of plain) pluck(x, n.pitch, n.start + 0.007, 0.4);
    const ref = notesFromRaw(raw, {}, 0, x);
    expect(ref.length).toBe(plain.length);
    ref.forEach((n, i) => {
      expect(Math.abs(n.start - (plain[i].start + 0.007))).toBeLessThan(0.002);
      expect(n.start + n.duration).toBeCloseTo(plain[i].start + plain[i].duration, 9);
    });
    // timeOffset も効く
    const ref2 = notesFromRaw(raw, {}, 30, x);
    ref2.forEach((n, i) => expect(n.start).toBeCloseTo(ref[i].start + 30, 9));
  });
});
