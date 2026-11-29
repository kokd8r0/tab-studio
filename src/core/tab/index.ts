// ============================================================================
// 運指（どの弦の何フレットで弾くか）を決めるアルゴリズム
//
// 考え方（ざっくり）:
//  1. 同じ音の高さは、ギターでは最大6か所で出せる（E4 なら 1弦0f, 2弦5f, ...）。
//  2. 同時に鳴る音（和音）をひとまとめにし、各まとまりについて
//     「弾ける押さえ方」を全部書き出す（1本の弦に1音、指の届く幅だけ）。
//  3. 押さえ方には「その場での弾きにくさ（ローカルコスト）」を、
//     となりの押さえ方への移り方には「手の移動の大変さ（遷移コスト）」をつける。
//  4. 曲全体で コストの合計が最小 になる押さえ方の列を、
//     動的計画法（ビタビ法）で求める。
//     → 「各段階で、そこまでの最小コストだけ覚えておけば全体の最小が求まる」
//       という、最短経路問題と同じ発想。
//  5. ベースにも対応。弦の数はチューニング配列の長さ（4弦・5弦・6弦…）で決まる。
//     ベースはフレットの幅が広いので指を広げる形を嫌い、低い位置・開放弦を少し好み、
//     いちばん太い弦の高いフレットはあまり使わない（音がこもるので）。
// ============================================================================

import {
  STANDARD_TUNING,
  instrumentForTuning,
  maxFretFor,
  type Instrument,
  type NoteEvent,
  type TabNote,
  type Tuning,
} from '../types';

/** 弦とフレットの組（string は 1〜弦の数、fret はカポからの相対） */
export interface Position {
  string: number;
  fret: number;
}

export interface AssignOptions {
  tuning?: Tuning;
  capo?: number;
  maxFret?: number;
  /** ユーザーが手で直した音（id で照合）。この弦・フレットは絶対に変えない */
  locked?: TabNote[];
  /** true にすると、低いフレット（開放弦寄り）をより強く好む */
  preferLowFrets?: boolean;
  /** 楽器。省略するとチューニングの弦の数から推測（5本以下 → ベース） */
  instrument?: Instrument;
}

// ---------------------------------------------------------------------------
// 音名
// ---------------------------------------------------------------------------

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** MIDI番号 → 音名（64 → "E4"、48 → "C3"） */
export function pitchName(pitch: number): string {
  const p = Math.round(pitch);
  // MIDI では 12 ずつで1オクターブ。60 = C4 になるように 1 を引く
  return NOTE_NAMES[((p % 12) + 12) % 12] + String(Math.floor(p / 12) - 1);
}

// ---------------------------------------------------------------------------
// 候補位置
// ---------------------------------------------------------------------------

/**
 * その音を出せる (弦, フレット) をすべて返す。
 * 開放弦の音 + フレット数 = 出る音、なので フレット = 音 − 開放弦の音。
 * カポ c をつけると開放弦が c 半音上がる。fret はカポからの相対で数える。
 * maxFret は楽器本体のフレット数なので、カポより上で使えるのは maxFret − c まで。
 * maxFret を省略すると、弦の数から楽器を推測して決める（ギター 22、ベース 20）。
 */
export function candidates(
  pitch: number,
  tuning: Tuning = STANDARD_TUNING,
  capo = 0,
  maxFret: number = maxFretFor(instrumentForTuning(tuning)),
): Position[] {
  const p = Math.round(pitch);
  const limit = maxFret - capo;
  const out: Position[] = [];
  for (let i = 0; i < tuning.length; i++) {
    const fret = p - (tuning[i] + capo);
    if (fret >= 0 && fret <= limit) out.push({ string: i + 1, fret });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 和音のまとまり
// ---------------------------------------------------------------------------

/** a の方が b より「大事な音」か（強い音 → 長い音 の順で比べる） */
function louder(a: NoteEvent, b: NoteEvent): boolean {
  if (a.velocity !== b.velocity) return a.velocity > b.velocity;
  return a.duration > b.duration;
}

/** 開始時刻が近いものを1つの「同時の音」にまとめる（汎用版） */
function groupGeneric<T>(
  arr: T[],
  noteOf: (t: T) => NoteEvent,
  windowSec: number,
  isBetter: (a: T, b: T) => boolean,
): T[][] {
  const sorted = [...arr].sort(
    (a, b) => noteOf(a).start - noteOf(b).start || noteOf(a).pitch - noteOf(b).pitch,
  );
  const groups: T[][] = [];
  let cur: T[] | null = null;
  for (const t of sorted) {
    const n = noteOf(t);
    // グループの「最初の音」から windowSec 以内なら同じグループ
    if (cur && n.start - noteOf(cur[0]).start <= windowSec + 1e-9) {
      const dup = cur.findIndex((u) => Math.round(noteOf(u).pitch) === Math.round(n.pitch));
      if (dup < 0) cur.push(t);
      else if (isBetter(t, cur[dup])) cur[dup] = t; // 同じ高さの音は大事な方だけ残す
    } else {
      cur = [t];
      groups.push(cur);
    }
  }
  for (const g of groups) g.sort((a, b) => noteOf(a).pitch - noteOf(b).pitch);
  return groups;
}

/**
 * 開始時刻順に並べ、グループ最初の音から windowSec 秒以内に始まる音を
 * 1つの和音（同時の音）としてまとめる。同じ高さの音が重なったら
 * 強い（同じなら長い）方だけ残す。各グループの中は低い音から順。
 */
export function groupChords(notes: NoteEvent[], windowSec = 0.04): NoteEvent[][] {
  return groupGeneric(notes, (n) => n, windowSec, louder);
}

// ---------------------------------------------------------------------------
// コストの重み（ここの数字を変えると「好み」が変わる）
// ---------------------------------------------------------------------------

interface Weights {
  fret: number; // フレット1つ上がるごとのコスト（低い位置を少し好む）
  open: number; // 開放弦1音のコスト（少しだけ安い）
  high: number; // highFrom フレットより上の追加コスト（1フレットごと）
  highFrom: number;
  veryHigh: number; // veryHighFrom フレットより上のさらに追加コスト
  veryHighFrom: number;
  thick: number; // いちばん太い弦の thickFrom フレットより上のコスト（ベース用。ギターは 0）
  thickFrom: number;
  thickString: number; // いちばん太い弦（0始まり = 弦の数 − 1）
  span: number; // 指の広がり（3フレット以上）のコスト
  spanLimits: number[]; // 押さえる幅の上限。まず1つ目で探し、弾けなければ次の値でゆるめる
  reach: number; // 手を動かさずに届くフレットの差（人差し指〜小指）
  gap: number; // 和音の途中で弦を飛ばす（ミュートが要る）コスト
  shiftBase: number; // 手のポジション移動が「起きる」だけでかかるコスト
  shiftPerFret: number; // 手の移動 1フレットあたりのコスト
  openWhileHigh: number; // 手が高い位置にあるのに開放弦だけを弾くコスト（1フレットごと）
  stringJump: number; // 弦の飛び（平均の弦番号の差1あたり）
  sustain: number; // まだ鳴っている弦に次の音を置くコスト
}

function weights(
  preferLow: boolean | undefined,
  instrument: Instrument = 'guitar',
  nStrings = 6,
): Weights {
  if (instrument === 'bass') {
    // ベース：ほとんど単音。低い位置と開放弦を少し好み、ポジションを動かしたがらない。
    // フレットが広いので、指の幅は 3 まで（4 はがんばれば OK、5 は無理）。
    return {
      fret: preferLow ? 0.15 : 0.08,
      open: 0,
      high: 0.15,
      highFrom: 12,
      veryHigh: 0.4,
      veryHighFrom: 15,
      thick: 0.08,
      thickFrom: 5,
      thickString: nStrings - 1,
      span: 0.3,
      spanLimits: [4],
      reach: HAND_REACH,
      gap: 0.1,
      shiftBase: 0.7,
      shiftPerFret: 1.0,
      openWhileHigh: 0.06,
      stringJump: 0.08,
      sustain: 1.2,
    };
  }
  return {
    fret: preferLow ? 0.15 : 0.06,
    open: preferLow ? 0 : 0.05,
    high: 0.15,
    highFrom: 12,
    veryHigh: 0.4,
    veryHighFrom: 17,
    thick: 0,
    thickFrom: 0,
    thickString: nStrings - 1,
    span: 0.4,
    spanLimits: [4, 5],
    reach: HAND_REACH,
    gap: 0.1,
    shiftBase: 0.5,
    shiftPerFret: 1.0,
    openWhileHigh: 0.08,
    stringJump: 0.08,
    sustain: 1.2,
  };
}

/** 1グループで覚えておく押さえ方の最大数（大きな和音でも速く動かすため） */
const MAX_SHAPES = 60;
/** 手の「守備範囲」：人差し指〜小指で 4 フレット分（差が 3 まで）を移動なしで押さえられる */
const HAND_REACH = 3;
/** これ以上重なったら「まだ鳴っている」とみなす（秒） */
const OVERLAP_EPS = 0.03;

// ---------------------------------------------------------------------------
// 押さえ方（1グループぶん）の列挙
// ---------------------------------------------------------------------------

interface Item {
  note: NoteEvent;
  /** ロックされた位置（ロックでなければ null） */
  locked: Position | null;
  cands: Position[];
}

/** 1グループの押さえ方。strings[i] / frets[i] は items[i] の置き場所 */
interface Shape {
  strings: number[]; // 0始まり（0 = 1弦）
  frets: number[];
  lo: number; // 押さえるフレット（開放以外）の最小。全部開放なら -1
  hi: number; // 同 最大
  avgString: number;
  local: number; // ローカルコスト
}

function localCost(strings: number[], frets: number[], W: Weights): Shape {
  let c = 0;
  let lo = Infinity;
  let hi = -Infinity;
  let sMin = Infinity;
  let sMax = -Infinity;
  let sSum = 0;
  for (let i = 0; i < frets.length; i++) {
    const f = frets[i];
    if (f === 0) c += W.open;
    else {
      c += W.fret * f;
      if (f > W.highFrom) c += W.high * (f - W.highFrom);
      if (f > W.veryHighFrom) c += W.veryHigh * (f - W.veryHighFrom);
      // 太い弦の高いところ（ベースの4弦12fなど）は音がこもるので少し避ける
      if (W.thick && strings[i] === W.thickString && f > W.thickFrom) {
        c += W.thick * (f - W.thickFrom);
      }
      if (f < lo) lo = f;
      if (f > hi) hi = f;
    }
    const s = strings[i];
    sSum += s;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  // 指の広がり：差が 3 以上になると急に（2乗で）つらくなる
  if (hi >= lo) {
    const span = hi - lo;
    if (span >= 3) c += W.span * (span - 2) * (span - 2);
  }
  // 和音の途中で使わない弦があると、その弦をミュートする必要がある
  if (frets.length >= 2) c += W.gap * (sMax - sMin + 1 - frets.length);
  return {
    strings: strings.slice(),
    frets: frets.slice(),
    lo: hi >= lo ? lo : -1,
    hi: hi >= lo ? hi : -1,
    avgString: frets.length ? sSum / frets.length : 0,
    local: c,
  };
}

/**
 * 「1本の弦に1音」「押さえる指の幅（最大−最小フレット）が spanLimit 以内」を満たす
 * 押さえ方を、バックトラック（しらみつぶし＋枝刈り）で全部数え上げる。
 */
function enumerateShapes(items: Item[], spanLimit: number, W: Weights): Shape[] {
  const n = items.length;
  if (n === 0) return [];
  // ロックされた音を先に置き、残りは候補の少ない音から（枝刈りが効きやすい）
  const order = items
    .map((_, i) => i)
    .sort((a, b) => {
      const la = items[a].locked ? 0 : 1;
      const lb = items[b].locked ? 0 : 1;
      return la - lb || items[a].cands.length - items[b].cands.length;
    });
  // ロックされた音そのものが広がっているときは、その幅までは許す
  let lockLo = Infinity;
  let lockHi = -Infinity;
  for (const it of items) {
    if (it.locked && it.locked.fret > 0) {
      lockLo = Math.min(lockLo, it.locked.fret);
      lockHi = Math.max(lockHi, it.locked.fret);
    }
  }
  const limit = lockHi >= lockLo ? Math.max(spanLimit, lockHi - lockLo) : spanLimit;

  const str = new Array<number>(n).fill(0);
  const fr = new Array<number>(n).fill(0);
  const out: Shape[] = [];

  const rec = (k: number, used: number, lo: number, hi: number): void => {
    if (k === n) {
      out.push(localCost(str, fr, W));
      return;
    }
    const idx = order[k];
    const it = items[idx];
    const options = it.locked ? [it.locked] : it.cands;
    for (const p of options) {
      const s = p.string - 1;
      if (!it.locked && used & (1 << s)) continue; // その弦はもう使っている
      let nlo = lo;
      let nhi = hi;
      if (p.fret > 0) {
        nlo = Math.min(lo, p.fret);
        nhi = Math.max(hi, p.fret);
        if (nhi - nlo > limit) continue; // 指が届かない
      }
      str[idx] = s;
      fr[idx] = p.fret;
      rec(k + 1, used | (1 << s), nlo, nhi);
    }
  };
  rec(0, 0, Infinity, -Infinity);

  out.sort((a, b) => a.local - b.local);
  if (out.length > MAX_SHAPES) out.length = MAX_SHAPES;
  return out;
}

/** 大事さの比較：ロック > 強さ > 長さ */
function itemBetter(a: Item, b: Item): boolean {
  if (!!a.locked !== !!b.locked) return !!a.locked;
  return louder(a.note, b.note);
}

/**
 * 1グループの押さえ方を作る。弾けないときは
 *   幅4 → 幅5（ベースは幅4だけ）→ 大事でない音を1つ減らす → … の順にゆるめる。
 */
function shapesForGroup(
  group: Item[],
  W: Weights,
  nStrings: number,
): { items: Item[]; shapes: Shape[] } {
  let items = group.slice();
  const lastLimit = W.spanLimits[W.spanLimits.length - 1];
  // 弦の数より多い音は物理的に無理なので、大事でない音から減らす
  while (items.length > nStrings) {
    const victim = weakest(items);
    if (victim < 0) break;
    items.splice(victim, 1);
  }
  for (;;) {
    for (const limit of W.spanLimits) {
      const shapes = enumerateShapes(items, limit, W);
      if (shapes.length) return { items, shapes };
    }
    // どれか1音を抜けば弾けるなら、その中でいちばん大事でない音を抜く
    const removable = items
      .map((it, i) => ({ it, i }))
      .filter((x) => !x.it.locked)
      .sort((a, b) => (itemBetter(a.it, b.it) ? 1 : itemBetter(b.it, a.it) ? -1 : 0));
    if (removable.length === 0) return { items: [], shapes: [] };
    let done = false;
    for (const { i } of removable) {
      const trial = items.filter((_, j) => j !== i);
      if (enumerateShapes(trial, lastLimit, W).length) {
        items = trial;
        done = true;
        break;
      }
    }
    if (!done) items = items.filter((_, j) => j !== removable[0].i);
  }
}

/** いちばん大事でない（ロックされていない）音の位置。なければ -1 */
function weakest(items: Item[]): number {
  let best = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].locked) continue;
    if (best < 0 || itemBetter(items[best], items[i])) best = i;
  }
  return best;
}

// ---------------------------------------------------------------------------
// 遷移コスト（手の移動）
// ---------------------------------------------------------------------------

/**
 * 手の位置 p = 人差し指が担当するフレット。手を動かさずに p〜p+3 の4フレットを押さえられる。
 * 1つの押さえ方でも、手の位置は何通りかありうる（5フレットの単音なら p = 2,3,4,5）。
 * そこで DP の状態を「押さえ方 × 手の位置」にして、手の移動量 |p − p'| を正確に数える。
 * （単純な「平均フレットの差」だと、5〜8フレットのボックス内を弾くだけでも
 *   移動とみなしてしまうので、手の届く範囲で考える）
 * 開放弦だけの押さえ方は手の位置に関係ないので null（＝前の手の位置をそのまま引き継ぐ）。
 */
function handPositions(sh: Shape, reach: number): number[] | null {
  if (sh.lo < 0) return null;
  if (sh.hi - sh.lo > reach) return [sh.lo]; // 指を広げる形：人差し指は一番下
  const out: number[] = [];
  for (let p = Math.max(1, sh.hi - reach); p <= sh.lo; p++) out.push(p);
  return out;
}

// ---------------------------------------------------------------------------
// ビタビ法（動的計画法）
// ---------------------------------------------------------------------------

/** 1グループぶんの状態の表（状態 i = 押さえ方 shape[i] を手の位置 p[i] で弾く） */
interface Row {
  shape: number[];
  p: number[]; // -1 = 手の位置はまだ決まっていない（曲の頭が開放弦だけのとき）
  cost: number[]; // そこまでの最小合計コスト
  back: number[]; // そのとき1つ前のグループで選んだ状態の番号
  rings: Float64Array[]; // 各弦の音がいつまで鳴っているか（秒）
}

/**
 * 音の列に弦・フレットを割り当てる。
 * 範囲外で弾けない音や、和音で入りきらない音は結果から外れる（ロックされた音は必ず残る）。
 */
export function assignTab(notes: NoteEvent[], opts: AssignOptions = {}): TabNote[] {
  const tuning = opts.tuning ?? STANDARD_TUNING;
  const capo = opts.capo ?? 0;
  const nStrings = tuning.length;
  const instrument = opts.instrument ?? instrumentForTuning(tuning);
  const maxFret = opts.maxFret ?? maxFretFor(instrument);
  const W = weights(opts.preferLowFrets, instrument, nStrings);

  // ロックされた音（opts.locked と、入力自体に locked:true が付いたもの）
  const lockedMap = new Map<string, Position>();
  for (const n of notes) {
    const t = n as Partial<TabNote>;
    if (t.locked && typeof t.string === 'number' && typeof t.fret === 'number') {
      lockedMap.set(n.id, { string: t.string, fret: t.fret });
    }
  }
  for (const l of opts.locked ?? []) lockedMap.set(l.id, { string: l.string, fret: l.fret });
  // 弦の数を超える弦にロックされた音（ギター→ベースに切り替えたときなど）は、ロックを無視して選び直す
  for (const [id, pos] of lockedMap) {
    if (pos.string < 1 || pos.string > nStrings) lockedMap.delete(id);
  }

  const items: Item[] = [];
  for (const n of notes) {
    const lk = lockedMap.get(n.id) ?? null;
    const cands = lk ? [lk] : candidates(n.pitch, tuning, capo, maxFret);
    if (lk || cands.length) items.push({ note: n, locked: lk, cands });
  }

  const groups = groupGeneric(items, (it) => it.note, 0.04, itemBetter)
    .map((g) => shapesForGroup(g, W, nStrings))
    .filter((g) => g.shapes.length > 0);
  if (groups.length === 0) return [];

  // 手が高い位置にあるのに開放弦だけ弾くコスト（ポジション演奏の途中で開放弦に逃げない）
  const openCost = (sh: Shape, p: number) =>
    sh.lo < 0 && p > 1 ? W.openWhileHigh * (p - 1) : 0;

  const rows: Row[] = [];
  let prev: Row | null = null;
  for (let g = 0; g < groups.length; g++) {
    const { items: gItems, shapes } = groups[g];
    const row: Row = { shape: [], p: [], cost: [], back: [], rings: [] };
    // この グループの状態を並べる
    const prevPs = prev ? [...new Set(prev.p)] : [-1];
    shapes.forEach((sh, s) => {
      for (const p of handPositions(sh, W.reach) ?? prevPs) {
        row.shape.push(s);
        row.p.push(p);
      }
    });

    if (!prev) {
      for (let i = 0; i < row.shape.length; i++) {
        const sh = shapes[row.shape[i]];
        const ring = new Float64Array(nStrings).fill(-Infinity);
        stamp(ring, sh, gItems);
        row.cost.push(sh.local + openCost(sh, row.p[i]));
        row.back.push(-1);
        row.rings.push(ring);
      }
    } else {
      const pv: Row = prev;
      const prevShapes = groups[g - 1].shapes;
      const dt = Math.max(0, gItems[0].note.start - groups[g - 1].items[0].note.start);
      // 間が空くほど手を動かす余裕がある：1秒空くと移動コストが半分
      const timeW = 1 / (1 + dt);
      // 前の状態をコストの小さい順に見る → 途中で「もう勝てない」と分かったら打ち切れる
      const order = pv.cost.map((_, k) => k).sort((a, b) => pv.cost[a] - pv.cost[b]);
      for (let i = 0; i < row.shape.length; i++) {
        const sh = shapes[row.shape[i]];
        const p = row.p[i];
        let best = Infinity;
        let bestK = order[0];
        for (const k of order) {
          let c = pv.cost[k];
          if (c >= best) break;
          // 手の移動
          const pp = pv.p[k];
          if (pp > 0 && p > 0 && pp !== p) {
            c += (W.shiftBase + W.shiftPerFret * Math.abs(p - pp)) * timeW;
          } else if (pp < 0 && p > 1) {
            // 曲の頭の開放弦 → すぐ高いポジション：openCost と同じ考え方（逆向き）
            c += W.openWhileHigh * (p - 1);
          }
          // 弦の飛び
          c += W.stringJump * Math.abs(sh.avgString - prevShapes[pv.shape[k]].avgString);
          // まだ鳴っている弦に音を置くと前の音が止まってしまう（やわらかい罰）
          const ring = pv.rings[k];
          for (let j = 0; j < gItems.length; j++) {
            const over = ring[sh.strings[j]] - gItems[j].note.start;
            if (over > OVERLAP_EPS) c += W.sustain * Math.min(1, over / 0.2);
          }
          if (c < best) {
            best = c;
            bestK = k;
          }
        }
        const ring = new Float64Array(pv.rings[bestK]);
        stamp(ring, sh, gItems);
        row.cost.push(best + sh.local + openCost(sh, p));
        row.back.push(bestK);
        row.rings.push(ring);
      }
      pv.rings = []; // もう使わないので捨てる（メモリ節約）
    }
    rows.push(row);
    prev = row;
  }

  // 最後のグループで合計最小の状態から、back をたどって選んだ押さえ方を復元
  const last = rows[rows.length - 1];
  let k = 0;
  for (let i = 1; i < last.cost.length; i++) if (last.cost[i] < last.cost[k]) k = i;
  const out: TabNote[] = [];
  for (let g = rows.length - 1; g >= 0; g--) {
    const { items: gItems, shapes } = groups[g];
    const sh = shapes[rows[g].shape[k]];
    for (let i = gItems.length - 1; i >= 0; i--) {
      const n = gItems[i].note;
      const tn: TabNote = {
        id: n.id,
        pitch: n.pitch,
        start: n.start,
        duration: n.duration,
        velocity: n.velocity,
        string: sh.strings[i] + 1,
        fret: sh.frets[i],
      };
      if (gItems[i].locked) tn.locked = true;
      out.push(tn);
    }
    k = rows[g].back[k];
  }
  out.reverse();
  return out;
}

/** この押さえ方で弾いた音が、各弦でいつまで鳴るかを記録する（同じ弦の前の音は止まる） */
function stamp(ring: Float64Array, sh: Shape, gItems: Item[]): void {
  for (let i = 0; i < gItems.length; i++) {
    const n = gItems[i].note;
    ring[sh.strings[i]] = n.start + n.duration;
  }
}

// ---------------------------------------------------------------------------
// エディタ用：1音だけ別の場所に置くなら？
// ---------------------------------------------------------------------------

/**
 * note を今とは別の位置に置く候補を、まわりの音となじむ順に返す。
 * まわり（前後2秒）の音とのフレットの離れ具合を、時間が近い音ほど重く見て足し合わせる。
 * 同時に鳴る音と弦がかぶる位置・指が届かない位置は最後に回す。
 * instrument を省略すると、チューニングの弦の数から推測する（5本以下 → ベース）。
 */
export function reassignOne(
  note: TabNote,
  all: TabNote[],
  tuning: Tuning = STANDARD_TUNING,
  capo = 0,
  maxFret?: number,
  instrument?: Instrument,
): Position[] {
  const inst = instrument ?? instrumentForTuning(tuning);
  const W = weights(false, inst, tuning.length);
  const reach = W.reach;
  const NEAR = 2; // 秒
  const others = all.filter((o) => o.id !== note.id && Math.abs(o.start - note.start) <= NEAR);
  const same = others.filter((o) => Math.abs(o.start - note.start) <= 0.04);

  const scored = candidates(note.pitch, tuning, capo, maxFret ?? maxFretFor(inst))
    .filter((p) => !(p.string === note.string && p.fret === note.fret))
    .map((p) => {
      let c = localCost([p.string - 1], [p.fret], W).local;
      // 同時の音との関係（弦のかぶり・指の幅）
      for (const o of same) if (o.string === p.string) c += 100;
      if (p.fret > 0) {
        const fretted = same.filter((o) => o.fret > 0).map((o) => o.fret);
        if (fretted.length) {
          const span = Math.max(p.fret, ...fretted) - Math.min(p.fret, ...fretted);
          if (span > 4) c += 50;
          else if (span >= 3) c += W.span * (span - 2) * (span - 2);
        }
      }
      // 前後の音との距離（時間が近いほど重い）
      for (const o of others) {
        const w = 1 / (1 + Math.abs(o.start - note.start));
        if (p.fret === 0 || o.fret === 0) {
          // 開放弦は手の位置に関係ないが、相手が高い位置だと少し不自然
          c += w * W.openWhileHigh * Math.max(0, Math.max(p.fret, o.fret) - 1);
        } else {
          const d = Math.abs(p.fret - o.fret);
          c += w * (d > reach ? W.shiftBase + W.shiftPerFret * (d - reach) : 0.05 * d);
        }
        c += w * W.stringJump * Math.abs(p.string - o.string) * 0.5;
      }
      return { p, c };
    });
  scored.sort((a, b) => a.c - b.c || a.p.fret - b.p.fret);
  return scored.map((s) => s.p);
}
