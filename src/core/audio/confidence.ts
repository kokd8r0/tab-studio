// 検出した音の「確からしさ」（0〜1）を計算する。画面で「要確認」の印をつけるのに使う。
//
// 使う手がかり:
//  ・強さ velocity … AIの「鳴っている確率」の平均。本物の音はたいてい 0.5 以上
//  ・出だしの強さ onsetPeak … AIの「出だし確率」。弾いた瞬間がはっきりした音ほど高い（解析直後のみ分かる）
//  ・長さ … 50ミリ秒前後のとても短い音は雑音のことが多い
//  ・倍音らしさ … 同時に鳴っている「もっと強い音」の +12/+19/+24/+28 半音上で、ずっと弱い → 倍音のゴーストかも
//  ・鳴り続けの弾き直しらしさ … 同じ高さの音が終わった瞬間に始まる → 鳴り続けをAIが2つに分けたかも
//
// しきい値の目安（scripts/eval-transcribe.ts の合成音5曲での結果から）:
//   0.3 未満 … かなり怪しい（CONFIDENCE_DOUBTFUL_THRESHOLD）
//   0.5 未満 … 要確認（CONFIDENCE_REVIEW_THRESHOLD）。ゴースト除去で残ったニセの音の約7割がここに入り、
//              正しい音は約4%だけ（コードの中の弱いオクターブなど、本当に紛らわしい音）
//   0.5 以上 … ふつう／ほぼ確実
import type { NoteEvent } from '../types';
import { HARMONIC_INTERVALS } from './ghosts';

/** これ未満の確からしさの音は画面で「要確認」にするのがおすすめ */
export const CONFIDENCE_REVIEW_THRESHOLD = 0.5;
/** これ未満は「かなり怪しい」（色を濃くする・まとめて消す候補にする など） */
export const CONFIDENCE_DOUBTFUL_THRESHOLD = 0.3;

/** 解析直後にだけ分かる、音ごとの追加情報（NoteEvent の形は変えられないので ID で覚えておく） */
export interface NoteFeatures {
  id: string;
  /** AIの出だし確率の最大値（0〜1） */
  onsetPeak: number;
  /** 見つけ方（'onset' / 'inferred' / 'melodia'） */
  source: 'onset' | 'inferred' | 'melodia';
}

interface Stored extends NoteFeatures {
  /** 解析直後に計算した確からしさ（前後の音も見たもの） */
  score?: number;
  /** 計算したときの高さと時刻（ユーザーが音を動かしたら使わない） */
  pitch?: number;
  start?: number;
}

/** ID → 追加情報。メモリを食いすぎないよう上限を超えたら古いものから消す */
const store = new Map<string, Stored>();
const STORE_LIMIT = 50_000;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** transcribe.ts から呼ぶ：解析で見つけた音の追加情報を覚え、確からしさを計算しておく */
export function rememberFeatures(feats: NoteFeatures[], notes: NoteEvent[]): void {
  for (const f of feats) {
    store.delete(f.id);
    store.set(f.id, { ...f });
  }
  const scores = scoreConfidence(notes);
  for (const n of notes) {
    const s = store.get(n.id);
    if (s) {
      s.score = scores.get(n.id);
      s.pitch = n.pitch;
      s.start = n.start;
    }
  }
  while (store.size > STORE_LIMIT) store.delete(store.keys().next().value as string);
}

/** 覚えている追加情報（無ければ undefined。MIDIから読んだ音・保存から戻した音などは無い） */
export function getFeatures(id: string): NoteFeatures | undefined {
  return store.get(id);
}

/** 1つの音だけで分かる部分の点数（強さ・出だし・長さ） */
function baseScore(n: NoteEvent, onsetPeak: number | undefined): number {
  const a = clamp01((n.velocity - 0.2) / 0.5); // 0.2 → 0、0.45 → 0.5、0.7 → 1
  const o = onsetPeak === undefined ? a : clamp01((onsetPeak - 0.3) / 0.5); // 0.3 → 0、0.8 → 1
  const d = clamp01((n.duration - 0.05) / 0.1); // 50ms → 0、150ms → 1
  return 0.55 * a + 0.25 * o + 0.2 * d;
}

/**
 * 音のリスト全体を見て、それぞれの確からしさ（0〜1）を計算する。
 * 前後・同時の音との関係（倍音・鳴り続け）も見るので、1音ずつより正確。
 * 音を編集したあとに呼び直してもよい（そのときは出だしの強さは解析直後のものを使う）。
 * @returns ID → 確からしさ（CONFIDENCE_REVIEW_THRESHOLD = 0.5 未満なら要確認）
 */
export function scoreConfidence(notes: NoteEvent[]): Map<string, number> {
  const sorted = notes.slice().sort((a, b) => a.start - b.start);
  const out = new Map<string, number>();
  const SIM = 0.025; // 「同時」とみなすずれ（秒）
  for (let i = 0; i < sorted.length; i++) {
    const n = sorted[i];
    const f = store.get(n.id);
    const fOk = f && (f.pitch === undefined || (f.pitch === n.pitch && Math.abs((f.start ?? n.start) - n.start) < 1e-6));
    let score = baseScore(n, fOk ? f!.onsetPeak : undefined);

    // 近くの音だけ見る（前は 10 秒以内に始まった音まで。長く鳴る音もあるので広めに）
    let lo = i;
    while (lo > 0 && sorted[lo - 1].start > n.start - 10) lo--;
    let hi = i;
    while (hi < sorted.length - 1 && sorted[hi + 1].start < n.start + SIM) hi++;

    // --- 倍音らしさ ---
    let harm = 0;
    for (let j = lo; j <= hi; j++) {
      const q = sorted[j];
      if (q === n || q.velocity <= n.velocity) continue;
      if (!HARMONIC_INTERVALS.includes(n.pitch - q.pitch)) continue;
      // q が n の始まりの時点で鳴っている
      if (q.start > n.start + SIM || q.start + q.duration < n.start + 0.02) continue;
      const ratio = n.velocity / q.velocity;
      const w = Math.abs(q.start - n.start) <= SIM ? 1 : 0.6; // 同時に始まったほうが怪しい
      harm = Math.max(harm, w * clamp01((0.85 - ratio) / 0.35));
    }
    if (harm > 0) {
      // 同時に「倍音では説明できない音」が2つ以上ある → コード。コードの中のオクターブは本物が多いので弱める
      const together = sorted.filter((m) => m !== n && Math.abs(m.start - n.start) <= 0.04);
      const independent = together.filter(
        (m) => !together.some((k) => k !== m && HARMONIC_INTERVALS.includes(m.pitch - k.pitch) && k.velocity > m.velocity),
      );
      if (independent.length >= 2) harm *= 0.5;
      score *= 1 - 0.6 * harm;
    }

    // --- 鳴り続けの弾き直しらしさ（同じ高さの音が、ちょうどこの音の始まりまで鳴っていた） ---
    for (let j = lo; j < i; j++) {
      const p = sorted[j];
      if (p.pitch !== n.pitch || p.start >= n.start) continue;
      const end = p.start + p.duration;
      if (end < n.start - 0.015) continue;
      const pf = store.get(p.id);
      let r = 0.5; // 出だしの強さが分からないときは「少し怪しい」
      if (fOk && pf) r = clamp01((0.85 - f!.onsetPeak / Math.max(1e-6, pf.onsetPeak)) / 0.35);
      score *= 1 - 0.4 * r;
      break;
    }
    out.set(n.id, clamp01(score));
  }
  return out;
}

/**
 * 1つの音の確からしさ（0〜1）。解析直後の音なら、前後の音も見て計算した値を返す。
 * 編集した音・MIDIから読んだ音などは、その音だけ（強さ・長さ）で計算する。
 * まとめて表示し直すときは scoreConfidence(全部の音) のほうが正確。
 * 目安: CONFIDENCE_REVIEW_THRESHOLD（0.5）未満 = 要確認、CONFIDENCE_DOUBTFUL_THRESHOLD（0.3）未満 = かなり怪しい。
 */
export function noteConfidence(n: NoteEvent): number {
  const f = store.get(n.id);
  if (f && f.score !== undefined && f.pitch === n.pitch && f.start !== undefined && Math.abs(f.start - n.start) < 1e-6) {
    return f.score;
  }
  const same = f && f.pitch === n.pitch && f.start !== undefined && Math.abs(f.start - n.start) < 1e-6;
  return clamp01(baseScore(n, same ? f!.onsetPeak : undefined));
}
