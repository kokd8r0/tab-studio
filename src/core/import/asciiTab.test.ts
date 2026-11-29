import { describe, expect, it } from 'vitest';
import { looksLikeAsciiTab, parseAsciiTab, parseTabLine } from './asciiTab';

const SMOKE = `Smoke on the Water  BPM 120
e|----------------|----------------|
B|----------------|----------------|
G|-0---3---5------|-0---3---6-5----|
D|-0---3---5------|-0---3---6-5----|
A|----------------|----------------|
E|----------------|----------------|
`;

describe('parseTabLine', () => {
  it('TABの行と文章を見分ける', () => {
    expect(parseTabLine('e|---3---|')).not.toBeNull();
    expect(parseTabLine('Eb|--3-5--7--|')?.label).toBe('Eb');
    expect(parseTabLine('|--3--5--|---7---|')).not.toBeNull();
    expect(parseTabLine('Intro - play it slowly')).toBeNull();
    expect(parseTabLine('Am  C  G  F')).toBeNull();
    expect(parseTabLine('')).toBeNull();
  });
});

describe('parseAsciiTab', () => {
  it('6弦のTABを読み、小節の位置から時間を決める', () => {
    const r = parseAsciiTab(SMOKE);
    expect(r.bpm).toBe(120);
    const t = r.tracks[0];
    expect(t.instrument).toBe('guitar');
    expect(t.tuning).toEqual([64, 59, 55, 50, 45, 40]);
    // 和音（G弦とD弦が同じ列）は同じ時刻
    const first = t.notes.filter((n) => n.start === 0);
    expect(first.map((n) => [n.string, n.fret]).sort()).toEqual([[3, 0], [4, 0]]);
    expect(first.find((n) => n.string === 3)!.pitch).toBe(55);
    // 2小節目は 4拍目（2秒）から
    const bar2 = t.notes.filter((n) => n.start >= 2 - 1e-9);
    expect(bar2[0].start).toBeCloseTo(2);
    expect(bar2.some((n) => n.fret === 6)).toBe(true);
    // 16分のマスにそろっている
    for (const n of t.notes) expect(Math.abs(n.start / 0.125 - Math.round(n.start / 0.125))).toBeLessThan(1e-6);
  });

  it('2けたのフレットを読む', () => {
    const r = parseAsciiTab(`e|--12--15--|
B|----------|
G|----------|
D|----------|
A|----------|
E|----------|`);
    expect(r.tracks[0].notes.map((n) => n.fret)).toEqual([12, 15]);
  });

  it('弦の名前からドロップDを読み取る', () => {
    const r = parseAsciiTab(`e|--------|
B|--------|
G|--------|
D|--------|
A|--------|
D|-0---0--|`);
    expect(r.tracks[0].tuning[5]).toBe(38);
    expect(r.tracks[0].notes[0].pitch).toBe(38);
  });

  it('4弦はベースにする', () => {
    const r = parseAsciiTab(`G|------------|
D|------------|
A|-----2--4---|
E|-0-0--------|`);
    expect(r.tracks[0].instrument).toBe('bass');
    expect(r.tracks[0].tuning).toEqual([43, 38, 33, 28]);
    expect(r.tracks[0].notes[0].pitch).toBe(28);
  });

  it('段が何段あっても続けて並べ、間の文章は無視する', () => {
    const r = parseAsciiTab(`[Verse]
e|-0---|
B|-----|
G|-----|
D|-----|
A|-----|
E|-----|

Chorus (x2)
e|-3---|
B|-----|
G|-----|
D|-----|
A|-----|
E|-----|`);
    const ns = r.tracks[0].notes;
    expect(ns).toHaveLength(2);
    expect(ns[1].start).toBeGreaterThan(ns[0].start);
  });

  it('カポの書き込みを読む', () => {
    const r = parseAsciiTab(`Capo 2\n${SMOKE}`);
    expect(r.tracks[0].capo).toBe(2);
    expect(r.tracks[0].notes[0].pitch).toBe(55 + 2);
  });

  it('TABがなければ注意を返す', () => {
    const r = parseAsciiTab('こんにちは');
    expect(r.tracks).toHaveLength(0);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(looksLikeAsciiTab('こんにちは')).toBe(false);
    expect(looksLikeAsciiTab(SMOKE)).toBe(true);
  });

  it('ハンマリングなどの記号があっても数字を拾う', () => {
    const r = parseAsciiTab(`e|-5h7p5-----|
B|-------8b10-|
G|------------|
D|------------|
A|------------|
E|------------|`);
    expect(r.tracks[0].notes.map((n) => n.fret)).toEqual([5, 7, 5, 8, 10]);
  });

  it('1マス2文字で等間隔に書いたTAB（写真の読み取り結果）を正しい拍に置く', () => {
    const bar = (col: number, fret: string) => '-'.repeat(col) + fret + '-'.repeat(32 - col - fret.length);
    const r = parseAsciiTab(
      ['BPM 60', `e|${bar(2, '3')}|`, `B|${bar(8, '10')}|`, `G|${'-'.repeat(32)}|`, `D|${'-'.repeat(32)}|`, `A|${'-'.repeat(32)}|`, `E|${bar(0, '0')}|`].join('\n'),
      { strictColumns: true },
    );
    const ns = r.tracks[0].notes;
    expect(ns.map((n) => n.start)).toEqual([0, 0.25, 1]);
  });
});
