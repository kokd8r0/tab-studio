// コード名の判定（例：音の集まり → "Am", "G/B", "Bm7-5"）
//
// 考え方（初心者向け）
// 1. 音を「ピッチクラス」（オクターブを無視した音の種類、C=0〜B=11）の集合にする。
// 2. 集合に含まれる各音を「根音（ルート）」と仮定して、コードの型（テンプレート）と照らし合わせる。
//    例：根音 A から見て {0, 3, 7}（短3度・完全5度）がそろえば Am。
// 3. 型の音がそろっているほど点数が高く、型にない余計な音があると減点する。
// 4. 同点に近いときは「いちばん低い音（ベース）」を根音とする案を優先する。
// 5. ベースが根音でないときは分数コード（"C/E" = Cコードで、いちばん下がE）にする。
//
// 音名の書き方は noteNames.ts を参照（C# と F# はシャープ、Eb Ab Bb はフラット）。
// 「m7-5」は日本のコード譜でよく使う書き方（= m7(b5)、ハーフディミニッシュ）。

import type { NoteEvent } from '../types';
import { pcName, pitchClass } from './noteNames';

/** コードの型。required = 必ず必要な音、optional = なくてもよい音（根音からの半音の数） */
interface ChordTemplate {
  suffix: string;
  required: number[];
  optional: number[];
  /** 珍しい・複雑な型ほど少し点を下げる（同じ音の集まりで迷ったとき、よく使う名前を選ぶため） */
  cost: number;
}

// 半音の数：0=根音, 2=9th(2度), 3=短3度, 4=長3度, 5=4度, 6=減5度, 7=完全5度, 8=増5度, 9=6度, 10=短7度, 11=長7度
const TEMPLATES: ChordTemplate[] = [
  { suffix: '', required: [0, 4, 7], optional: [], cost: 0 },
  { suffix: 'm', required: [0, 3, 7], optional: [], cost: 0 },
  { suffix: '7', required: [0, 4, 10], optional: [7], cost: 0.1 },
  { suffix: 'maj7', required: [0, 4, 11], optional: [7], cost: 0.15 },
  { suffix: 'm7', required: [0, 3, 10], optional: [7], cost: 0.1 },
  { suffix: 'm7-5', required: [0, 3, 6, 10], optional: [], cost: 0.25 },
  { suffix: 'dim', required: [0, 3, 6], optional: [], cost: 0.3 },
  { suffix: 'dim7', required: [0, 3, 6, 9], optional: [], cost: 0.35 },
  { suffix: 'aug', required: [0, 4, 8], optional: [], cost: 0.4 },
  { suffix: 'sus2', required: [0, 2, 7], optional: [], cost: 0.25 },
  { suffix: 'sus4', required: [0, 5, 7], optional: [], cost: 0.2 },
  { suffix: '7sus4', required: [0, 5, 7, 10], optional: [], cost: 0.3 },
  { suffix: '6', required: [0, 4, 7, 9], optional: [], cost: 0.3 },
  { suffix: 'm6', required: [0, 3, 7, 9], optional: [], cost: 0.3 },
  { suffix: 'add9', required: [0, 2, 4, 7], optional: [], cost: 0.3 },
  { suffix: '9', required: [0, 2, 4, 10], optional: [7], cost: 0.3 },
];

/** chordName の詳しい結果（内部用＋テスト用） */
export interface ChordAnalysis {
  /** 表示用の名前（"G/B" など） */
  name: string;
  /** 根音のピッチクラス */
  root: number;
  /** ベース（いちばん低い音）のピッチクラス */
  bass: number;
  /** 型の部分（"m7" など。パワーコードは "5"） */
  suffix: string;
  /** 型にない余計な音の数 */
  extras: number;
  /** 鳴っている音のピッチクラス */
  pcs: number[];
}

/** 音の集まりを調べて、いちばん合うコードを返す。合うものがなければ null */
export function analyzeChord(pitches: number[]): ChordAnalysis | null {
  if (pitches.length === 0) return null;
  const bassMidi = Math.min(...pitches);
  const bass = pitchClass(bassMidi);
  const pcs = [...new Set(pitches.map(pitchClass))].sort((a, b) => a - b);

  // パワーコード：根音＋5度（＋オクターブ上の根音）だけ。いちばん低い音が根音のときだけ。
  if (pcs.length === 2) {
    const other = pcs[0] === bass ? pcs[1] : pcs[0];
    if ((other - bass + 12) % 12 === 7) {
      return { name: pcName(bass) + '5', root: bass, bass, suffix: '5', extras: 0, pcs };
    }
    return null;
  }
  if (pcs.length < 3) return null;

  let best: { score: number; root: number; t: ChordTemplate; extras: number } | null = null;
  for (const root of pcs) {
    // 根音から見た音程の集合
    const rel = new Set(pcs.map((p) => (p - root + 12) % 12));
    for (const t of TEMPLATES) {
      if (!t.required.every((iv) => rel.has(iv))) continue; // 必要な音が欠けている型は候補にしない
      const tones = new Set([...t.required, ...t.optional]);
      let matched = 0;
      let extras = 0;
      for (const iv of rel) {
        if (tones.has(iv)) matched++;
        else extras++;
      }
      const score = matched - 1.5 * extras - t.cost + (root === bass ? 0.6 : 0);
      if (!best || score > best.score + 1e-9) best = { score, root, t, extras };
    }
  }
  if (!best) return null;
  // 余計な音が2つ以上、または「3音＋余計な1音」程度しか合わないなら、無理に名前をつけない
  if (best.extras >= 2) return null;
  const matched = pcs.length - best.extras;
  if (matched - 1.5 * best.extras < 2) return null;

  let name = pcName(best.root) + best.t.suffix;
  if (bass !== best.root) name += '/' + pcName(bass);
  return { name, root: best.root, bass, suffix: best.t.suffix, extras: best.extras, pcs };
}

/**
 * MIDI番号の集まり → コード名（例：[45, 52, 57, 60, 64] → "Am"）。
 * 3種類以上の音が必要（パワーコード "E5" だけは 根音＋5度 の2種類でよい）。
 * 合うコードがなければ null。
 */
export function chordName(pitches: number[]): string | null {
  return analyzeChord(pitches)?.name ?? null;
}

// ───────────────────────── 時間の流れにそったコード ─────────────────────────

export interface ChordSpan {
  /** コードが始まる時刻（秒） */
  start: number;
  /** 次のコードが始まる時刻（最後のコードは最後の音が終わる時刻） */
  end: number;
  name: string;
}

export interface ChordTimelineOptions {
  /** コードと呼ぶのに必要な、同時に鳴っている音（高さ違い）の最小数。既定 3 */
  minNotes?: number;
  /** 「同時に弾いた」とみなす発音時刻のずれ（秒）。ストロークのばらつき。既定 0.06 */
  windowSec?: number;
}

/** 前に弾いた音が鳴り続けているとみなす範囲（秒）。これより前に弾いた音は数えない */
const RING_LOOKBACK = 1.5;
/** 鳴り続けている音として数える最短の長さ（秒） */
const RING_MIN_DUR = 0.3;
/** 鳴り続けている音は、この時刻（秒）より後まで続いていないといけない */
const RING_MARGIN = 0.05;
/** 短い音のアルペジオを探す窓の長さ（秒）。だいたい1〜2拍 */
const ARP_WINDOW = 1.0;
/** アルペジオの最初の音（ベース）はこれより低い音（G3 = 55）でないといけない */
const ARP_MAX_BASS = 55;

const uniqPitches = (ns: NoteEvent[]) => [...new Set(ns.map((n) => Math.round(n.pitch)))];

/**
 * 音の並び → コードの並び（いつ、どのコードか）。
 *
 * 見つけ方（3段階。上から順に試す）
 * 1. ストローク：発音時刻がほぼ同じ（windowSec 以内）音が3つ以上 → その音でコード名をつける。
 * 2. 鳴らしっぱなしのアルペジオ：1音ずつ弾いても前の音が鳴り続けていれば、
 *    「今弾いた音＋1.5秒以内に弾いてまだ鳴っている長めの音」でコード名をつける。
 * 3. 短い音のアルペジオ：低い音（G3より下）から始まり、1秒以内に4音以上、
 *    余計な音なしでコードの音だけが並んでいるとき。
 * 2・3 で見つけたコードの音が、いま続いているコードの音に全部含まれるなら、コードは変えない
 * （同じコードの中でベースを弾き分けただけ、とみなす）。
 * メロディ（単音が次々に鳴るだけ）にはコード名をつけないよう、2・3 は控えめな条件にしてある。
 * 同じ名前が続いたら1つにまとめる。
 */
export function chordTimeline(notes: NoteEvent[], opts: ChordTimelineOptions = {}): ChordSpan[] {
  const minNotes = Math.max(2, opts.minNotes ?? 3);
  const win = opts.windowSec ?? 0.06;
  const ns = notes.filter((n) => n.duration > 0 && Number.isFinite(n.start)).slice().sort((a, b) => a.start - b.start);
  if (ns.length === 0) return [];

  // 発音時刻が近い音をまとめる（ストローク＝1つのグループ）
  // groupStart[k] = k番目のグループの最初の音が ns の何番目か
  const groups: NoteEvent[][] = [];
  const groupStart: number[] = [];
  ns.forEach((n, i) => {
    const g = groups[groups.length - 1];
    if (g && n.start - g[0].start <= win) g.push(n);
    else {
      groups.push([n]);
      groupStart.push(i);
    }
  });

  const raw: { start: number; name: string; pcs: Set<number> }[] = [];
  let cur: { start: number; pcs: Set<number> } | null = null;
  const subsetOfCur = (pcs: number[]) => !!cur && pcs.every((p) => cur!.pcs.has(p));

  groups.forEach((g, k) => {
    const gi = groupStart[k];
    const t = g[0].start;
    const gp = uniqPitches(g);
    let found: { start: number; a: ChordAnalysis } | null = null;

    // 1. ストローク（同時に弾いた音だけで判定）
    const isPowerDyad = gp.length === 2 && Math.min(...gp) < 57;
    if (gp.length >= minNotes || isPowerDyad) {
      const a = analyzeChord(gp);
      if (a) found = { start: t, a };
    }

    // 2. 鳴らしっぱなし（前の音が鳴り続けている）
    if (!found) {
      const ringing: NoteEvent[] = [];
      for (let j = gi - 1; j >= 0 && ns[j].start >= t - RING_LOOKBACK; j--) {
        const n = ns[j];
        if (n.duration >= RING_MIN_DUR && n.start + n.duration > t + RING_MARGIN) ringing.push(n);
      }
      const set = [...g, ...ringing];  // 今弾いた音＋鳴り続けている音
      const sp = uniqPitches(set);
      if (ringing.length > 0 && sp.length >= minNotes) {
        const a = analyzeChord(sp);
        // パワーコードや余計な音つきは、偶然そう見えただけのことが多いので採らない
        if (a && a.suffix !== '5' && a.extras === 0 && !subsetOfCur(a.pcs)) {
          let start = Math.min(...set.map((n) => n.start));
          if (raw.length && start <= raw[raw.length - 1].start) start = t;
          found = { start, a };
        }
      }
    }

    // 3. 短い音のアルペジオ（窓の中の音をまとめて見る）
    if (!found) {
      const w: NoteEvent[] = [];
      for (let j = gi; j < ns.length && ns[j].start < t + ARP_WINDOW; j++) w.push(ns[j]);
      const lowest = Math.min(...w.map((n) => n.pitch));
      const first = Math.min(...g.map((n) => n.pitch));
      if (w.length >= Math.max(4, minNotes) && first === lowest && lowest <= ARP_MAX_BASS) {
        const a = analyzeChord(uniqPitches(w));
        if (a && a.suffix !== '5' && a.extras === 0 && !subsetOfCur(a.pcs)) found = { start: t, a };
      }
    }

    if (found) {
      raw.push({ start: found.start, name: found.a.name, pcs: new Set(found.a.pcs) });
      cur = { start: found.start, pcs: new Set(found.a.pcs) };
    }
  });

  // 同じ名前が続いたら1つにまとめ、終わりの時刻を決める
  const lastEnd = ns.reduce((m, n) => Math.max(m, n.start + n.duration), -Infinity);
  const out: ChordSpan[] = [];
  for (const r of raw) {
    const prev = out[out.length - 1];
    if (prev && prev.name === r.name) continue;
    if (prev) prev.end = r.start;
    out.push({ start: r.start, end: lastEnd, name: r.name });
  }
  return out;
}
