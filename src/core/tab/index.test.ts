import { describe, expect, it } from 'vitest';
import {
  BASS5_STANDARD_TUNING,
  BASS_STANDARD_TUNING,
  STANDARD_TUNING,
  instrumentRange,
  type NoteEvent,
  type TabNote,
  type Tuning,
} from '../types';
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

// ───────────────────────── ベース ─────────────────────────

const B4 = BASS_STANDARD_TUNING; // G2 D2 A1 E1
const B5 = BASS5_STANDARD_TUNING; // G2 D2 A1 E1 B0
const soundsRightOn = (t: TabNote, tuning: Tuning, capo = 0) =>
  tuning[t.string - 1] + capo + t.fret === t.pitch;

describe('bass: candidates', () => {
  it('E1 (MIDI 28) is only the open 4th string on a 4-string bass', () => {
    expect(candidates(28, B4)).toEqual([{ string: 4, fret: 0 }]);
  });
  it('G2 (MIDI 43): 4 positions; default maxFret for bass is 20', () => {
    expect(candidates(43, B4)).toEqual([
      { string: 1, fret: 0 },
      { string: 2, fret: 5 },
      { string: 3, fret: 10 },
      { string: 4, fret: 15 },
    ]);
    // 1弦20f（D#4 = 63）まで。21f は出ない
    expect(candidates(63, B4)).toEqual([{ string: 1, fret: 20 }]);
    expect(candidates(64, B4)).toEqual([]);
  });
  it('5-string: B0 (23) only on string 5', () => {
    expect(candidates(23, B5)).toEqual([{ string: 5, fret: 0 }]);
    expect(candidates(28, B5)).toEqual([
      { string: 4, fret: 0 },
      { string: 5, fret: 5 },
    ]);
  });
  it('instrumentRange', () => {
    expect(instrumentRange(B4)).toEqual({ min: 28, max: 63 });
    expect(instrumentRange(B5, 0, 20)).toEqual({ min: 23, max: 63 });
    expect(instrumentRange(STANDARD_TUNING)).toEqual({ min: 40, max: 86 });
    expect(instrumentRange(STANDARD_TUNING, 2)).toEqual({ min: 42, max: 86 });
  });
});

describe('bass: assignTab', () => {
  it('a walking bass line in F stays in one (low) position', () => {
    // F A C D | B♭ D F G | C E G A | F C F
    const ps = [29, 33, 36, 38, 34, 38, 41, 43, 36, 40, 43, 45, 41, 36, 29];
    const tab = assignTab(ps.map((p, i) => note(p, i * 0.5, 0.45)), { tuning: B4 });
    expect(tab).toHaveLength(ps.length);
    expect(tab.every((t) => soundsRightOn(t, B4))).toBe(true);
    expect(tab.every((t) => t.string >= 1 && t.string <= 4)).toBe(true);
    // 押さえるフレットが全部「手を動かさずに届く」4フレットの中
    expect(span(tab)).toBeLessThanOrEqual(3);
    for (const t of tab) expect(t.fret).toBeLessThanOrEqual(4);
    // F1 は 4弦1f
    expect(tab[0]).toMatchObject({ string: 4, fret: 1 });
  });

  it('instrument is inferred from the tuning length, or can be given explicitly', () => {
    const ns = [note(29, 0), note(33, 0.5), note(36, 1)];
    const a = assignTab(ns, { tuning: B4 });
    const b = assignTab(ns, { tuning: B4, instrument: 'bass' });
    expect(a.map((t) => `${t.string}:${t.fret}`)).toEqual(b.map((t) => `${t.string}:${t.fret}`));
  });

  it('5-string: low B notes use string 5', () => {
    const ps = [23, 24, 26, 28, 26, 24, 23]; // B0 C1 D1 E1 D1 C1 B0
    const tab = assignTab(ps.map((p, i) => note(p, i * 0.5)), { tuning: B5 });
    expect(tab).toHaveLength(ps.length);
    expect(tab.every((t) => soundsRightOn(t, B5))).toBe(true);
    for (const t of tab) if (t.pitch < 28) expect(t.string).toBe(5);
    expect(tab[0]).toMatchObject({ string: 5, fret: 0 });
  });

  it('prefers the open string, and avoids the thickest string high up', () => {
    // 5弦ベースの E1 は 5弦5f より 4弦開放
    expect(assignTab([note(28, 0)], { tuning: B5 })[0]).toMatchObject({ string: 4, fret: 0 });
    // C2 は 4弦8f ではなく 3弦3f
    expect(assignTab([note(36, 0)], { tuning: B4 })[0]).toMatchObject({ string: 3, fret: 3 });
  });

  it('notes out of the bass range are dropped', () => {
    const tab = assignTab([note(27, 0), note(28, 0.5), note(63, 1), note(64, 1.5)], { tuning: B4 });
    expect(tab.map((t) => t.pitch)).toEqual([28, 63]);
    const tab5 = assignTab([note(22, 0), note(23, 0.5)], { tuning: B5 });
    expect(tab5.map((t) => t.pitch)).toEqual([23]);
  });

  it('chords never use more strings than the bass has; span ≤ 4', () => {
    const ns = [28, 33, 38, 43, 47].map((p, i) => note(p, 0, 1, i === 4 ? 0.1 : 0.9));
    const tab = assignTab(ns, { tuning: B4 });
    expect(tab.length).toBeLessThanOrEqual(4);
    expect(new Set(tab.map((t) => t.string)).size).toBe(tab.length);
    expect(tab.map((t) => t.pitch)).not.toContain(47);
    // ランダムでも：弦は 1〜4、指の幅は 4 まで
    let s = 7;
    const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const rs: NoteEvent[] = [];
    for (let i = 0; i < 300; i++) rs.push(note(28 + Math.floor(rnd() * 36), Math.floor(rnd() * 80) * 0.1, rnd(), rnd()));
    const rt = assignTab(rs, { tuning: B4 });
    expect(rt.length).toBeGreaterThan(0);
    for (const t of rt) {
      expect(soundsRightOn(t, B4)).toBe(true);
      expect(t.string).toBeGreaterThanOrEqual(1);
      expect(t.string).toBeLessThanOrEqual(4);
      expect(t.fret).toBeLessThanOrEqual(20);
    }
    for (const g of groupChords(rt)) {
      const ts = g.map((n) => rt.find((t) => t.id === n.id)!);
      expect(new Set(ts.map((t) => t.string)).size).toBe(ts.length);
      expect(span(ts)).toBeLessThanOrEqual(4);
    }
  });

  it('locks on a string the bass does not have are ignored', () => {
    const n = note(33, 0); // A1
    const tab = assignTab([{ ...n, string: 6, fret: 5, locked: true } as TabNote], { tuning: B4 });
    expect(tab).toHaveLength(1);
    expect(tab[0].string).toBeLessThanOrEqual(4);
    expect(soundsRightOn(tab[0], B4)).toBe(true);
  });

  it('reassignOne works with 4 strings', () => {
    const a: TabNote = { ...note(43, 0), string: 1, fret: 0 }; // G2
    const alts = reassignOne(a, [a], B4);
    expect(alts).toHaveLength(3);
    expect(alts[0]).toEqual({ string: 2, fret: 5 });
    for (const p of alts) expect(B4[p.string - 1] + p.fret).toBe(43);
  });
});
