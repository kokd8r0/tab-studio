// リズム処理：秒 → 拍 → 「ティック」（拍を細かく割った目盛り）→ 小節と音符の長さ
//
// 用語メモ（初心者向け）
// - 拍（beat）… この app では「四分音符1つ」を1拍とする。bpm も四分音符/分。
// - grid … 1拍をいくつに分けるか。4 なら 16分音符が最小単位（1ティック = 16分音符）。
//   使えるのは 1, 2, 4, 8 のどれか（2のべき乗でないと音符の長さで表せないため）。
// - ティック（tick）… 1/grid 拍。MusicXML の divisions もこの値にそろえる。

import type { NoteEvent, Project, TabNote } from '../types';

// ───────────────────────── 秒 ⇔ 拍 ─────────────────────────

/** 秒 → 拍（offset 秒が 0 拍目 = 1小節目の1拍目） */
export function secToBeats(t: number, bpm: number, offset: number): number {
  return ((t - offset) * bpm) / 60;
}

/** 拍 → 秒（secToBeats の逆） */
export function beatsToSec(b: number, bpm: number, offset: number): number {
  return offset + (b * 60) / bpm;
}

// ───────────────────────── 量子化 ─────────────────────────

/** 量子化（グリッドに合わせた）音。startTick/durTick はティック単位 */
export type QNote = TabNote & { startTick: number; durTick: number };

type RhythmProject = Pick<Project, 'bpm' | 'offset' | 'timeSig'>;

const ALLOWED_GRIDS = [1, 2, 4, 8];

function checkGrid(grid: number): void {
  if (!ALLOWED_GRIDS.includes(grid)) {
    throw new Error(`grid は 1, 2, 4, 8 のどれかにしてください（指定: ${grid}）`);
  }
}

/** 1小節のティック数（例: 4/4, grid=4 → 16） */
export function measureTicks(timeSig: [number, number], grid: number): number {
  const [num, den] = timeSig;
  const t = (num * grid * 4) / den;
  if (!Number.isInteger(t) || t <= 0) {
    throw new Error(`拍子 ${num}/${den} は grid=${grid} では表せません（grid を大きくしてください）`);
  }
  return t;
}

/**
 * 1小節目より前（offset より前）に音があるとき、前に足す小節の数。
 *
 * 方針：音を捨てたり 0 に押し込めたりせず、「小節まるごと」前に足してずらす
 *（弱起＝アウフタクトの音も失われない）。ただし 1ティック以内の早弾きは
 * ただの誤差とみなして 0 に寄せ、小節は足さない。
 * UI で「n小節目」を音源の時刻に対応させたいときは、この値を引けばよい。
 */
export function leadInMeasures(notes: NoteEvent[], project: RhythmProject, grid = 4): number {
  checkGrid(grid);
  let minTick = 0;
  for (const n of notes) {
    const t = Math.round(secToBeats(n.start, project.bpm, project.offset) * grid);
    if (t < minTick) minTick = t;
  }
  if (minTick >= -1) return 0;
  return Math.ceil(-minTick / measureTicks(project.timeSig, grid));
}

/**
 * 音をグリッドに合わせる。
 * - 開始はいちばん近い目盛りへ丸める
 * - 長さも丸める（最低 1 ティック）。同じ弦の次の音の開始を越えないように切る
 * - 同じ弦・同じ開始位置に音が重なったら、強い（velocity が大きい）方を残す
 * - offset より前の音は leadInMeasures() の説明のとおり、小節単位で後ろへずらす
 * 返り値は startTick → 弦番号 の順に並ぶ。
 */
export function quantize(notes: TabNote[], project: RhythmProject, grid = 4): QNote[] {
  checkGrid(grid);
  const { bpm, offset } = project;
  if (!(bpm > 0)) throw new Error(`bpm が正しくありません: ${bpm}`);
  const shift = leadInMeasures(notes, project, grid) * measureTicks(project.timeSig, grid);

  // 1) 丸める
  const q: QNote[] = notes.map((n) => {
    const startTick = Math.max(0, Math.round(secToBeats(n.start, bpm, offset) * grid) + shift);
    const durTick = Math.max(1, Math.round(((n.duration * bpm) / 60) * grid));
    return { ...n, startTick, durTick };
  });

  // 2) 同じ弦・同じ位置の重複を除く
  const byKey = new Map<string, QNote>();
  for (const n of q) {
    const key = `${n.string}@${n.startTick}`;
    const prev = byKey.get(key);
    if (!prev || n.velocity > prev.velocity) byKey.set(key, n);
  }
  const uniq = [...byKey.values()].sort((a, b) => a.startTick - b.startTick || a.string - b.string);

  // 3) 同じ弦の次の音にかぶらないように長さを切る
  const lastOnString = new Map<number, QNote>();
  for (const n of uniq) {
    const prev = lastOnString.get(n.string);
    if (prev && prev.startTick + prev.durTick > n.startTick) {
      prev.durTick = Math.max(1, n.startTick - prev.startTick);
    }
    lastOnString.set(n.string, n);
  }
  return uniq;
}

// ───────────────────────── 小節に分ける ─────────────────────────

export type NoteType = 'whole' | 'half' | 'quarter' | 'eighth' | '16th' | '32nd';

/** 小節の中の1つの出来事（和音 = 同時に鳴る音のまとまり、または休符） */
export interface MEvent {
  kind: 'chord' | 'rest';
  /** 小節の頭からの位置（ティック） */
  start: number;
  /** 長さ（ティック）。type + dots の長さと必ず一致する */
  durTick: number;
  /** 音符の種類（全音符・2分・4分・8分・16分・32分） */
  type: NoteType;
  /** 付点の数（0 か 1） */
  dots: number;
  /** 鳴っている音（休符なら空） */
  notes: QNote[];
  /** 次のイベントへタイでつながる */
  tieStart?: boolean;
  /** 前のイベントからタイで続いている（= 弾き直さない） */
  tieStop?: boolean;
  /** 1小節まるごとの休符（全休符で書く。長さは小節の長さ） */
  measureRest?: boolean;
}

export interface Measure {
  /** 小節番号（1から） */
  number: number;
  /** 曲の頭からのティック位置 */
  startTick: number;
  /** この小節のティック数 */
  ticks: number;
  events: MEvent[];
}

const TYPE_QUARTERS: [NoteType, number][] = [
  ['whole', 4],
  ['half', 2],
  ['quarter', 1],
  ['eighth', 0.5],
  ['16th', 0.25],
  ['32nd', 0.125],
];

interface ValueDef {
  type: NoteType;
  dots: number;
  ticks: number;
}

/** grid で表せる音価（長い順） */
function noteValues(grid: number): ValueDef[] {
  const out: ValueDef[] = [];
  for (const [type, q] of TYPE_QUARTERS) {
    const plain = q * grid;
    if (Number.isInteger(plain) && plain >= 1) out.push({ type, dots: 0, ticks: plain });
    const dotted = plain * 1.5;
    if (Number.isInteger(dotted) && plain / 2 >= 1) out.push({ type, dots: 1, ticks: dotted });
  }
  return out.sort((a, b) => b.ticks - a.ticks);
}

/** 拍のまとまりの長さ（ティック）。6/8 などの複合拍子は付点4分を1まとまりとする */
export function beatGroupTicks(timeSig: [number, number], grid: number): number {
  const [num, den] = timeSig;
  const beat = (grid * 4) / den;
  if (den === 8 && num % 3 === 0 && num > 3) return beat * 3;
  return Math.max(1, beat);
}

/**
 * 小節内の区間 [p, e) を、読みやすい音価の並びに分ける。
 * ルール（簡易版）
 * - 拍の頭から始まる音は、どんな音価でもよい
 *   （ただし 4/4 で小節の途中から始まる音は、小節の真ん中をまたがない）
 * - 拍の途中から始まる音は、その拍の中に収まる音価だけ（はみ出す分はタイで分ける）
 * - 6/8 などの複合拍子では、拍（付点4分）をまたぐのは付点4分・付点2分のような拍の整数倍だけ
 */
function splitSpan(
  p: number,
  e: number,
  values: ValueDef[],
  beat: number,
  mTicks: number,
  timeSig: [number, number],
): ValueDef[] {
  const out: ValueDef[] = [];
  const half = timeSig[0] === 4 && timeSig[1] === 4 ? mTicks / 2 : -1;
  const compound = timeSig[1] === 8 && timeSig[0] % 3 === 0 && timeSig[0] > 3; // 6/8 など
  while (p < e) {
    let chosen: ValueDef | undefined;
    for (const v of values) {
      const end = p + v.ticks;
      if (end > e) continue;
      const onBeat = p % beat === 0;
      const sameBeat = Math.floor(p / beat) === Math.floor((end - 1) / beat);
      if (!onBeat && !sameBeat) continue;
      if (onBeat && half > 0 && p !== 0 && p < half && end > half) continue;
      // 複合拍子では、拍をまたぐ音は拍の整数倍（付点4分・付点2分など）だけ
      if (onBeat && compound && !sameBeat && v.ticks % beat !== 0) continue;
      chosen = v;
      break;
    }
    // 最小の音価は 1 ティックなので必ず見つかるが、念のため
    if (!chosen) chosen = values[values.length - 1];
    out.push(chosen);
    p += chosen.ticks;
  }
  return out;
}

interface Segment {
  measure: number;
  start: number; // 小節内
  end: number; // 小節内
  notes: QNote[] | null; // null = 休符
  chordId: number;
}

/**
 * 量子化した音を小節ごとに分ける。
 * - 同じ startTick の音は1つの和音（chord）になる
 * - 和音の長さ = 中のいちばん長い音。ただし次の和音の開始で切る（1声部として書くため）
 * - すき間は休符で埋める。最後の小節も休符で埋めて、どの小節も拍子ぴったりの長さになる
 * - 拍や小節をまたぐ音はタイで分ける
 * 音がひとつもないときは、全休符の小節を1つ返す。
 */
export function toMeasures(qnotes: QNote[], timeSig: [number, number], grid = 4): Measure[] {
  checkGrid(grid);
  const mTicks = measureTicks(timeSig, grid);
  const values = noteValues(grid);
  const beat = beatGroupTicks(timeSig, grid);

  // 和音にまとめる
  const groups = new Map<number, QNote[]>();
  for (const n of qnotes) {
    const g = groups.get(n.startTick);
    if (g) g.push(n);
    else groups.set(n.startTick, [n]);
  }
  const onsets = [...groups.keys()].sort((a, b) => a - b);
  const chords = onsets.map((start, i) => {
    const notes = groups.get(start)!.slice().sort((a, b) => a.string - b.string);
    let len = Math.max(...notes.map((n) => n.durTick));
    if (i + 1 < onsets.length) len = Math.min(len, onsets[i + 1] - start);
    return { start, end: start + Math.max(1, len), notes };
  });

  const totalEnd = chords.length ? chords[chords.length - 1].end : 0;
  const nMeasures = Math.max(1, Math.ceil(totalEnd / mTicks));

  // 小節ごとの区間（和音の断片と休符）を作る
  const segs: Segment[][] = Array.from({ length: nMeasures }, () => []);
  let cursor = 0;
  const pushSpan = (s: number, e: number, notes: QNote[] | null, chordId: number) => {
    while (s < e) {
      const m = Math.floor(s / mTicks);
      const mEnd = (m + 1) * mTicks;
      const end = Math.min(e, mEnd);
      segs[m].push({ measure: m, start: s - m * mTicks, end: end - m * mTicks, notes, chordId });
      s = end;
    }
  };
  chords.forEach((c, i) => {
    if (c.start > cursor) pushSpan(cursor, c.start, null, -1);
    pushSpan(c.start, c.end, c.notes, i);
    cursor = c.end;
  });
  if (cursor < nMeasures * mTicks) pushSpan(cursor, nMeasures * mTicks, null, -1);

  // 音価に分けて MEvent にする
  const measures: Measure[] = [];
  const lastPieceOfChord = new Map<number, MEvent>();
  for (let m = 0; m < nMeasures; m++) {
    const events: MEvent[] = [];
    const hasNotes = segs[m].some((s) => s.notes);
    if (!hasNotes) {
      events.push({ kind: 'rest', start: 0, durTick: mTicks, type: 'whole', dots: 0, notes: [], measureRest: true });
    } else {
      for (const seg of segs[m]) {
        let pos = seg.start;
        for (const v of splitSpan(seg.start, seg.end, values, beat, mTicks, timeSig)) {
          const ev: MEvent = {
            kind: seg.notes ? 'chord' : 'rest',
            start: pos,
            durTick: v.ticks,
            type: v.type,
            dots: v.dots,
            notes: seg.notes ?? [],
          };
          if (seg.notes) {
            const prev = lastPieceOfChord.get(seg.chordId);
            if (prev) {
              prev.tieStart = true;
              ev.tieStop = true;
            }
            lastPieceOfChord.set(seg.chordId, ev);
          }
          events.push(ev);
          pos += v.ticks;
        }
      }
    }
    measures.push({ number: m + 1, startTick: m * mTicks, ticks: mTicks, events });
  }
  return measures;
}

/** quantize + toMeasures をまとめて行う（UI・書き出しで同じ結果を使うため） */
export function buildMeasures(project: Pick<Project, 'bpm' | 'offset' | 'timeSig' | 'notes'>, grid = 4): Measure[] {
  return toMeasures(quantize(project.notes, project, grid), project.timeSig, grid);
}

/** 音価のティック数（type + dots から計算） */
export function valueTicks(type: NoteType, dots: number, grid: number): number {
  const q = TYPE_QUARTERS.find(([t]) => t === type)![1] * grid;
  let total = q;
  let add = q;
  for (let i = 0; i < dots; i++) {
    add /= 2;
    total += add;
  }
  return total;
}

// ───────────────────────── テンポ推定 ─────────────────────────

/**
 * 音の出だしの間隔からテンポ（bpm）をおおまかに推定する（60〜200）。
 * やり方：音の出だし同士のすべての間隔（2.5秒以内）について、
 * 「拍の長さ T の 1〜4 倍にどれだけ近いか」を点数にして、いちばん点の高い T を選ぶ。
 * 倍テン・半テンを取り違えることがあるので、UI でユーザーが直せるようにしておくこと。
 * 音が少なすぎる（4つ未満）ときは 120 を返す。
 */
export function estimateBpm(notes: NoteEvent[]): number {
  // 出だしを集める（30ms 以内の音は和音とみなして1つに）
  const starts = notes
    .map((n) => n.start)
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  const onsets: number[] = [];
  for (const t of starts) {
    if (!onsets.length || t - onsets[onsets.length - 1] > 0.03) onsets.push(t);
  }
  if (onsets.length < 4) return 120;

  const maxGap = 2.5;
  const intervals: number[] = [];
  for (let i = 0; i < onsets.length; i++) {
    for (let j = i + 1; j < onsets.length; j++) {
      const d = onsets[j] - onsets[i];
      if (d > maxGap) break;
      intervals.push(d);
    }
  }
  if (!intervals.length) return 120;

  const sigma = 0.02; // 演奏の揺れの許容（秒）
  const score = (bpm: number): number => {
    const T = 60 / bpm;
    let s = 0;
    for (const d of intervals) {
      for (let k = 1; k <= 4; k++) {
        const x = (d - k * T) / sigma;
        if (x > -4 && x < 4) s += Math.exp(-0.5 * x * x) / k;
      }
    }
    // 中くらいのテンポ（120 付近）を少しだけ優先する
    const oct = Math.log2(bpm / 120);
    return s * Math.exp(-0.5 * (oct / 1.2) ** 2);
  };

  let best = 120;
  let bestScore = -1;
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const s = score(bpm);
    if (s > bestScore) {
      bestScore = s;
      best = bpm;
    }
  }
  // 細かく詰める
  for (let bpm = best - 0.5; bpm <= best + 0.5; bpm += 0.05) {
    if (bpm < 60 || bpm > 200) continue;
    const s = score(bpm);
    if (s > bestScore) {
      bestScore = s;
      best = bpm;
    }
  }
  return Math.round(best);
}
