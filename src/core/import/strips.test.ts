import { describe, expect, it } from 'vitest';
import { planCuts, stripCount } from './strips';

/** 余白40、段（高さ120）＋段間（60）を n 段。段の中には小さなすき間（8）もある */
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
    push(8, 0); // 五線とTABのあいだ
    push(62, 0.3);
    sys.push([a, rows.length]);
    if (i < n - 1) push(60, 0);
  }
  push(40, 0);
  return { rows, sys };
}

describe('planCuts', () => {
  it('段と段のあいだでだけ切る', () => {
    const { rows, sys } = page(6);
    const cuts = planCuts(rows, 3);
    expect(cuts).toHaveLength(2);
    for (const c of cuts) for (const [a, b] of sys) expect(c < a || c >= b).toBe(true);
  });
  it('1切れなら切らない・すき間がなければ切らない', () => {
    expect(planCuts(page(4).rows, 1)).toEqual([]);
    expect(planCuts(new Array(500).fill(0.2), 3)).toEqual([]);
  });
  it('切れ数の目安', () => {
    expect(stripCount(1273, 1800)).toBe(2);
    expect(stripCount(800, 600)).toBe(1);
    expect(stripCount(4000, 3000)).toBe(4);
  });
});
