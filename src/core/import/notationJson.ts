// 写真・PDFのTAB譜を Claude に読ませたときの「答えの形」と、それを音符に直す処理。
//
// 楽譜は左から順に「音符の種類（4分・8分・付点…）」で読むものなので、
// 位置ではなく「並び順＋音符の種類」で答えてもらい、位置はこちらで足し算して決める。
// 1小節の合計が拍子と合わない小節は、読み間違いの可能性が高いので「要確認」にする。
//
// 答えの形（1ページ・1切れぶん）
// {
//   "bpm": 120 | null, "capo": 0 | null, "strings": 6, "tuning": ["E","B","G","D","A","E"] | null,
//   "timeSig": [4,4],
//   "bars": [
//     { "timeSig": [3,4]?,                       // 途中で拍子が変わったときだけ
//       "events": [
//         { "d": 8, "dot": 0, "tup": 0, "notes": [ { "s": 1, "f": 3, "tie": false } ] },   // 8分で1弦3フレット
//         { "d": 4, "rest": true }                                                         // 4分休符
//       ] }
//   ]
// }
// d = 音符の種類（1=全, 2=2分, 4=4分, 8=8分, 16=16分, 32=32分）、dot = 付点の数、tup = 連符（3=3連符）、
// s = 弦（1 = TABのいちばん上の線）、f = フレット、tie = 前の音とタイでつながっている、grace = 装飾音（長さに数えない）
import { newNoteId } from '../audio/ids';
import type { Instrument, TabNote } from '../types';
import { pitchFromLabel, standardFor } from './asciiTab';
import type { ImportedScore } from './types';

export interface NjNote {
  s: number;
  f: number;
  tie?: boolean;
}
export interface NjEvent {
  d: number;
  dot?: number;
  tup?: number;
  rest?: boolean;
  grace?: boolean;
  notes?: NjNote[];
}
export interface NjBar {
  /** 楽譜に印刷されている小節番号（あれば）。読み飛ばし・重複があっても正しい位置に置くために使う */
  n?: number | null;
  timeSig?: [number, number];
  events: NjEvent[];
}
export interface NjPage {
  bpm?: number | null;
  capo?: number | null;
  strings?: number | null;
  tuning?: string[] | null;
  timeSig?: [number, number] | null;
  bars: NjBar[];
}

/** 音符1つの長さ（4分音符 = 1） */
export function eventQuarters(e: NjEvent): number {
  const d = [1, 2, 4, 8, 16, 32, 64].includes(+e.d) ? +e.d : 4;
  let q = 4 / d;
  const dots = Math.max(0, Math.min(2, Math.round(+(e.dot ?? 0))));
  if (dots === 1) q *= 1.5;
  if (dots === 2) q *= 1.75;
  const tup = Math.round(+(e.tup ?? 0));
  if (tup >= 2) {
    // 3連符 → 2つ分の長さに3つ、5連符 → 4つ分に5つ、…
    const normal = tup === 3 ? 2 : tup === 6 ? 4 : tup === 2 ? 3 : 2 ** Math.floor(Math.log2(tup));
    q *= normal / tup;
  }
  return q;
}

const okTs = (t: unknown): t is [number, number] =>
  Array.isArray(t) && t.length === 2 && t.every((x) => Number.isFinite(+x) && +x > 0 && +x <= 32) && [1, 2, 4, 8, 16].includes(+t[1]);

export interface NotationOptions {
  instrument?: Instrument;
  bpm?: number;
}

/** 何切れ（何ページ）ぶんかの答えを、つなげて1曲にする */
export function notationToScore(pages: NjPage[], opts: NotationOptions = {}): ImportedScore {
  const warnings: string[] = [];
  const first = pages.find((p) => p && Array.isArray(p.bars)) ?? { bars: [] };
  const head = (k: keyof NjPage) => pages.map((p) => p?.[k]).find((v) => v !== null && v !== undefined);
  // 弦の数：答えの strings → チューニングの長さ → 使われている弦のいちばん大きい番号
  let maxS = 0;
  for (const p of pages) for (const b of p?.bars ?? []) for (const e of b?.events ?? []) for (const n of e?.notes ?? []) maxS = Math.max(maxS, +n.s || 0);
  const tuningLabels = (head('tuning') as string[] | undefined)?.filter((x) => typeof x === 'string') ?? null;
  let nStr = Math.round(+(head('strings') as number) || 0) || tuningLabels?.length || 0;
  if (nStr < maxS) nStr = maxS;
  if (nStr < 4 || nStr > 8) nStr = maxS > 4 ? 6 : 4;
  const instrument: Instrument = opts.instrument ?? (nStr <= 5 ? 'bass' : 'guitar');
  const std = standardFor(nStr, instrument);
  const tuning = std.map((p, i) => {
    const lab = tuningLabels && tuningLabels.length === nStr ? tuningLabels[i] : null;
    return lab ? (pitchFromLabel(lab, p) ?? p) : p;
  });
  const capo = Math.max(0, Math.min(12, Math.round(+(head('capo') as number) || 0)));
  const bpmRaw = +(head('bpm') as number);
  const bpm = opts.bpm ?? (bpmRaw >= 30 && bpmRaw <= 300 ? bpmRaw : 100);
  const spq = 60 / bpm;
  let ts: [number, number] = okTs(first.timeSig) ? [+first.timeSig[0], +first.timeSig[1]] : [4, 4];
  const startTs = ts;

  const notes: TabNote[] = [];
  let barStartQ = 0;
  let badBars = 0;
  let barNo = 0;
  let skipped = 0;
  let filled = 0;
  for (const page of pages) {
    for (const bar of page?.bars ?? []) {
      // 印刷された小節番号があれば、それに合わせる（同じ小節を2回読んだら飛ばす・抜けた小節は空ける）
      const printed = Number.isInteger(+(bar?.n ?? NaN)) && +bar.n! > 0 ? +bar.n! : null;
      if (printed !== null && barNo > 0) {
        if (printed <= barNo) {
          skipped++;
          continue;
        }
        const gap = Math.min(printed - barNo - 1, 64);
        if (gap > 0) {
          barStartQ += gap * ((ts[0] * 4) / ts[1]);
          barNo += gap;
          filled += gap;
        }
      }
      barNo++;
      if (okTs(bar.timeSig)) ts = [+bar.timeSig[0], +bar.timeSig[1]];
      const barLenQ = (ts[0] * 4) / ts[1];
      const evs = (bar?.events ?? []).filter((e) => e && !e.grace);
      const sum = evs.reduce((a, e) => a + eventQuarters(e), 0);
      const fits = Math.abs(sum - barLenQ) < 0.02;
      // 1小節目が短いときは弱起（アウフタクト）とみなして、小節の終わりにそろえる
      const pickup = barNo === 1 && sum < barLenQ - 0.02 && sum > 0;
      if (!fits && !pickup) badBars++;
      let q = barStartQ + (pickup ? barLenQ - sum : 0);
      for (const e of evs) {
        const len = eventQuarters(e);
        if (!e.rest) {
          for (const n of e.notes ?? []) {
            const start = q * spq;
            const s = Math.round(+n.s);
            const f = Math.round(+n.f);
            if (n.tie && !(f >= 0)) {
              // TABではタイの先の数字が書かれないことがある：前の音（同じ弦、なければ直前の音）をのばす
              const prev = [...notes].reverse().find((m) => (s >= 1 ? m.string === s : true) && Math.abs(m.start + m.duration - start) < 0.02);
              if (prev) prev.duration += len * spq;
              continue;
            }
            if (!(s >= 1 && s <= nStr && f >= 0 && f <= 30)) continue;
            if (n.tie) {
              // 前の音（同じ弦）をのばす
              const prev = [...notes].reverse().find((m) => m.string === s && Math.abs(m.start + m.duration - start) < 0.02);
              if (prev) {
                prev.duration += len * spq;
                continue;
              }
            }
            notes.push({
              id: newNoteId('p'),
              pitch: tuning[s - 1] + capo + f,
              start,
              duration: len * spq,
              velocity: 0.8,
              string: s,
              fret: f,
              ...(fits || pickup ? {} : { confidence: 0.3 }),
            });
          }
        }
        q += len;
      }
      // 合計がずれていても、次の小節は拍子どおりの位置から始める（ずれが後ろに広がらないように）
      barStartQ += barLenQ;
    }
  }
  if (badBars) warnings.push(`${badBars} 小節は音符の長さの合計が拍子と合いませんでした（赤い枠の音）`);
  if (filled) warnings.push(`読み取れなかった小節が ${filled} 小節あります（空けてあります）`);
  if (skipped) warnings.push(`同じ小節を2回読んだ所は1回にしました（${skipped} 小節）`);
  if (!notes.length) warnings.push('音が見つかりませんでした');
  return {
    bars: barNo,
    bpm,
    timeSig: startTs,
    tracks: [{ name: instrument === 'bass' ? 'ベース' : 'ギター', instrument, tuning, capo, notes }],
    warnings,
  };
}
