import { describe, expect, it } from 'vitest';
import type { NoteEvent } from '../types';
import { estimateTempoAndOffset } from './tempo';

let seq = 0;
const note = (pitch: number, start: number, duration = 0.2, velocity = 0.6): NoteEvent => ({
  id: `t${seq++}`,
  pitch,
  start,
  duration,
  velocity,
});
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const C = [48, 52, 55, 60, 64];
const G = [43, 47, 50, 55, 59, 67];
const AM = [45, 52, 57, 60, 64];
const F = [41, 48, 53, 57, 60, 65];
const strum = (ps: number[], t: number, dur: number, vel: number) => ps.map((p, i) => note(p, t + i * 0.006, dur, vel));

/** 8分音符で刻むパターン。1拍目はベース＋強め、ほかは同じ強さの単音 */
function eighths(bpm: number, t0: number, bars: number, jitter = 0, seed = 1): NoteEvent[] {
  const r = rng(seed);
  const beat = 60 / bpm;
  const out: NoteEvent[] = [];
  for (let b = 0; b < bars; b++) {
    for (let e = 0; e < 8; e++) {
      const t = t0 + (b * 4 + e / 2) * beat + (r() * 2 - 1) * jitter;
      if (e === 0) {
        out.push(note(40, t, beat, 1.0), note(64, t + 0.005, beat / 2, 1.0));
      } else {
        out.push(note([64, 67, 71, 67][e % 4], t, beat / 2, 0.6));
      }
    }
  }
  return out;
}

describe('estimateTempoAndOffset', () => {
  it('100 BPM の8分音符、1拍目にアクセント → 100 BPM、offset は最初の強拍', () => {
    const r = estimateTempoAndOffset(eighths(100, 0.5, 8));
    expect(r.bpm).toBeGreaterThan(99);
    expect(r.bpm).toBeLessThan(101);
    expect(Math.abs(r.offset - 0.5)).toBeLessThan(0.02);
    expect(r.confidence).toBeGreaterThan(0.6);
  });

  it('offset は 0 以上でいちばん早い1拍目', () => {
    // 曲の頭が 3.1 秒（1小節 = 2.4 秒なので、0.7 秒も1拍目）
    const r = estimateTempoAndOffset(eighths(100, 3.1, 8));
    expect(Math.abs(r.bpm - 100)).toBeLessThan(1);
    expect(Math.abs(r.offset - 0.7)).toBeLessThan(0.02);
  });

  it('90 BPM の16分音符（ハネない）、拍の頭が少し強い', () => {
    const beat = 60 / 90;
    const notes: NoteEvent[] = [];
    const prog = [C, AM, F, G];
    for (let b = 0; b < 8; b++) {
      for (let s = 0; s < 16; s++) {
        const t = 1.0 + (b * 4 + s / 4) * beat;
        if (s === 0) notes.push(...strum(prog[b % 4], t, beat, 0.9));
        else if (s % 4 === 0) notes.push(...strum(prog[b % 4].slice(2), t, beat / 2, 0.8));
        else notes.push(note(64 + (s % 3), t, beat / 4, 0.55));
      }
    }
    const r = estimateTempoAndOffset(notes);
    expect(Math.abs(r.bpm - 90)).toBeLessThan(1);
    expect(Math.abs(r.offset - 1.0)).toBeLessThan(0.02);
  });

  it('1拍の弱起（アウフタクト）で始まる曲 → 弱起の次の1拍目が offset', () => {
    const bpm = 120;
    const beat = 0.5;
    const t0 = 0.3; // 弱起の音
    const notes: NoteEvent[] = [note(59, t0, beat, 0.6)];
    const prog = [G, C, AM, F];
    for (let b = 0; b < 8; b++) {
      const bar = t0 + beat + b * 4 * beat;
      notes.push(...strum(prog[b % 4], bar, 2 * beat, 0.9)); // 1拍目：コードを変える
      notes.push(note(62, bar + beat, beat, 0.6));
      notes.push(...strum(prog[b % 4].slice(3), bar + 2 * beat, beat, 0.6));
      notes.push(note(64, bar + 3 * beat, beat, 0.6));
    }
    const r = estimateTempoAndOffset(notes);
    expect(Math.abs(r.bpm - bpm)).toBeLessThan(1);
    expect(Math.abs(r.offset - (t0 + beat))).toBeLessThan(0.02);
  });

  it('±15ms のばらつきがあっても大丈夫', () => {
    for (const seed of [1, 2, 3, 4]) {
      const r = estimateTempoAndOffset(eighths(100, 0.5, 12, 0.015, seed));
      expect(Math.abs(r.bpm - 100)).toBeLessThan(1);
      expect(Math.abs(r.offset - 0.5)).toBeLessThan(0.02);
    }
  });

  it('倍・半分の取り違え：140 BPM の8分刻みは 70 でなく 140', () => {
    const beat = 60 / 140;
    const notes: NoteEvent[] = [];
    const prog = [AM, F, C, G];
    for (let b = 0; b < 12; b++) {
      for (let e = 0; e < 8; e++) {
        const t = 0.2 + (b * 4 + e / 2) * beat;
        if (e % 2 === 0) notes.push(...strum(prog[b % 4], t, beat, e === 0 ? 1.0 : 0.8));
        else notes.push(note(64, t, beat / 2, 0.5));
      }
    }
    const r = estimateTempoAndOffset(notes);
    expect(Math.abs(r.bpm - 140)).toBeLessThan(1);
    expect(Math.abs(r.offset - 0.2)).toBeLessThan(0.02);
  });

  it('倍・半分の取り違え：70 BPM の四分音符ストロークは 140 でなく 70', () => {
    const beat = 60 / 70;
    const notes: NoteEvent[] = [];
    const prog = [C, G, AM, F];
    for (let b = 0; b < 8; b++) {
      for (let q = 0; q < 4; q++) notes.push(...strum(prog[b % 4], 0.4 + (b * 4 + q) * beat, beat, q === 0 ? 1.0 : 0.7));
    }
    const r = estimateTempoAndOffset(notes);
    expect(Math.abs(r.bpm - 70)).toBeLessThan(1);
    expect(Math.abs(r.offset - 0.4)).toBeLessThan(0.02);
  });

  it('3拍子（beatsPerBar: 3）', () => {
    const beat = 0.6;
    const notes: NoteEvent[] = [];
    const prog = [C, G, AM, F];
    for (let b = 0; b < 10; b++) {
      const bar = 0.9 + b * 3 * beat;
      notes.push(...strum(prog[b % 4], bar, beat, 1.0));
      notes.push(...strum(prog[b % 4].slice(3), bar + beat, beat, 0.6));
      notes.push(...strum(prog[b % 4].slice(3), bar + 2 * beat, beat, 0.6));
    }
    const r = estimateTempoAndOffset(notes, { beatsPerBar: 3 });
    expect(Math.abs(r.bpm - 100)).toBeLessThan(1);
    expect(Math.abs(r.offset - 0.9)).toBeLessThan(0.02);
  });

  it('でたらめな音 → 自信が低い', () => {
    const r = rng(42);
    const notes = Array.from({ length: 60 }, () => note(50 + Math.floor(r() * 20), r() * 20, 0.2, 0.3 + 0.6 * r()));
    expect(estimateTempoAndOffset(notes).confidence).toBeLessThan(0.4);
  });

  it('音が少なすぎる → 自信 0', () => {
    const r = estimateTempoAndOffset([note(60, 1), note(62, 1.5)]);
    expect(r.confidence).toBe(0);
    expect(r.offset).toBe(1);
  });

  it('長い曲（3分）でも速い', () => {
    const notes = eighths(128, 0.25, 96, 0.01, 7);
    const t0 = performance.now();
    const r = estimateTempoAndOffset(notes);
    const ms = performance.now() - t0;
    expect(Math.abs(r.bpm - 128)).toBeLessThan(0.05);
    expect(ms).toBeLessThan(1500);
  });
});
