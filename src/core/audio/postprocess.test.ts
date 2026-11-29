// 確率の表 → 音符 の計算（postprocess.ts）と notesFromRaw のテスト。AIモデルは使わない（速い）。
// 書き写した extractNoteFrames が、本家 Basic Pitch の outputToNotesPoly と同じ結果になるかを確かめる。
import { describe, expect, it } from 'vitest';
import { outputToNotesPoly, noteFramesToTime } from '@spotify/basic-pitch';
import { extractNoteFrames, frameToTime, type RawOutput } from './postprocess';
import { notesFromRaw, modelFrameToTime, GUITAR_MIN_PITCH, GUITAR_MAX_PITCH } from './transcribe';

/** 決まった順に同じ乱数を出す（テストを毎回同じにするため） */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** それっぽい確率の表を作る：ランダムな音（出だしの山 + だんだん下がる確率）と倍音・雑音 */
function fakeRaw(seed: number, nFrames = 400, nNotes = 25): RawOutput {
  const r = rng(seed);
  const frames = Array.from({ length: nFrames }, () => Array.from({ length: 88 }, () => r() * 0.12));
  const onsets = Array.from({ length: nFrames }, () => Array.from({ length: 88 }, () => r() * 0.08));
  for (let k = 0; k < nNotes; k++) {
    const c = 19 + Math.floor(r() * 46); // MIDI 40〜85
    const st = Math.floor(r() * (nFrames - 40));
    const len = 8 + Math.floor(r() * 60);
    const amp = 0.4 + r() * 0.5;
    for (let f = st; f < Math.min(nFrames, st + len); f++) {
      const v = amp * Math.exp(-(f - st) / 80) + r() * 0.05;
      frames[f][c] = Math.max(frames[f][c], v);
      if (c + 12 < 88) frames[f][c + 12] = Math.max(frames[f][c + 12], v * 0.5); // 倍音
    }
    const peak = 0.3 + r() * 0.7;
    for (let d = -2; d <= 2; d++) {
      const f = st + d;
      if (f >= 0 && f < nFrames) onsets[f][c] = Math.max(onsets[f][c], peak * (1 - Math.abs(d) * 0.35));
    }
  }
  return { frames, onsets, contours: frames.map(() => new Array(264).fill(0)) };
}

const key = (n: { startFrame: number; durationFrames: number; pitchMidi: number; amplitude: number }) =>
  `${n.startFrame},${n.durationFrames},${n.pitchMidi},${n.amplitude.toFixed(9)}`;

describe('extractNoteFrames（Basic Pitch の outputToNotesPoly の書き写し）', () => {
  const combos = [
    { inferOnsets: true, melodiaTrick: true, energyTolerance: 11, onsetThresh: 0.5, frameThresh: 0.3, minNoteLen: 5 },
    { inferOnsets: false, melodiaTrick: true, energyTolerance: 11, onsetThresh: 0.5, frameThresh: 0.3, minNoteLen: 5 },
    { inferOnsets: true, melodiaTrick: false, energyTolerance: 6, onsetThresh: 0.4, frameThresh: 0.25, minNoteLen: 3 },
    { inferOnsets: false, melodiaTrick: false, energyTolerance: 11, onsetThresh: 0.6, frameThresh: 0.35, minNoteLen: 7 },
  ];
  for (const [i, o] of combos.entries()) {
    it(`ライブラリと同じ結果になる（設定 ${i + 1}）`, () => {
      for (const seed of [1, 2, 3]) {
        const raw = fakeRaw(seed * 10 + i);
        const lib = outputToNotesPoly(
          raw.frames.map((r) => r.slice()),
          raw.onsets.map((r) => r.slice()),
          o.onsetThresh,
          o.frameThresh,
          o.minNoteLen,
          o.inferOnsets,
          null,
          null,
          o.melodiaTrick,
          o.energyTolerance,
        );
        const mine = extractNoteFrames(raw.frames, raw.onsets, o);
        expect(mine.map(key).sort()).toEqual(lib.map(key).sort());
        expect(mine.length).toBeGreaterThan(5);
      }
    });
  }

  it('入力の表を書き換えない', () => {
    const raw = fakeRaw(7);
    const copy = JSON.stringify(raw);
    extractNoteFrames(raw.frames, raw.onsets, combos[0]);
    expect(JSON.stringify(raw)).toBe(copy);
  });

  it('無音でも NaN にならず空になる（ライブラリは 0 で割ってしまう）', () => {
    const z = Array.from({ length: 100 }, () => new Array(88).fill(0));
    expect(extractNoteFrames(z, z, combos[0])).toEqual([]);
    expect(extractNoteFrames([], [], combos[0])).toEqual([]);
  });

  it('onsetPeak と source を記録する', () => {
    const raw = fakeRaw(5);
    const notes = extractNoteFrames(raw.frames, raw.onsets, combos[0]);
    for (const n of notes) {
      expect(n.onsetPeak).toBeGreaterThanOrEqual(0);
      expect(n.onsetPeak).toBeLessThanOrEqual(1);
      expect(['onset', 'inferred', 'melodia']).toContain(n.source);
    }
    expect(notes.some((n) => n.source === 'melodia')).toBe(true);
  });

  it('frameToTime はライブラリの時刻と同じ', () => {
    const fake = [0, 1, 171, 172, 173, 500, 1000].map((f) => ({ startFrame: f, durationFrames: 10, pitchMidi: 60, amplitude: 0.5 }));
    const lib = noteFramesToTime(fake);
    fake.forEach((n, i) => {
      expect(frameToTime(n.startFrame)).toBeCloseTo(lib[i].startTimeSeconds, 12);
      expect(frameToTime(n.startFrame + 10) - frameToTime(n.startFrame)).toBeCloseTo(lib[i].durationSeconds, 12);
    });
  });
});

describe('modelFrameToTime', () => {
  it('区切り（142フレーム）ごとに、音の進み（36164サンプル）とのずれを引く', () => {
    expect(modelFrameToTime(0)).toBe(0);
    expect(modelFrameToTime(141)).toBeCloseTo((141 * 256) / 22050, 12);
    expect(modelFrameToTime(142)).toBeCloseTo(36164 / 22050, 12);
    expect(modelFrameToTime(142 * 10 + 5)).toBeCloseTo((36164 * 10 + 5 * 256) / 22050, 12);
    // ライブラリの frameToTime とのずれは小さい（±10ミリ秒以内）が、0 ではない
    let maxDiff = 0;
    for (let f = 0; f < 86 * 90; f++) maxDiff = Math.max(maxDiff, Math.abs(modelFrameToTime(f) - frameToTime(f)));
    expect(maxDiff).toBeGreaterThan(0.003);
    expect(maxDiff).toBeLessThan(0.012);
  });
});

describe('notesFromRaw', () => {
  it('旧設定（infer+melodia、ゴースト除去なし）なら以前の transcribe と同じ音になる（時刻は modelFrameToTime）', () => {
    const raw = fakeRaw(42);
    const minNoteMs = 60;
    const minFrames = Math.floor((minNoteMs / 1000) * 86);
    // 以前の transcribe の後半と同じ手順。ただしフレーム → 秒は区切りのずれを直した modelFrameToTime
    const lib = outputToNotesPoly(raw.frames, raw.onsets, 0.5, 0.3, minFrames)
      .map((n) => ({
        pitchMidi: n.pitchMidi,
        startTimeSeconds: modelFrameToTime(n.startFrame),
        durationSeconds: modelFrameToTime(n.startFrame + n.durationFrames) - modelFrameToTime(n.startFrame),
      }))
      .filter((n) => n.durationSeconds >= minNoteMs / 1000 - 0.5 / 86)
      .filter((n) => n.pitchMidi >= GUITAR_MIN_PITCH && n.pitchMidi <= GUITAR_MAX_PITCH)
      .map((n) => `${n.pitchMidi}@${(Math.max(0, n.startTimeSeconds) + 3).toFixed(6)}/${n.durationSeconds.toFixed(6)}`)
      .sort();
    const mine = notesFromRaw(raw, { inferOnsets: true, melodiaTrick: true, removeGhosts: false }, 3)
      .map((n) => `${n.pitch}@${n.start.toFixed(6)}/${n.duration.toFixed(6)}`)
      .sort();
    expect(mine).toEqual(lib);
  });

  it('時刻のずらし・ID・並び順・強さの範囲', () => {
    const raw = fakeRaw(3);
    const a = notesFromRaw(raw, { timeOffset: 10 });
    const b = notesFromRaw(raw, { timeOffset: 10 }, 20); // 引数が優先
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBe(a.length);
    b.forEach((n, i) => expect(n.start - 10).toBeCloseTo(a[i].start, 9));
    expect(new Set([...a, ...b].map((n) => n.id)).size).toBe(a.length + b.length);
    for (let i = 1; i < a.length; i++) expect(a[i].start).toBeGreaterThanOrEqual(a[i - 1].start);
    for (const n of a) {
      expect(n.start).toBeGreaterThanOrEqual(10);
      expect(n.velocity).toBeGreaterThanOrEqual(0);
      expect(n.velocity).toBeLessThanOrEqual(1);
      expect(n.pitch).toBeGreaterThanOrEqual(GUITAR_MIN_PITCH);
      expect(n.pitch).toBeLessThanOrEqual(GUITAR_MAX_PITCH);
    }
  });

  it('既定（ゴースト除去あり）は旧設定より音が少ないか同じ', () => {
    const raw = fakeRaw(9);
    const old = notesFromRaw(raw, { inferOnsets: true, melodiaTrick: true, removeGhosts: false });
    const now = notesFromRaw(raw);
    expect(now.length).toBeLessThanOrEqual(old.length);
  });

  it('空の表なら空', () => {
    expect(notesFromRaw({ frames: [], onsets: [], contours: [] })).toEqual([]);
  });
});
