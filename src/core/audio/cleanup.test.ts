import { describe, it, expect } from 'vitest';
import { mergeRetriggers } from './cleanup';

const n = (id: string, pitch: number, start: number, duration: number, velocity: number) => ({ id, pitch, start, duration, velocity });

describe('mergeRetriggers', () => {
  it('鳴り続けの弱いゴーストは前の音にまとめる', () => {
    const r = mergeRetriggers([n('a', 69, 0, 0.3, 0.9), n('b', 69, 0.3, 0.3, 0.7), n('c', 72, 0.3, 0.5, 0.6)]);
    expect(r.map((x) => x.id)).toEqual(['a', 'c']);
    expect(r[0].duration).toBeCloseTo(0.6);
  });
  it('同じくらいの強さで弾き直した音は残す', () => {
    const r = mergeRetriggers([n('a', 67, 0, 0.3, 0.83), n('b', 67, 0.3, 0.3, 0.84)]);
    expect(r).toHaveLength(2);
  });
  it('間があいた同じ音は残す', () => {
    const r = mergeRetriggers([n('a', 64, 0, 0.2, 0.9), n('b', 64, 0.5, 0.2, 0.5)]);
    expect(r).toHaveLength(2);
  });
});
