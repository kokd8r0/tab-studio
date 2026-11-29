import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseScoreFile, isScoreFileName } from './scoreFile';
import { toMusicXML } from '../export/musicxml';
import type { Project } from '../types';

describe('parseScoreFile', () => {
  it('Guitar Pro（gp7）を読み、弦の番号をこのアプリの向きにする', async () => {
    const buf = readFileSync(new URL('./fixtures/test.gp', import.meta.url));
    const r = await parseScoreFile(new Uint8Array(buf));
    expect(r.title).toBe('Test');
    expect(r.bpm).toBe(90);
    const t = r.tracks[0];
    expect(t.tuning).toEqual([64, 59, 55, 50, 45, 40]);
    // 最初の音：6弦（いちばん太い弦）の開放 = E2(40)
    expect(t.notes[0]).toMatchObject({ string: 6, fret: 0, pitch: 40, start: 0 });
    // 4分音符 = 60/90 秒
    expect(t.notes[1].start).toBeCloseTo(60 / 90, 5);
    // 1弦（いちばん細い弦）の開放 = E4(64)
    expect(t.notes.find((n) => n.pitch === 64)!.string).toBe(1);
    for (const n of t.notes) expect(t.tuning[n.string - 1] + t.capo + n.fret).toBe(n.pitch);
  });

  it('このアプリが書き出した MusicXML を読み戻せる', async () => {
    const p: Project = {
      id: 'p', title: 'Round', createdAt: 0, updatedAt: 0, bpm: 120, timeSig: [4, 4], tuning: [64, 59, 55, 50, 45, 40], capo: 0, offset: 0,
      notes: [
        { id: 'a', pitch: 45, start: 0, duration: 0.5, velocity: 0.8, string: 5, fret: 0 },
        { id: 'b', pitch: 48, start: 0.5, duration: 0.5, velocity: 0.8, string: 5, fret: 3 },
        { id: 'c', pitch: 52, start: 1, duration: 1, velocity: 0.8, string: 4, fret: 2 },
      ],
    };
    const xml = toMusicXML(p);
    const r = await parseScoreFile(new TextEncoder().encode(xml));
    const notes = r.tracks.flatMap((t) => t.notes);
    expect(notes.map((n) => n.pitch)).toEqual([45, 48, 52]);
    expect(notes[1].start).toBeCloseTo(0.5, 3);
  });

  it('読めないファイルは分かりやすい言葉でエラーにする', async () => {
    await expect(parseScoreFile(new TextEncoder().encode('hello'))).rejects.toThrow(/読めませんでした/);
  });

  it('拡張子の判定', () => {
    expect(isScoreFileName('song.gp5')).toBe(true);
    expect(isScoreFileName('song.musicxml')).toBe(true);
    expect(isScoreFileName('song.mp3')).toBe(false);
  });
});
