import { describe, expect, it } from 'vitest';
import { findBands, packBands } from './strips';

/** 余白40、段（高さ120：中に8の細いすき間）＋段間60 を n 段 */
function page(n: number) {
  const rows: number[] = [];
  const push = (len: number, ink: number) => {
    for (let i = 0; i < len; i++) rows.push(ink);
  };
  push(40, 0);
  const sys: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const a = rows.length;
    push(50, 0.2);
    push(8, 0); // TABとリズムの棒のあいだ
    push(62, 0.3);
    sys.push([a, rows.length]);
    if (i < n - 1) push(60, 0);
  }
  push(40, 0);
  return { rows, sys };
}

describe('findBands', () => {
  it('段ごとに1つの帯（細いすき間では切らない）', () => {
    const { rows, sys } = page(5);
    const bands = findBands(rows);
    expect(bands).toHaveLength(5);
    bands.forEach((b, i) => {
      expect(b.a).toBeLessThanOrEqual(sys[i][0]);
      expect(b.b).toBeGreaterThanOrEqual(sys[i][1]);
    });
    // 帯どうしは重ならない
    for (let i = 1; i < bands.length; i++) expect(bands[i].a).toBeGreaterThanOrEqual(bands[i - 1].b);
  });
  it('リズムの棒だけの低い帯は、前の段にくっつける', () => {
    const rows = [...new Array(20).fill(0), ...new Array(80).fill(0.2), ...new Array(40).fill(0), ...new Array(10).fill(0.05), ...new Array(60).fill(0), ...new Array(80).fill(0.2), ...new Array(20).fill(0)];
    const bands = findBands(rows);
    expect(bands).toHaveLength(2);
    expect(bands[0].b).toBeGreaterThanOrEqual(150);
  });
  it('白紙なら帯なし、すき間がなければ1つ', () => {
    expect(findBands(new Array(100).fill(0))).toEqual([]);
    expect(findBands(new Array(300).fill(0.2))).toHaveLength(1);
  });
});

describe('packBands', () => {
  it('順番どおり、高さの上限までまとめる', () => {
    expect(packBands([100, 100, 100, 100, 100], 340, 16)).toEqual([[0, 1, 2], [3, 4]]);
    expect(packBands([500, 100], 340, 16)).toEqual([[0], [1]]);
  });
  it('105段（5段×21ページ）でも送る枚数が少なくて済む', () => {
    const heights = new Array(105).fill(270);
    const groups = packBands(heights, Math.floor(1.15e6 / 1000));
    expect(groups.length).toBeLessThanOrEqual(27);
    expect(groups.flat()).toEqual(heights.map((_, i) => i));
  });
});
