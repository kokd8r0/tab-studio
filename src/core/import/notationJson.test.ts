import { describe, expect, it } from 'vitest';
import { eventQuarters, notationToScore, type NjPage } from './notationJson';

describe('eventQuarters', () => {
  it('音符の種類・付点・連符', () => {
    expect(eventQuarters({ d: 4 })).toBe(1);
    expect(eventQuarters({ d: 8 })).toBe(0.5);
    expect(eventQuarters({ d: 8, dot: 1 })).toBe(0.75);
    expect(eventQuarters({ d: 2, dot: 2 })).toBe(3.5);
    expect(eventQuarters({ d: 8, tup: 3 })).toBeCloseTo(1 / 3);
    expect(eventQuarters({ d: 1 })).toBe(4);
  });
});

describe('notationToScore', () => {
  const page: NjPage = {
    bpm: 60,
    strings: 6,
    tuning: ['E', 'B', 'G', 'D', 'A', 'E'],
    timeSig: [4, 4],
    bars: [
      {
        events: [
          { d: 2, notes: [{ s: 6, f: 0 }, { s: 4, f: 2 }] }, // 2分の和音
          { d: 8, dot: 1, notes: [{ s: 3, f: 2 }] }, // 付点8分
          { d: 16, notes: [{ s: 2, f: 3 }] },
          { d: 4, notes: [{ s: 2, f: 3 }] },
        ],
      },
      { events: [{ d: 1, notes: [{ s: 2, f: 3, tie: true }] }] }, // 前の音とタイ
    ],
  };

  it('並び順と音符の種類から位置と長さを決める（和音・付点・休符・タイ）', () => {
    const r = notationToScore([page]);
    const ns = r.tracks[0].notes;
    expect(r.bpm).toBe(60);
    expect(ns.map((n) => [n.string, n.fret, n.start, n.duration])).toEqual([
      [6, 0, 0, 2],
      [4, 2, 0, 2],
      [3, 2, 2, 0.75],
      [2, 3, 2.75, 0.25],
      [2, 3, 3, 1 + 4], // 4分 + タイでつながった全音符
    ]);
    expect(ns[0].pitch).toBe(40);
    expect(ns.every((n) => n.confidence === undefined)).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('合計が合わない小節は要確認にし、次の小節は拍子どおりの位置から', () => {
    const r = notationToScore([
      {
        timeSig: [4, 4],
        bars: [
          { events: [{ d: 4, notes: [{ s: 1, f: 0 }] }, { d: 4, notes: [{ s: 1, f: 1 }] }, { d: 4, notes: [{ s: 1, f: 2 }] }, { d: 4, notes: [{ s: 1, f: 3 }] }] },
          { events: [{ d: 4, notes: [{ s: 1, f: 5 }] }, { d: 4, notes: [{ s: 1, f: 5 }] }, { d: 2, notes: [{ s: 1, f: 5 }] }, { d: 4, notes: [{ s: 1, f: 5 }] }] }, // 5拍：ずれ
          { events: [{ d: 1, notes: [{ s: 1, f: 7 }] }] },
        ],
      },
    ], { bpm: 60 });
    const ns = r.tracks[0].notes;
    expect(ns.filter((n) => n.confidence === 0.3)).toHaveLength(4);
    expect(ns.find((n) => n.fret === 7)!.start).toBe(8);
    expect(r.warnings[0]).toMatch(/1 小節/);
  });

  it('1小節目が短ければ弱起として小節の終わりにそろえる', () => {
    const r = notationToScore([{ timeSig: [4, 4], bars: [{ events: [{ d: 4, notes: [{ s: 1, f: 0 }] }] }, { events: [{ d: 1, notes: [{ s: 1, f: 2 }] }] }] }], { bpm: 60 });
    const ns = r.tracks[0].notes;
    expect(ns[0].start).toBe(3);
    expect(ns[0].confidence).toBeUndefined();
    expect(ns[1].start).toBe(4);
  });

  it('何切れかに分けた答えをつなげる。4弦ならベース', () => {
    const p1: NjPage = { strings: 4, bpm: 120, bars: [{ events: [{ d: 1, notes: [{ s: 4, f: 0 }] }] }] };
    const p2: NjPage = { bars: [{ events: [{ d: 1, notes: [{ s: 3, f: 2 }] }] }] };
    const r = notationToScore([p1, p2]);
    expect(r.tracks[0].instrument).toBe('bass');
    expect(r.tracks[0].notes.map((n) => [n.pitch, n.start])).toEqual([[28, 0], [35, 2]]);
  });

  it('おかしな値は無視する', () => {
    const r = notationToScore([{ bars: [{ events: [{ d: 4, notes: [{ s: 9, f: 1 }, { s: 1, f: -2 }, { s: 1, f: 3 }] }, { d: 3 as never, notes: [] }] }] }]);
    expect(r.tracks[0].notes.map((n) => n.fret)).toEqual([3]);
  });
});

describe('実際の楽譜画像を読んだ答え（alphaTabで描いた6小節）', () => {
  // 1小節目：4分・8分・8分・2分の和音 / 2：付点8分・16分・4分休符・3連符×3・4分 / 3：2分＋タイの4分・4分
  // 4：全音符の和音 / 5：16分・16分・8分・4分・2分休符 / 6：4分×4
  const answer: NjPage = {
    bpm: 100, capo: null, strings: 6, tuning: ['E', 'B', 'G', 'D', 'A', 'E'], timeSig: [4, 4],
    bars: [
      { events: [{ d: 4, notes: [{ s: 6, f: 0 }] }, { d: 8, notes: [{ s: 6, f: 3 }] }, { d: 8, notes: [{ s: 6, f: 5 }] }, { d: 2, notes: [{ s: 4, f: 2 }, { s: 3, f: 2 }] }] },
      { events: [{ d: 8, dot: 1, notes: [{ s: 5, f: 3 }] }, { d: 16, notes: [{ s: 5, f: 5 }] }, { d: 4, rest: true }, { d: 8, tup: 3, notes: [{ s: 4, f: 5 }] }, { d: 8, tup: 3, notes: [{ s: 4, f: 7 }] }, { d: 8, tup: 3, notes: [{ s: 4, f: 5 }] }, { d: 4, notes: [{ s: 3, f: 7 }] }] },
      { events: [{ d: 2, notes: [{ s: 2, f: 5 }] }, { d: 4, notes: [{ s: 2, f: 5, tie: true }] }, { d: 4, notes: [{ s: 1, f: 3 }] }] },
      { events: [{ d: 1, notes: [{ s: 6, f: 0 }, { s: 5, f: 2 }, { s: 4, f: 2 }, { s: 3, f: 1 }, { s: 2, f: 0 }, { s: 1, f: 0 }] }] },
      { events: [{ d: 16, notes: [{ s: 1, f: 7 }] }, { d: 16, notes: [{ s: 1, f: 5 }] }, { d: 8, notes: [{ s: 1, f: 3 }] }, { d: 4, notes: [{ s: 2, f: 5 }] }, { d: 2, rest: true }] },
      { events: [{ d: 4, notes: [{ s: 5, f: 0 }] }, { d: 4, notes: [{ s: 5, f: 0 }] }, { d: 4, notes: [{ s: 5, f: 2 }] }, { d: 4, notes: [{ s: 5, f: 3 }] }] },
    ],
  };
  it('位置・長さ・タイが楽譜どおりになり、要確認の小節がない', () => {
    const r = notationToScore([answer]);
    const q = 60 / 100;
    const ns = r.tracks[0].notes;
    expect(r.warnings).toEqual([]);
    // 3連符の2つ目は 2小節目の2拍目＋1/3拍
    const trip = ns.filter((n) => n.string === 4 && n.start > 4 * q && n.start < 8 * q);
    expect(trip.map((n) => +(n.start / q).toFixed(3))).toEqual([6, 6.333, 6.667]);
    // タイでつながった 2弦5フレットは 3拍分
    const tied = ns.find((n) => n.string === 2 && n.fret === 5 && Math.abs(n.start - 8 * q) < 1e-6)!;
    expect(tied.duration / q).toBeCloseTo(3);
    // 6小節目の頭
    expect(ns.filter((n) => Math.abs(n.start - 20 * q) < 1e-6).map((n) => n.fret)).toEqual([0]);
    expect(ns).toHaveLength(5 + 6 + 2 + 6 + 4 + 4);
  });
  it('タイの先のフレットが書かれていなくても前の音をのばす', () => {
    const r = notationToScore([{ bpm: 60, timeSig: [4, 4], bars: [{ events: [{ d: 2, notes: [{ s: 2, f: 5 }] }, { d: 2, notes: [{ s: 2, tie: true } as never] }] }] }]);
    expect(r.tracks[0].notes).toHaveLength(1);
    expect(r.tracks[0].notes[0].duration).toBe(4);
  });
});

describe('印刷された小節番号', () => {
  const bar = (n: number, f: number) => ({ n, events: [{ d: 1, notes: [{ s: 1, f }] }] });
  it('抜けた小節は空け、2回読んだ小節は1回にする', () => {
    const r = notationToScore([{ bpm: 60, timeSig: [4, 4], bars: [bar(1, 1), bar(2, 2)] }, { bars: [bar(2, 2), bar(4, 4)] }]);
    const ns = r.tracks[0].notes;
    expect(ns.map((n) => [n.fret, n.start])).toEqual([[1, 0], [2, 4], [4, 12]]);
    expect(r.bars).toBe(4);
    expect(r.warnings.join()).toMatch(/1 小節あります/);
    expect(r.warnings.join()).toMatch(/2回/);
  });
});
