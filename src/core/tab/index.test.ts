import { describe, expect, it } from 'vitest';
import { STANDARD_TUNING, type NoteEvent, type TabNote } from '../types';
import { assignTab, candidates, groupChords, pitchName, reassignOne } from './index';

let seq = 0;
const note = (pitch: number, start: number, duration = 0.2, velocity = 0.8): NoteEvent => ({
  id: `n${seq++}`,
  pitch,
  start,
  duration,
  velocity,
});

/** 弦・フレットから出る音が元の音と一致するか */
const soundsRight = (t: TabNote, capo = 0) =>
  STANDARD_TUNING[t.string - 1] + capo + t.fret === t.pitch;

/** 開放弦を除いた押さえるフレットの幅 */
const span = (ts: TabNote[]) => {
  const f = ts.filter((t) => t.fret > 0).map((t) => t.fret);
  return f.length ? Math.max(...f) - Math.min(...f) : 0;
};

describe('pitchName', () => {
  it('names notes', () => {
    expect(pitchName(64)).toBe('E4');
    expect(pitchName(40)).toBe('E2');
    expect(pitchName(60)).toBe('C4');
    expect(pitchName(49)).toBe('C#3');
    expect(pitchName(69)).toBe('A4');
  });
});

describe('candidates', () => {
  it('E4: 5 positions with maxFret 22 (6弦24f excluded)', () => {
    const c = candidates(64, STANDARD_TUNING);
    expect(c).toEqual([
      { string: 1, fret: 0 },
      { string: 2, fret: 5 },
      { string: 3, fret: 9 },
      { string: 4, fret: 14 },
      { string: 5, fret: 19 },
    ]);
  });
  it('E4: all 6 positions with maxFret 24', () => {
    const c = candidates(64, STANDARD_TUNING, 0, 24);
    expect(c).toHaveLength(6);
    expect(c[5]).toEqual({ string: 6, fret: 24 });
  });
  it('out of range pitches have no candidates', () => {
    expect(candidates(39, STANDARD_TUNING)).toEqual([]);
    expect(candidates(64 + 23, STANDARD_TUNING)).toEqual([]);
    expect(candidates(64 + 22, STANDARD_TUNING)).toEqual([{ string: 1, fret: 22 }]);
  });
  it('capo: fret counted from the capo', () => {
    // カポ2 → 1弦開放は F#4(66)
    const c = candidates(66, STANDARD_TUNING, 2);
    expect(c[0]).toEqual({ string: 1, fret: 0 });
    // カポより下の音（E4）は1弦では出せない
    expect(candidates(64, STANDARD_TUNING, 2).find((p) => p.string === 1)).toBeUndefined();
    // E2 はカポ2では出せない
    expect(candidates(40, STANDARD_TUNING, 2)).toEqual([]);
  });
});

describe('groupChords', () => {
  it('groups notes within the window of the first note', () => {
    const g = groupChords([note(60, 0.0), note(64, 0.03), note(67, 0.05), note(72, 0.5)]);
    expect(g.map((x) => x.map((n) => n.pitch))).toEqual([[60, 64], [67], [72]]);
  });
  it('sorts by start and drops duplicate pitches (keeps the loudest)', () => {
    const quiet = note(60, 0.01, 0.2, 0.3);
    const loud = note(60, 0.0, 0.2, 0.9);
    const g = groupChords([quiet, note(55, 1), loud]);
    expect(g).toHaveLength(2);
    expect(g[0]).toEqual([loud]);
  });
  it('ties on velocity keep the longest', () => {
    const short = note(60, 0, 0.1, 0.5);
    const long = note(60, 0.02, 0.8, 0.5);
    expect(groupChords([short, long])[0]).toEqual([long]);
  });
});

describe('assignTab', () => {
  it('C major open chord gets the standard x32010 shape', () => {
    const chord = [48, 52, 55, 60, 64].map((p) => note(p, 0, 1));
    const tab = assignTab(chord);
    expect(tab).toHaveLength(5);
    expect(span(tab)).toBeLessThanOrEqual(4);
    expect(new Set(tab.map((t) => t.string)).size).toBe(5);
    const pos = Object.fromEntries(tab.map((t) => [pitchName(t.pitch), `${t.string}:${t.fret}`]));
    expect(pos).toEqual({ C3: '5:3', E3: '4:2', G3: '3:0', C4: '2:1', E4: '1:0' });
  });

  it('A minor pentatonic run at 5th position stays at frets 5–8', () => {
    // A2 C3 D3 E3 G3 A3 C4 D4 E4 G4 A4 C5 を上って下りる（2回）
    const up = [45, 48, 50, 52, 55, 57, 60, 62, 64, 67, 69, 72];
    const line = [...up, ...up.slice(0, -1).reverse()];
    const pitches = [...line, ...line];
    const notes = pitches.map((p, i) => note(p, i * 0.25, 0.2));
    const tab = assignTab(notes);
    expect(tab).toHaveLength(notes.length);
    for (const t of tab) {
      expect(t.fret, `${pitchName(t.pitch)} -> ${t.string}弦${t.fret}f`).toBeGreaterThanOrEqual(5);
      expect(t.fret).toBeLessThanOrEqual(8);
    }
    expect(tab.every((t) => soundsRight(t))).toBe(true);
  });

  it('a short open-position melody stays at the open position', () => {
    // E4 G4 E4 D4 C4 B3 … 開放弦付近で弾ける普通のメロディ
    const ps = [64, 67, 64, 62, 60, 59, 57, 59, 60];
    const tab = assignTab(ps.map((p, i) => note(p, i * 0.3)));
    for (const t of tab) expect(t.fret).toBeLessThanOrEqual(4);
  });

  it('locked notes keep their string/fret and locked flag', () => {
    const ns = [note(60, 0), note(62, 0.3), note(64, 0.6), note(65, 0.9)];
    const lockedE: TabNote = { ...ns[2], string: 3, fret: 9, locked: true };
    const tab = assignTab(ns, { locked: [lockedE] });
    const e = tab.find((t) => t.id === lockedE.id)!;
    expect(e.string).toBe(3);
    expect(e.fret).toBe(9);
    expect(e.locked).toBe(true);
    // まわりの音もロックされた位置に寄ってくる（9フレット付近）
    const f = tab.find((t) => t.id === ns[3].id)!;
    expect(f.fret).toBeGreaterThanOrEqual(5);
    // ロックされていない音には locked が付かない
    expect(tab.filter((t) => t.locked)).toHaveLength(1);
  });

  it('locked flag on the input notes is respected too', () => {
    const n = note(64, 0);
    const input: TabNote = { ...n, string: 2, fret: 5, locked: true };
    const tab = assignTab([input]);
    expect(tab[0]).toMatchObject({ string: 2, fret: 5, locked: true });
  });

  it('locked notes reserve their string inside a chord', () => {
    const ns = [note(55, 0), note(59, 0)]; // G3 B3
    // B3 を 3弦4f にロック → G3 は 3弦0f にできない
    const tab = assignTab(ns, { locked: [{ ...ns[1], string: 3, fret: 4, locked: true }] });
    const g = tab.find((t) => t.id === ns[0].id)!;
    expect(g.string).not.toBe(3);
    expect(soundsRight(g)).toBe(true);
  });

  it('capo: frets are relative to the capo', () => {
    // カポ2で D の形（xx0232）を弾くと実音は E: E3 B3 E4 G#4
    const chord = [52, 59, 64, 68].map((p) => note(p, 0, 1));
    const tab = assignTab(chord, { capo: 2 });
    expect(tab.every((t) => soundsRight(t, 2))).toBe(true);
    const pos = tab.map((t) => `${t.string}:${t.fret}`).sort();
    expect(pos).toEqual(['1:2', '2:3', '3:2', '4:0']);
  });

  it('drops unplayable pitches', () => {
    const tab = assignTab([note(30, 0), note(64, 0.5), note(100, 1)]);
    expect(tab.map((t) => t.pitch)).toEqual([64]);
  });

  it('chords with more than 6 notes drop the quietest notes', () => {
    const ps = [40, 45, 50, 55, 59, 64, 67, 71];
    const ns = ps.map((p, i) => note(p, 0, 1, i === 6 || i === 7 ? 0.1 : 0.9));
    const tab = assignTab(ns);
    expect(tab.length).toBeLessThanOrEqual(6);
    expect(new Set(tab.map((t) => t.string)).size).toBe(tab.length);
    expect(tab.map((t) => t.pitch)).not.toContain(67);
    expect(tab.map((t) => t.pitch)).not.toContain(71);
  });

  it('unplayable combination drops the least important note', () => {
    // 1弦でしか出ない音が2つ同時 → 弱い方を捨てる
    const a = note(84, 0, 0.5, 0.9); // C6 = 1弦20f のみ
    const b = note(85, 0, 0.5, 0.2); // C#6 = 1弦21f のみ
    const tab = assignTab([a, b]);
    expect(tab.map((t) => t.id)).toEqual([a.id]);
  });

  it('avoids a string that is still ringing (soft)', () => {
    // C3 を 5弦3f で長く鳴らしている間に D3 → 5弦5f ではなく 4弦0f へ
    const bass = note(48, 0, 2);
    const melody = note(50, 0.5, 0.3);
    const tab = assignTab([bass, melody]);
    const b = tab.find((t) => t.id === bass.id)!;
    const m = tab.find((t) => t.id === melody.id)!;
    expect(b.string).not.toBe(m.string);
  });

  it('every output note sounds right and chords use distinct strings (random)', () => {
    let s = 12345;
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const ns: NoteEvent[] = [];
    for (let i = 0; i < 400; i++) {
      ns.push(note(40 + Math.floor(rnd() * 46), Math.floor(rnd() * 100) * 0.1, rnd(), rnd()));
    }
    const tab = assignTab(ns);
    // 同じ高さの重複を除き、和音は最大6音 → それ以上は物理的に弾けない
    const playable = groupChords(ns).reduce((a, g) => a + Math.min(6, g.length), 0);
    expect(tab.length).toBeLessThanOrEqual(playable);
    // ランダムな和音は「6弦1f + 1弦21f」のような指の届かない組合せも多いので、多少は減る
    expect(tab.length).toBeGreaterThan(playable * 0.75);
    for (const t of tab) {
      expect(soundsRight(t)).toBe(true);
      expect(t.fret).toBeGreaterThanOrEqual(0);
      expect(t.fret).toBeLessThanOrEqual(22);
    }
    for (const g of groupChords(tab)) {
      const ts = g.map((n) => tab.find((t) => t.id === n.id)!);
      expect(new Set(ts.map((t) => t.string)).size).toBe(ts.length);
      expect(span(ts)).toBeLessThanOrEqual(5);
    }
  });

  it('empty input', () => {
    expect(assignTab([])).toEqual([]);
  });

  it('performance: 2000 random notes in < 1.5 s', () => {
    let s = 42;
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const ns: NoteEvent[] = [];
    let t = 0;
    for (let i = 0; i < 2000; i++) {
      // ときどき和音になるように、時間はあまり進めない
      t += rnd() < 0.4 ? 0.01 : rnd() * 0.3;
      ns.push(note(40 + Math.floor(rnd() * 47), t, rnd() * 1.5, rnd()));
    }
    const t0 = performance.now();
    const tab = assignTab(ns);
    const ms = performance.now() - t0;
    expect(tab.length).toBeGreaterThan(1500);
    expect(ms).toBeLessThan(1500);
  });
});

describe('reassignOne', () => {
  it('returns other positions, best fitting neighbors first', () => {
    // 5フレット付近で弾いているフレーズの中の E4
    const ctx = [note(60, 0), note(62, 0.25), note(64, 0.5), note(67, 0.75), note(69, 1.0)];
    const tab = assignTab(ctx);
    const e: TabNote = { ...tab[2], string: 1, fret: 0 };
    const all = tab.map((t) => (t.id === e.id ? e : t));
    const alts = reassignOne(e, all, STANDARD_TUNING, 0);
    expect(alts).not.toContainEqual({ string: 1, fret: 0 });
    expect(alts.length).toBe(4);
    expect(alts[0]).toEqual({ string: 2, fret: 5 });
    for (const p of alts) expect(STANDARD_TUNING[p.string - 1] + p.fret).toBe(64);
  });

  it('positions that collide with a simultaneous note come last', () => {
    const a: TabNote = { ...note(64, 0), string: 2, fret: 5 }; // E4
    const b: TabNote = { ...note(59, 0), string: 3, fret: 4 }; // B3（3弦を使用中）
    const alts = reassignOne(a, [a, b], STANDARD_TUNING, 0);
    expect(alts[alts.length - 1].string).toBe(3);
  });
});
