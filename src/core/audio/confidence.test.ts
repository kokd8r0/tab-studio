// 確からしさ（confidence.ts）のテスト。AIモデルは使わない。
import { describe, expect, it } from 'vitest';
import {
  scoreConfidence,
  noteConfidence,
  rememberFeatures,
  CONFIDENCE_REVIEW_THRESHOLD,
  CONFIDENCE_DOUBTFUL_THRESHOLD,
} from './confidence';
import type { NoteEvent } from '../types';

let k = 0;
const n = (pitch: number, start: number, duration: number, velocity: number): NoteEvent => ({
  id: `t-${++k}`,
  pitch,
  start,
  duration,
  velocity,
});

describe('scoreConfidence', () => {
  it('0〜1 の値を全部の音に返す・しきい値の順番', () => {
    const notes = [n(60, 0, 0.3, 0.8), n(64, 0.5, 0.05, 0.1), n(67, 1, 2, 1)];
    const s = scoreConfidence(notes);
    expect(s.size).toBe(3);
    for (const v of s.values()) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(CONFIDENCE_DOUBTFUL_THRESHOLD).toBeLessThan(CONFIDENCE_REVIEW_THRESHOLD);
  });

  it('しっかりした音は高く、短くて弱い音は低い', () => {
    const good = n(60, 0, 0.4, 0.8);
    const bad = n(66, 1, 0.06, 0.25);
    const s = scoreConfidence([good, bad]);
    expect(s.get(good.id)!).toBeGreaterThan(0.8);
    expect(s.get(bad.id)!).toBeLessThan(CONFIDENCE_DOUBTFUL_THRESHOLD);
  });

  it('同時に鳴る強い音の弱いオクターブ上は要確認になる', () => {
    const root = n(47, 1, 0.5, 0.7);
    const ghost = n(59, 1, 0.25, 0.42);
    const alone = n(59, 5, 0.25, 0.42); // 同じ強さでも単独なら倍音扱いしない
    const s = scoreConfidence([root, ghost, alone]);
    expect(s.get(ghost.id)!).toBeLessThan(CONFIDENCE_REVIEW_THRESHOLD);
    expect(s.get(ghost.id)!).toBeLessThan(s.get(alone.id)!);
    expect(s.get(root.id)!).toBeGreaterThan(CONFIDENCE_REVIEW_THRESHOLD);
  });

  it('コードの中のオクターブは、単音のときほど下げない', () => {
    const single = [n(48, 0, 1, 0.75), n(60, 0, 1, 0.45)];
    const chord = [n(48, 0, 1, 0.75), n(52, 0.01, 1, 0.7), n(55, 0.02, 1, 0.65), n(60, 0, 1, 0.45)];
    const a = scoreConfidence(single).get(single[1].id)!;
    const b = scoreConfidence(chord).get(chord[3].id)!;
    expect(b).toBeGreaterThan(a);
  });

  it('同じ高さの音がちょうど終わった所から始まる音は少し下げる', () => {
    const prev = n(57, 0, 0.5, 0.7);
    const cont = n(57, 0.5, 0.3, 0.6);
    const gap = n(57, 3, 0.3, 0.6);
    const s = scoreConfidence([prev, cont, gap]);
    expect(s.get(cont.id)!).toBeLessThan(s.get(gap.id)!);
  });
});

describe('noteConfidence', () => {
  it('解析直後の音は前後を見た値（scoreConfidence と同じ）を返す', () => {
    const root = n(47, 1, 0.5, 0.7);
    const ghost = n(59, 1, 0.25, 0.42);
    rememberFeatures(
      [
        { id: root.id, onsetPeak: 0.95, source: 'onset' },
        { id: ghost.id, onsetPeak: 0.9, source: 'onset' },
      ],
      [root, ghost],
    );
    const s = scoreConfidence([root, ghost]);
    expect(noteConfidence(ghost)).toBeCloseTo(s.get(ghost.id)!, 9);
    expect(noteConfidence(ghost)).toBeLessThan(CONFIDENCE_REVIEW_THRESHOLD);
  });

  it('動かした音・知らない音は、その音だけ（強さ・長さ）で計算する', () => {
    const ghost = n(59, 1, 0.25, 0.42);
    rememberFeatures([{ id: ghost.id, onsetPeak: 0.9, source: 'onset' }], [n(47, 1, 0.5, 0.7), ghost]);
    const moved = { ...ghost, pitch: 60 };
    expect(noteConfidence(moved)).toBeGreaterThan(noteConfidence(ghost));
    const unknownStrong = n(64, 0, 0.5, 0.8);
    const unknownWeak = n(64, 0, 0.5, 0.3);
    expect(noteConfidence(unknownStrong)).toBeGreaterThan(noteConfidence(unknownWeak));
    expect(noteConfidence(unknownStrong)).toBeGreaterThan(CONFIDENCE_REVIEW_THRESHOLD);
  });

  it('出だしが弱い音は、強さが同じでも低くなる', () => {
    const a = n(64, 0, 0.3, 0.6);
    const b = n(64, 2, 0.3, 0.6);
    rememberFeatures(
      [
        { id: a.id, onsetPeak: 0.95, source: 'onset' },
        { id: b.id, onsetPeak: 0.35, source: 'onset' },
      ],
      [a, b],
    );
    expect(noteConfidence(b)).toBeLessThan(noteConfidence(a));
  });
});
