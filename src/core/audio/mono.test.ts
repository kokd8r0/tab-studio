import { describe, expect, it } from 'vitest';
import { enforceMonophonic } from './mono';
import type { NoteEvent } from '../types';

const n = (id: string, pitch: number, start: number, duration: number, velocity = 0.8, confidence?: number): NoteEvent => ({
  id,
  pitch,
  start,
  duration,
  velocity,
  confidence,
});

const maxOverlap = (notes: NoteEvent[]) => {
  const s = notes.slice().sort((a, b) => a.start - b.start);
  let worst = 0;
  for (let i = 1; i < s.length; i++) worst = Math.max(worst, s[i - 1].start + s[i - 1].duration - s[i].start);
  return worst;
};

describe('enforceMonophonic', () => {
  it('同時に始まった音から1つだけ残す', () => {
    const out = enforceMonophonic([n('a', 40, 1, 0.5, 0.9), n('b', 45, 1.01, 0.5, 0.5), n('c', 47, 1.02, 0.5, 0.4)]);
    expect(out.map((x) => x.id)).toEqual(['a']);
  });

  it('1オクターブ下がそこそこ鳴っていれば、下の音（基音）を選ぶ', () => {
    const out = enforceMonophonic([n('hi', 52, 2, 0.4, 0.9), n('lo', 40, 2.01, 0.4, 0.5)]);
    expect(out.map((x) => x.id)).toEqual(['lo']);
  });

  it('下の音がとても弱いときは上の音のまま', () => {
    const out = enforceMonophonic([n('hi', 52, 2, 0.4, 0.9), n('lo', 40, 2.01, 0.4, 0.2)]);
    expect(out.map((x) => x.id)).toEqual(['hi']);
  });

  it('前の音が鳴っている途中で次の音が来たら、前の音を短くする', () => {
    const out = enforceMonophonic([n('a', 40, 0, 1.0), n('b', 43, 0.5, 0.5)]);
    expect(out).toHaveLength(2);
    expect(out[0].duration).toBeCloseTo(0.5);
    expect(maxOverlap(out)).toBeLessThanOrEqual(1e-9);
  });

  it('途中に入ったとても弱くて自信の低い音は消す', () => {
    const out = enforceMonophonic([n('a', 40, 0, 1.0, 0.9, 0.9), n('ghost', 47, 0.4, 0.2, 0.2, 0.3), n('b', 43, 1.0, 0.5, 0.8, 0.9)]);
    expect(out.map((x) => x.id)).toEqual(['a', 'b']);
    expect(out[0].duration).toBeCloseTo(1.0);
  });

  it('手で直した音は消さず、短くもしない', () => {
    const fixedIds = new Set(['f']);
    const out = enforceMonophonic([n('f', 40, 0, 1.0, 0.3), n('x', 45, 0.01, 0.5, 0.9), n('y', 43, 0.5, 0.3)], {
      isFixed: (m) => fixedIds.has(m.id),
    });
    const f = out.find((m) => m.id === 'f')!;
    expect(f.duration).toBe(1.0);
    expect(out.some((m) => m.id === 'x')).toBe(false);
  });

  it('元の配列は書きかえない', () => {
    const src = [n('a', 40, 0, 1.0), n('b', 43, 0.5, 0.5)];
    enforceMonophonic(src);
    expect(src[0].duration).toBe(1.0);
  });

  it('ランダムな入力でも重なりが残らない', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const src: NoteEvent[] = [];
    for (let i = 0; i < 300; i++) src.push(n(`r${i}`, 28 + Math.floor(rnd() * 30), rnd() * 60, 0.05 + rnd() * 2, rnd(), rnd()));
    const out = enforceMonophonic(src);
    expect(maxOverlap(out)).toBeLessThanOrEqual(1e-9);
    expect(out.length).toBeGreaterThan(0);
  });
});
