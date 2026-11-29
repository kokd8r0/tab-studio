import { describe, expect, it } from 'vitest';
import {
  BASS5_STANDARD_TUNING,
  BASS_STANDARD_TUNING,
  STANDARD_TUNING,
  type NoteEvent,
  type Project,
  type TabNote,
} from '../types';
import {
  beatsToSec,
  buildMeasures,
  estimateBpm,
  parseProject,
  quantize,
  secToBeats,
  serializeProject,
  toMeasures,
  toMusicXML,
  toPdf,
  valueTicks,
  ProjectParseError,
  type Measure,
} from './index';

let idc = 0;
function note(start: number, duration: number, string = 1, fret = 0, pitch?: number): TabNote {
  return {
    id: `n${idc++}`,
    pitch: pitch ?? STANDARD_TUNING[string - 1] + fret,
    start,
    duration,
    velocity: 0.8,
    string,
    fret,
  };
}

function project(notes: TabNote[], extra: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    title: 'Test',
    createdAt: 0,
    updatedAt: 0,
    bpm: 120,
    timeSig: [4, 4],
    tuning: STANDARD_TUNING.slice(),
    capo: 0,
    offset: 0,
    notes,
    ...extra,
  };
}

const P120 = { bpm: 120, offset: 0, timeSig: [4, 4] as [number, number] };

/** 各小節：イベントの長さの合計 = 小節の長さ、かつ音価と durTick が一致 */
function checkMeasures(ms: Measure[], ticksPerMeasure: number, grid = 4) {
  for (const m of ms) {
    expect(m.ticks).toBe(ticksPerMeasure);
    const sum = m.events.reduce((a, e) => a + e.durTick, 0);
    expect(sum).toBe(ticksPerMeasure);
    let pos = 0;
    for (const e of m.events) {
      expect(e.start).toBe(pos);
      pos += e.durTick;
      if (!e.measureRest) expect(valueTicks(e.type, e.dots, grid)).toBe(e.durTick);
    }
  }
}

describe('秒と拍', () => {
  it('secToBeats / beatsToSec は逆関数', () => {
    expect(secToBeats(1.5, 120, 0.5)).toBeCloseTo(2);
    expect(beatsToSec(2, 120, 0.5)).toBeCloseTo(1.5);
  });
});

describe('quantize', () => {
  it('bpm120 で 16分グリッドに丸める（1拍 = 0.5秒, 1ティック = 0.125秒）', () => {
    const q = quantize([note(0.01, 0.24), note(0.49, 0.5, 2), note(0.63, 0.1, 3)], P120);
    expect(q.map((n) => n.startTick)).toEqual([0, 4, 5]);
    expect(q.map((n) => n.durTick)).toEqual([2, 4, 1]);
  });

  it('offset を考慮する', () => {
    const q = quantize([note(1.0, 0.5)], { ...P120, offset: 0.5 });
    expect(q[0].startTick).toBe(4);
  });

  it('同じ弦の次の音を越えないように長さを切る、最低 1 ティック', () => {
    const q = quantize([note(0, 2.0, 1), note(0.5, 0.01, 1), note(0, 2.0, 2)], P120);
    const s1 = q.filter((n) => n.string === 1);
    expect(s1[0].durTick).toBe(4); // 次の音（tick 4）で切られる
    expect(s1[1].durTick).toBe(1); // 0.01秒 → 最低1
    expect(q.find((n) => n.string === 2)!.durTick).toBe(16); // 別の弦は切られない
  });

  it('offset より前の音は小節単位で前にずらす（弱起）', () => {
    const q = quantize([note(-0.25, 0.25), note(0, 0.5, 2)], P120);
    // 8分の弱起 → 1小節(16ティック)足される
    expect(q.map((n) => n.startTick)).toEqual([14, 16]);
  });

  it('1ティック以内の早弾きは 0 に寄せる', () => {
    const q = quantize([note(-0.1, 0.5)], P120);
    expect(q[0].startTick).toBe(0);
  });
});

describe('toMeasures', () => {
  it('どの小節も拍子ぴったり（4/4）', () => {
    const notes = [note(0, 0.5), note(0.5, 0.25, 2), note(0.75, 0.25, 3), note(1.25, 1.0, 1), note(2.6, 0.3, 4)];
    const ms = buildMeasures(project(notes));
    checkMeasures(ms, 16);
    expect(ms.length).toBe(2);
  });

  it('3/4 と 6/8 でも合計が合う', () => {
    const notes = [note(0, 0.75), note(0.75, 0.25, 2), note(1.0, 2.0, 3)];
    checkMeasures(buildMeasures(project(notes, { timeSig: [3, 4] })), 12);
    checkMeasures(buildMeasures(project(notes, { timeSig: [6, 8] })), 12);
  });

  it('付点4分 + 8分', () => {
    // 0〜1.5拍（付点4分）、1.5〜2拍（8分）、残りは2分休符
    const q = quantize([note(0, 0.75), note(0.75, 0.25, 2)], P120);
    const [m] = toMeasures(q, [4, 4]);
    expect(m.events.map((e) => [e.kind, e.type, e.dots])).toEqual([
      ['chord', 'quarter', 1],
      ['chord', 'eighth', 0],
      ['rest', 'half', 0],
    ]);
  });

  it('6/8 では付点4分の拍をまたがない', () => {
    // 6/8, grid 4 → 1小節 12ティック、拍 = 6ティック。tick 10 に音 → 休符は 付点4分 + 4分
    const q = quantize([note(1.25, 0.25)], { bpm: 120, offset: 0, timeSig: [6, 8] });
    const [m] = toMeasures(q, [6, 8]);
    expect(m.events.map((e) => [e.kind, e.type, e.dots])).toEqual([
      ['rest', 'quarter', 1],
      ['rest', 'quarter', 0],
      ['chord', 'eighth', 0],
    ]);
  });

  it('拍の途中から始まる音は拍の境目でタイになる', () => {
    // 8分休符のあと、0.5拍目から2拍ぶん（→ 8分 + 4分 + 8分 にタイで分かれる）
    const q = quantize([note(0.25, 1.0)], P120);
    const [m] = toMeasures(q, [4, 4]);
    checkMeasures([m], 16);
    const chordEv = m.events.filter((e) => e.kind === 'chord');
    expect(chordEv.map((e) => e.type)).toEqual(['eighth', 'quarter', 'eighth']);
    expect(chordEv[0].tieStart).toBe(true);
    expect(chordEv[0].tieStop).toBeFalsy();
    expect(chordEv[1].tieStart && chordEv[1].tieStop).toBe(true);
    expect(chordEv[2].tieStop).toBe(true);
    expect(chordEv[2].tieStart).toBeFalsy();
  });

  it('小節をまたぐ音はタイでつながる', () => {
    const q = quantize([note(1.5, 1.0)], P120); // 3拍目〜次の小節の1拍目まで
    const ms = toMeasures(q, [4, 4]);
    expect(ms.length).toBe(2);
    checkMeasures(ms, 16);
    const last1 = ms[0].events[ms[0].events.length - 1];
    const first2 = ms[1].events[0];
    expect(last1.kind).toBe('chord');
    expect(last1.tieStart).toBe(true);
    expect(first2.tieStop).toBe(true);
  });

  it('和音（同じ開始位置）は1つのイベントにまとまる', () => {
    const q = quantize([note(0, 0.5, 1, 0), note(0, 0.5, 2, 1), note(0, 0.5, 3, 0)], P120);
    const [m] = toMeasures(q, [4, 4]);
    expect(m.events[0].notes.length).toBe(3);
  });

  it('空の小節は全休符', () => {
    const q = quantize([note(4.0, 0.5)], P120); // 3小節目
    const ms = toMeasures(q, [4, 4]);
    expect(ms.length).toBe(3);
    expect(ms[0].events).toHaveLength(1);
    expect(ms[0].events[0].measureRest).toBe(true);
    checkMeasures(ms, 16);
  });

  it('音がなくても1小節返す', () => {
    const ms = toMeasures([], [4, 4]);
    expect(ms).toHaveLength(1);
    expect(ms[0].events[0].measureRest).toBe(true);
  });
});

describe('estimateBpm', () => {
  function pattern(bpm: number, beats: number, sub: number[]): NoteEvent[] {
    const T = 60 / bpm;
    const out: NoteEvent[] = [];
    for (let b = 0; b < beats; b++)
      for (const s of sub) out.push({ id: `${b}-${s}`, pitch: 60, start: 0.3 + (b + s) * T, duration: 0.1, velocity: 0.8 });
    return out;
  }
  it('4分音符の連続', () => {
    expect(Math.abs(estimateBpm(pattern(120, 32, [0])) - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs(estimateBpm(pattern(90, 32, [0])) - 90)).toBeLessThanOrEqual(1);
  });
  it('8分が混じっても拍を選ぶ', () => {
    expect(Math.abs(estimateBpm(pattern(100, 32, [0, 0.5])) - 100)).toBeLessThanOrEqual(1);
  });
  it('音が少ないときは 120', () => {
    expect(estimateBpm([])).toBe(120);
  });
});

// ── 小さな XML チェッカー（パーサを入れずに、タグの対応と書式を確かめる）
function checkWellFormed(xml: string): void {
  let s = xml.replace(/^<\?xml[^?]*\?>/, '').replace(/<!DOCTYPE[^>]*>/, '');
  const stack: string[] = [];
  const re = /<(\/?)([A-Za-z_][\w.\-:]*)((?:\s+[\w.\-:]+\s*=\s*"[^"<]*")*)\s*(\/?)>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let roots = 0;
  while ((m = re.exec(s))) {
    const text = s.slice(last, m.index);
    if (/[<>]/.test(text)) throw new Error(`タグの外に < か > があります: ${text.slice(0, 40)}`);
    if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text)) throw new Error(`& がエスケープされていません: ${text.slice(0, 40)}`);
    if (stack.length === 0 && text.trim()) throw new Error('ルートの外に文字があります');
    const [, close, name, , self] = m;
    if (close) {
      const top = stack.pop();
      if (top !== name) throw new Error(`閉じタグが合いません: <${top}> と </${name}>`);
    } else if (!self) {
      if (stack.length === 0) roots++;
      stack.push(name);
    } else if (stack.length === 0) roots++;
    last = re.lastIndex;
  }
  const rest = s.slice(last);
  if (/[<>]/.test(rest)) throw new Error(`解析できない部分があります: ${rest.slice(0, 40)}`);
  if (stack.length) throw new Error(`閉じられていないタグ: ${stack.join(',')}`);
  if (roots !== 1) throw new Error(`ルート要素が ${roots} 個あります`);
}

describe('toMusicXML', () => {
  const notes = [
    note(0, 0.5, 6, 3), // G2
    note(0, 0.5, 1, 3), // G4（和音）
    note(0.5, 1.5, 2, 1), // タイを含む
    note(2.25, 0.25, 3, 2),
  ];
  const p = project(notes, { title: 'テスト <曲> & "A" \'B\'', artist: 'R&B', capo: 2 });
  const xml = toMusicXML(p);

  it('整形式（タグが正しく閉じている・エスケープされている）', () => {
    expect(() => checkWellFormed(xml)).not.toThrow();
    expect(xml).toContain('<work-title>テスト &lt;曲&gt; &amp; &quot;A&quot; &apos;B&apos;</work-title>');
  });
  it('TAB 譜として必要な要素がある', () => {
    expect(xml).toContain('<score-partwise version="4.0">');
    expect(xml).toContain('<sign>TAB</sign>');
    expect(xml).toContain('<staff-lines>6</staff-lines>');
    expect(xml).toContain('<staff-tuning line="1"><tuning-step>E</tuning-step><tuning-octave>2</tuning-octave></staff-tuning>');
    expect(xml).toContain('<staff-tuning line="6"><tuning-step>E</tuning-step><tuning-octave>4</tuning-octave></staff-tuning>');
    expect(xml).toContain('<capo>2</capo>');
    expect(xml).toContain('<string>6</string><fret>3</fret>');
    expect(xml).toContain('<string>1</string><fret>3</fret>');
    expect(xml).toContain('<chord/>');
    expect(xml).toContain('<tie type="start"/>');
    expect(xml).toContain('<tied type="stop"/>');
    expect(xml).toContain('<rest/>');
    expect(xml).toContain('<sound tempo="120"/>');
    expect(xml).toContain('<divisions>4</divisions>');
    expect(xml).not.toContain('<transpose>');
  });
  it('音の高さは実音（開放 + カポ + フレット）', () => {
    // 6弦3フレット + カポ2 = 40+2+3 = 45 = A2
    expect(xml).toContain('<pitch><step>A</step><octave>2</octave></pitch>');
  });
  it('各小節の duration 合計 = 16（4/4, divisions 4）', () => {
    const measures = xml.split('<measure ').slice(1);
    for (const m of measures) {
      let sum = 0;
      for (const note of m.split('<note>').slice(1)) {
        if (note.startsWith('<chord/>')) continue;
        sum += Number(/<duration>(\d+)<\/duration>/.exec(note)![1]);
      }
      expect(sum).toBe(16);
    }
  });
  it('空のプロジェクトでも整形式', () => {
    const x = toMusicXML(project([], { title: '' }));
    expect(() => checkWellFormed(x)).not.toThrow();
    expect(x).toContain('<rest measure="yes"/>');
  });
});

describe('toPdf', () => {
  it('Node でも %PDF から始まる Blob を返す（日本語タイトルでも落ちない）', async () => {
    const notes: TabNote[] = [];
    // 何ページかになるくらい音を作る
    for (let i = 0; i < 400; i++) notes.push(note(i * 0.25, 0.25, (i % 6) + 1, i % 15));
    const blob = await toPdf(project(notes, { title: '夜に駆ける', artist: 'YOASOBI', capo: 1 }));
    expect(blob.size).toBeGreaterThan(1000);
    expect(blob.type).toBe('application/pdf');
    const head = new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()).slice(0, 5));
    expect(head).toBe('%PDF-');
  });
  it('音がなくても作れる', async () => {
    const blob = await toPdf(project([]));
    expect(blob.size).toBeGreaterThan(500);
  });
});

describe('serializeProject / parseProject', () => {
  it('往復しても同じ', () => {
    const p = project([{ ...note(0.5, 0.25, 2, 5), locked: true }], { artist: 'X', range: { start: 1, end: 9 }, audioName: 'a.m4a' });
    const text = serializeProject(p);
    expect(JSON.parse(text)).toMatchObject({ format: 'tab-studio', version: 1 });
    expect(parseProject(text)).toEqual(p);
  });
  it('JSON でない', () => {
    expect(() => parseProject('hello')).toThrow(ProjectParseError);
    expect(() => parseProject('hello')).toThrow(/JSON/);
  });
  it('他の形式・新しいバージョン', () => {
    expect(() => parseProject(JSON.stringify({ format: 'other', version: 1, project: {} }))).toThrow(/TAB Studio/);
    expect(() => parseProject(JSON.stringify({ format: 'tab-studio', version: 99, project: {} }))).toThrow(/新しいバージョン/);
  });
  it('おかしな値は場所つきで知らせる', () => {
    const bad = { format: 'tab-studio', version: 1, project: { bpm: -5, notes: [{ pitch: 60, start: 0, duration: 1, string: 9, fret: 0 }] } };
    try {
      parseProject(JSON.stringify(bad));
      throw new Error('通ってしまった');
    } catch (e) {
      expect(e).toBeInstanceOf(ProjectParseError);
      const msg = (e as Error).message;
      expect(msg).toMatch(/bpm/);
      expect(msg).toMatch(/1番目の音/);
      expect(msg).toMatch(/string/);
      expect((e as ProjectParseError).problems.length).toBe(2);
    }
  });
  it('足りない項目はふつうの値で補う', () => {
    const p = parseProject(JSON.stringify({ notes: [] }));
    expect(p.title).toBe('無題');
    expect(p.bpm).toBe(120);
    expect(p.timeSig).toEqual([4, 4]);
    expect(p.tuning).toEqual(STANDARD_TUNING);
  });
});

// ───────────────────────── ベース ─────────────────────────

/** ベースの音（弦・フレットから実音を計算） */
function bnote(start: number, duration: number, string: number, fret: number, tuning = BASS_STANDARD_TUNING): TabNote {
  return { id: `b${idc++}`, pitch: tuning[string - 1] + fret, start, duration, velocity: 0.8, string, fret };
}

/** PDF の中で、左端（x = 15mm = 42.52pt）から引いた横線の本数を数える */
async function countStaffLines(blob: Blob): Promise<number> {
  const lines = new TextDecoder('latin1').decode(new Uint8Array(await blob.arrayBuffer())).split('\n');
  let count = 0;
  for (let i = 0; i + 1 < lines.length; i++) {
    const a = /^([\d.]+) ([\d.]+) m$/.exec(lines[i]);
    const b = /^([\d.]+) ([\d.]+) l$/.exec(lines[i + 1]);
    if (!a || !b) continue;
    if (Math.abs(+a[1] - 42.52) < 0.01 && a[2] === b[2] && +b[1] > +a[1]) count++;
  }
  return count;
}

describe('bass: toMusicXML', () => {
  const p = project(
    [bnote(0, 0.5, 4, 0), bnote(0.5, 0.5, 4, 3), bnote(1, 0.5, 3, 2), bnote(1.5, 0.5, 2, 0), bnote(1.5, 0.5, 1, 2)],
    { instrument: 'bass', tuning: BASS_STANDARD_TUNING.slice(), title: 'Bass & Line' },
  );
  const xml = toMusicXML(p);

  it('整形式で、パート名は Bass、線は4本', () => {
    expect(() => checkWellFormed(xml)).not.toThrow();
    expect(xml).toContain('<part-name>Bass</part-name>');
    expect(xml).not.toContain('<part-name>Guitar</part-name>');
    expect(xml).toContain('<sign>TAB</sign>');
    expect(xml).toContain('<staff-lines>4</staff-lines>');
    expect(xml).toContain('<midi-program>34</midi-program>');
  });
  it('staff-tuning は4つ（line 1 = 4弦 E1、line 4 = 1弦 G2）', () => {
    expect(xml.match(/<staff-tuning /g)).toHaveLength(4);
    expect(xml).toContain('<staff-tuning line="1"><tuning-step>E</tuning-step><tuning-octave>1</tuning-octave></staff-tuning>');
    expect(xml).toContain('<staff-tuning line="4"><tuning-step>G</tuning-step><tuning-octave>2</tuning-octave></staff-tuning>');
    expect(xml).not.toContain('line="5"><tuning');
  });
  it('音の高さは実音（4弦3f = G1）', () => {
    expect(xml).toContain('<string>4</string><fret>3</fret>');
    expect(xml).toContain('<pitch><step>G</step><octave>1</octave></pitch>');
    expect(xml).toContain('<pitch><step>E</step><octave>1</octave></pitch>');
  });
  it('5弦ベースは線5本・staff-tuning 5つ（line 1 = B0）', () => {
    const x5 = toMusicXML(
      project([bnote(0, 1, 5, 0, BASS5_STANDARD_TUNING)], { instrument: 'bass', tuning: BASS5_STANDARD_TUNING.slice() }),
    );
    expect(() => checkWellFormed(x5)).not.toThrow();
    expect(x5).toContain('<staff-lines>5</staff-lines>');
    expect(x5.match(/<staff-tuning /g)).toHaveLength(5);
    expect(x5).toContain('<staff-tuning line="1"><tuning-step>B</tuning-step><tuning-octave>0</tuning-octave></staff-tuning>');
    expect(x5).toContain('<string>5</string><fret>0</fret>');
  });
  it('instrument がないプロジェクトは今までどおりギター（6本線）', () => {
    const g = toMusicXML(project([note(0, 1, 6, 0)]));
    expect(g).toContain('<part-name>Guitar</part-name>');
    expect(g).toContain('<staff-lines>6</staff-lines>');
    expect(g.match(/<staff-tuning /g)).toHaveLength(6);
  });
});

describe('bass: toPdf', () => {
  it('4弦ベースの PDF が作れて、線は4本', async () => {
    const notes: TabNote[] = [];
    for (let i = 0; i < 64; i++) notes.push(bnote(i * 0.5, 0.5, (i % 4) + 1, i % 8));
    const blob = await toPdf(project(notes, { instrument: 'bass', tuning: BASS_STANDARD_TUNING.slice(), title: 'ベースライン' }));
    expect(blob.size).toBeGreaterThan(1000);
    const head = new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()).slice(0, 5));
    expect(head).toBe('%PDF-');
    // 1段＝4本。空のプロジェクト（1段だけ）で数える
    const empty = await toPdf(project([], { instrument: 'bass', tuning: BASS_STANDARD_TUNING.slice() }));
    expect(await countStaffLines(empty)).toBe(4);
  });
  it('5弦は5本、ギターは6本', async () => {
    const b5 = await toPdf(project([], { instrument: 'bass', tuning: BASS5_STANDARD_TUNING.slice() }));
    expect(await countStaffLines(b5)).toBe(5);
    const g = await toPdf(project([]));
    expect(await countStaffLines(g)).toBe(6);
  });
});

describe('bass: serializeProject / parseProject', () => {
  it("instrument: 'bass' の往復", () => {
    const p = project([bnote(0, 0.5, 4, 1), { ...bnote(0.5, 0.5, 3, 3), locked: true }], {
      instrument: 'bass',
      tuning: BASS_STANDARD_TUNING.slice(),
    });
    const back = parseProject(serializeProject(p));
    expect(back).toEqual(p);
    expect(back.instrument).toBe('bass');
  });
  it('5弦ベースの往復（5弦の音も読める）', () => {
    const p = project([bnote(0, 0.5, 5, 0, BASS5_STANDARD_TUNING)], { instrument: 'bass', tuning: BASS5_STANDARD_TUNING.slice() });
    expect(parseProject(serializeProject(p))).toEqual(p);
  });
  it('弦番号はチューニングの弦の数まで', () => {
    const bad = { instrument: 'bass', tuning: BASS_STANDARD_TUNING, notes: [{ pitch: 40, start: 0, duration: 1, string: 5, fret: 0 }] };
    expect(() => parseProject(JSON.stringify(bad))).toThrow(/string は 1〜4/);
  });
  it('チューニングは 4〜7 本', () => {
    expect(() => parseProject(JSON.stringify({ tuning: [43, 38, 33], notes: [] }))).toThrow(/tuning/);
    expect(() => parseProject(JSON.stringify({ tuning: [64, 59, 55, 50, 45, 40, 35, 30], notes: [] }))).toThrow(/tuning/);
    expect(parseProject(JSON.stringify({ tuning: [64, 59, 55, 50, 45, 40, 35], notes: [] })).tuning).toHaveLength(7);
  });
  it('おかしな instrument はエラー、なければギター扱い（instrument は付けない）', () => {
    expect(() => parseProject(JSON.stringify({ instrument: 'drums', notes: [] }))).toThrow(/instrument/);
    const g = parseProject(JSON.stringify({ notes: [] }));
    expect(g.instrument).toBeUndefined();
    expect(g.tuning).toEqual(STANDARD_TUNING);
  });
  it('bass でチューニングが書かれていなければ 4弦レギュラー', () => {
    const b = parseProject(JSON.stringify({ instrument: 'bass', notes: [] }));
    expect(b.tuning).toEqual(BASS_STANDARD_TUNING);
  });
});
