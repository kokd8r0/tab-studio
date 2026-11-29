import { describe, expect, it } from 'vitest';
import type { NoteEvent } from '../types';
import { chordName, chordTimeline } from './chords';

let seq = 0;
const note = (pitch: number, start: number, duration = 0.5, velocity = 0.8): NoteEvent => ({
  id: `c${seq++}`,
  pitch,
  start,
  duration,
  velocity,
});
/** ストローク：低い弦から少しずつずらして弾く */
const strum = (pitches: number[], t: number, dur = 1.0) => pitches.map((p, i) => note(p, t + i * 0.008, dur));

describe('chordName', () => {
  it('基本のオープンコード', () => {
    expect(chordName([48, 52, 55, 60, 64])).toBe('C'); // x32010
    expect(chordName([45, 52, 57, 60, 64])).toBe('Am'); // x02210
    expect(chordName([43, 47, 50, 55, 59, 67])).toBe('G'); // 320003
    expect(chordName([41, 48, 53, 57, 60, 65])).toBe('F'); // 133211 バレー
    expect(chordName([50, 57, 60, 66])).toBe('D7'); // xx0212
    expect(chordName([48, 52, 55, 59, 64])).toBe('Cmaj7'); // x32000
    expect(chordName([45, 52, 55, 60, 64])).toBe('Am7'); // x02010
    expect(chordName([40, 47, 52, 55, 59, 64])).toBe('Em');
  });
  it('パワーコード', () => {
    expect(chordName([40, 47, 52])).toBe('E5');
    expect(chordName([40, 47])).toBe('E5');
  });
  it('分数コード（ベースが根音でない）', () => {
    expect(chordName([47, 50, 55, 59])).toBe('G/B'); // x2003x
    expect(chordName([40, 48, 52, 55, 60])).toBe('C/E');
    expect(chordName([48, 52, 57, 60])).toBe('Am/C');
  });
  it('7th系・sus・dim など', () => {
    expect(chordName([47, 53, 57, 62])).toBe('Bm7-5'); // x2323x
    expect(chordName([50, 57, 62, 67])).toBe('Dsus4');
    expect(chordName([50, 57, 62, 64])).toBe('Dsus2');
    expect(chordName([48, 52, 55, 57])).toBe('C6');
    expect(chordName([48, 50, 52, 55])).toBe('Cadd9');
    expect(chordName([48, 52, 58, 62])).toBe('C9');
    expect(chordName([48, 51, 54])).toBe('Cdim');
    expect(chordName([48, 52, 56])).toBe('Caug');
    expect(chordName([46, 53, 58, 62, 65])).toBe('Bb'); // フラットで書く
    expect(chordName([42, 49, 54, 57, 61, 66])).toBe('F#m'); // シャープで書く
    expect(chordName([51, 58, 63, 67])).toBe('Eb');
  });
  it('コードにならないもの', () => {
    expect(chordName([60])).toBeNull();
    expect(chordName([60, 64])).toBeNull(); // 2音（5度でない）
    expect(chordName([60, 61, 62, 63])).toBeNull(); // 半音のかたまり
  });
});

describe('chordTimeline', () => {
  it('ストロークのコード進行。同じコードは1つにまとめる', () => {
    const notes = [
      ...strum([48, 52, 55, 60, 64], 0),
      ...strum([48, 52, 55, 60, 64], 1),
      ...strum([43, 47, 50, 55, 59, 67], 2),
      ...strum([45, 52, 57, 60, 64], 3),
    ];
    const tl = chordTimeline(notes);
    expect(tl.map((c) => c.name)).toEqual(['C', 'G', 'Am']);
    expect(tl[0].start).toBeCloseTo(0, 5);
    expect(tl[0].end).toBeCloseTo(2, 5);
    expect(tl[1].end).toBeCloseTo(3, 5);
    expect(tl[2].end).toBeCloseTo(4.032, 2); // 最後の音が終わる時刻
  });
  it('パワーコード E5', () => {
    const tl = chordTimeline(strum([40, 47, 52], 0, 0.3));
    expect(tl.map((c) => c.name)).toEqual(['E5']);
  });
  it('単音のメロディにはコード名をつけない', () => {
    const mel = [60, 62, 64, 65, 67, 65, 64, 62, 60, 64, 67, 72];
    const notes = mel.map((p, i) => note(p, i * 0.3, 0.3));
    expect(chordTimeline(notes)).toEqual([]);
  });
  it('低い音のメロディ（ベースライン風、短い音）にもつけない', () => {
    const mel = [40, 42, 44, 45, 47, 45, 44, 42];
    const notes = mel.map((p, i) => note(p, i * 0.25, 0.2));
    expect(chordTimeline(notes)).toEqual([]);
  });
  it('鳴らしっぱなしのアルペジオ（Am を1音ずつ）→ Am', () => {
    const notes = [45, 52, 57, 60].map((p, i) => note(p, i * 0.3, 1.5));
    const tl = chordTimeline(notes);
    expect(tl.map((c) => c.name)).toEqual(['Am']);
    expect(tl[0].start).toBeCloseTo(0, 5);
  });
  it('短い音のアルペジオ（C → Am）', () => {
    const c = [48, 52, 55, 60, 64, 60, 55, 52];
    const am = [45, 52, 57, 60, 64, 60, 57, 52];
    const notes = [...c, ...am].map((p, i) => note(p, i * 0.15, 0.12));
    const tl = chordTimeline(notes);
    expect(tl.map((x) => x.name)).toEqual(['C', 'Am']);
    expect(tl[1].start).toBeCloseTo(8 * 0.15, 5);
  });
  it('コードの中でベースを弾き分けても、コードは変えない', () => {
    // C を鳴らしたまま、ベースを C → G → C と弾く（オルタネイトベース）
    const notes = [...strum([48, 52, 55, 60, 64], 0, 2.0), note(43, 0.5, 0.4), note(48, 1.0, 0.4), note(43, 1.5, 0.4)];
    expect(chordTimeline(notes).map((c) => c.name)).toEqual(['C']);
  });
});
