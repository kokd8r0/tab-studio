// 「曲全体を自動で解析」するモジュール。
// 3〜6分の曲を一度に AI に通すと iPhone はメモリ不足で落ちやすいので、
// 約1分ずつの「区切り（チャンク）」に分けて順番に解析し、あとでつなぎ合わせる。
//
// 流れ:
//   1. planChunks      … 区切り方を決める（となりの区切りと約3秒ずつ重ねる）
//   2. analyzeWhole    … 区切りごとに toMono22050 → analyzeRaw（AI）。確率の表（raw）と音（samples）をとっておく
//   3. notesFromChunks … 区切りをつないで音符にする（スライダーを動かしたときは、これだけ呼び直す。AI は回さない）
//
// ■ なぜ「1回で解析したとき」と同じ結果になるのか
//   AI（Basic Pitch）は、音を約2秒の窓に区切って1つずつ計算している（窓は 36164サンプル ≒ 1.640秒 ずつずれる）。
//   ・区切りの開始を、この窓のずらし幅の倍数にそろえる → 区切りの中の窓は、1回で解析したときの窓とまったく同じ
//   ・ただし区切りの「最初の窓」（前に無音を足される）と「最後の窓」（後ろが無音で埋まる）は、窓の中の音の
//     大きさの基準が変わるので結果が少しずれる。それ以外の窓の結果は1回で解析したときと完全に一致する（テストで確認）
//   そこで notesFromChunks は、確率の表を「窓の境目」でつなぎ直す（各区切りの、ずれていない窓だけを使う）。
//   つないだ表は1回で解析した表と同じなので、そのあとの音符づくり（ゴースト除去・出だしの合わせ直し）も
//   曲全体をまとめて1回で行える → つなぎ目で音が2つになったり、長い音が切れたりしない。
//   （重なりは 1.82秒以上 あれば足りる。既定は3秒）
//   区切りがそろっていない（alignSec を変えた等）ときは、区切りごとに音符を作ってつなぐ方法（stitchChunkNotes）に切り替える。
//
// ■ メモリの目安（22050Hz モノラル）
//   ・samples（波形）: 1分あたり約 5.3MB。区切りどうしで1つの大きな配列を共有するので、重なりのぶんは増えない
//   ・raw（確率の表）: frames + onsets で 1分あたり約 7.3MB（88音 × 2 × 約86フレーム/秒 × 8バイト）
//     contours（細かい音程。今は使っていない）も残すと 1分あたり さらに約 10.9MB 増えるので、既定では捨てる
//   5分の曲（既定の 約60秒区切り・3秒重ね → 5区切り）だと samples 約26MB + raw 約38MB ≒ 64MB
//   （contours も残すと約121MB）。estimateWholeMemoryMB で計算できる。
//   これとは別に、decodeFile の AudioBuffer（44.1kHz ステレオで 1分あたり約21MB）がある。
//   AI の計算そのもの（テンソル）は区切りごとに解放されるので、区切りが増えても増えない。
//   → 5分くらいまでは既定のままでよい。6分を超える曲や古い iPhone では range で範囲を絞るのがおすすめ。

import type { NoteEvent, Progress } from '../types';
import { toMono22050, TARGET_SAMPLE_RATE, type AudioBufferLike } from './decode';
import {
  analyzeRaw,
  notesFromRaw,
  MAX_ANALYSIS_SECONDS,
  type RawOutput,
  type TranscribeRunOptions,
} from './transcribe';
import { getFeatures, noteConfidence, rememberFeatures, type NoteFeatures } from './confidence';
import { newNoteId } from './ids';

// ---------------------------------------------------------------------------
// 定数（Basic Pitch の窓の大きさ。transcribe.ts と同じ値）
// ---------------------------------------------------------------------------

const SR = TARGET_SAMPLE_RATE;
/** AI に1回で渡す音の長さ（サンプル） */
const WIN_SAMPLES = SR * 2 - 256; // 43844
/** 窓の前後の「使わない部分」の半分（サンプル）。最初の窓の前にはこれだけ無音が足される */
const HALF_OVERLAP = (30 * 256) / 2; // 3840
/** 窓をずらす幅（サンプル） */
const HOP_SAMPLES = WIN_SAMPLES - 30 * 256; // 36164
/** 1つの窓から出てくるフレーム数 */
const FRAMES_PER_WIN = 142;

/**
 * AI（Basic Pitch）が内部で約2秒の窓をずらす幅（秒）= 36164 / 22050 ≒ 1.640秒。
 * 区切りの開始をこの倍数にそろえると、1回で解析したときと同じ窓・同じ時刻のきざみになる。
 */
export const MODEL_WINDOW_HOP_SEC = HOP_SAMPLES / SR;

/** 曲全体の解析の既定値 */
export const WHOLE_DEFAULTS = {
  /** 1つの区切りの長さの目安（秒）。実際は窓の幅にそろえるので 60.4秒 になる */
  chunkSec: 60,
  /** となりの区切りと重ねる長さ（秒）。1.82秒以上なら1回で解析したときと同じ結果になる */
  overlapSec: 3,
  /** （音符でつなぐとき）つなぎ目で「同じ音」とみなす出だしのずれ（秒） */
  dedupeSec: 0.04,
  /** （音符でつなぐとき）区切りの始まりからこの秒数以内に出る音は「前から鳴り続けていた音の続き」の可能性がある */
  edgeSec: 0.35,
};

// ---------------------------------------------------------------------------
// 型
// ---------------------------------------------------------------------------

/** 1つの区切り（秒）。keepStart〜keepEnd の部分の結果をこの区切りから使う */
export interface ChunkPlan {
  start: number;
  end: number;
  keepStart: number;
  keepEnd: number;
}

export interface PlanOptions {
  /** 1つの区切りの長さの目安（秒）。既定 60 */
  chunkSec?: number;
  /** 重ねる長さ（秒）。既定 3。1.82 以上にすること */
  overlapSec?: number;
  /** 区切りの開始をそろえる幅（秒）。既定 MODEL_WINDOW_HOP_SEC。0 ならそろえない（つなぎ目の精度が下がる） */
  alignSec?: number;
}

/** 解析した1つの区切り */
export interface WholeChunk {
  /** AI の確率の表（既定では contours は空） */
  raw: RawOutput;
  /**
   * AI に渡した音（22050Hz モノラル）。analyzeWhole の結果では、全部の区切りが1つの大きな配列を共有している
   * （重なりの部分は、つなぎ目より後ろは次の区切りの音。もとの音源が同じなので中身は同じ）
   */
  samples: Float32Array;
  /** samples[0] の時刻（音源の先頭からの秒） */
  start: number;
  /** samples の最後の時刻（秒） */
  end: number;
  keepStart: number;
  keepEnd: number;
}

export interface WholeResult {
  /** つなぎ合わせた音符（confidence つき、早い順） */
  notes: NoteEvent[];
  /** 区切りごとの結果。スライダーを動かしたら notesFromChunks(chunks, 新しい設定) で作り直す */
  chunks: WholeChunk[];
}

export interface WholeRunOptions extends TranscribeRunOptions, PlanOptions {
  /** contours（細かい音程。今は使っていない）も残す。メモリが約2.5倍になる。既定 false */
  keepContours?: boolean;
}

/** stitchChunkNotes に渡す、区切りごとの音符 */
export interface ChunkNotes {
  /** その区切りで見つかった音符（全部。keep の外も含める） */
  notes: NoteEvent[];
  start: number;
  end: number;
  keepStart: number;
  keepEnd: number;
}

export interface StitchOptions {
  dedupeSec?: number;
  edgeSec?: number;
}

// ---------------------------------------------------------------------------
// 1. 区切り方を決める
// ---------------------------------------------------------------------------

/** 長さ lenSec の区切りの中で、後ろが無音で埋められずに済む窓の数 */
function fullWindows(lenSec: number): number {
  const len = Math.round(lenSec * SR);
  return Math.max(0, Math.floor((len + HALF_OVERLAP - WIN_SAMPLES) / HOP_SAMPLES) + 1);
}

/**
 * 曲（または range の範囲）を、少しずつ重なった区切りに分ける。
 * ・区切りの開始は alignSec の倍数（range.start から数えて）
 * ・最後の区切りがとても短くなるときは、1つ前の区切りを最後まで伸ばす
 * ・短い曲（約75秒以下）は区切らない（1つだけ）
 * ・つなぎ目（keepEnd = 次の keepStart）は、両方の区切りの結果が正確な所（端の窓をよけた所）に置く。
 *   既定ではちょうど窓の境目になる
 * keepStart〜keepEnd は隙間も重なりもなく並び、最初は範囲の始まり、最後は範囲の終わりになる。
 */
export function planChunks(
  duration: number,
  range?: { start: number; end: number },
  opts: PlanOptions = {},
): ChunkPlan[] {
  const rs = Math.max(0, Math.min(duration, range?.start ?? 0));
  const re = Math.max(rs, Math.min(duration, range?.end ?? duration));
  const len = re - rs;
  if (!(len > 0)) return [];

  const overlap = Math.max(0, opts.overlapSec ?? WHOLE_DEFAULTS.overlapSec);
  const chunkSec = Math.max(overlap + 0.5, opts.chunkSec ?? WHOLE_DEFAULTS.chunkSec);
  const align = Math.max(0, opts.alignSec ?? MODEL_WINDOW_HOP_SEC);
  // 区切りをずらす幅 = 長さ − 重なり（窓の幅の倍数に丸める）
  let step = chunkSec - overlap;
  if (align > 0) step = Math.max(1, Math.round(step / align)) * align;
  // 1つの区切りの最大の長さ（少し長めは許す。ただし MAX_ANALYSIS_SECONDS まで）
  const maxChunk = Math.max(step + overlap, Math.min(MAX_ANALYSIS_SECONDS, (step + overlap) * 1.25));

  if (len <= maxChunk) return [{ start: rs, end: re, keepStart: rs, keepEnd: re }];

  // 区切り k は [rs + k*step, rs + k*step + step + overlap)。最後は re まで
  let n = Math.max(1, Math.ceil((len - overlap) / step - 1e-9));
  const starts: number[] = [];
  const ends: number[] = [];
  for (let k = 0; k < n; k++) {
    starts.push(rs + k * step);
    ends.push(k === n - 1 ? re : Math.min(re, rs + k * step + step + overlap));
  }
  // 最後の区切りが短すぎる（新しい部分が step の1/4 未満）→ 1つ前を最後まで伸ばす
  const lastLen = re - starts[n - 1];
  if (n >= 2 && lastLen < overlap + step * 0.25 && re - starts[n - 2] <= maxChunk) {
    starts.pop();
    ends.pop();
    n -= 1;
    ends[n - 1] = re;
  }

  const H = MODEL_WINDOW_HOP_SEC;
  const aligned = align > 0 && Math.abs(align / H - Math.round(align / H)) < 1e-9;
  const out: ChunkPlan[] = [];
  for (let k = 0; k < n; k++) {
    const keepStart = k === 0 ? rs : out[k - 1].keepEnd;
    let keepEnd = re;
    if (k < n - 1) {
      // 正確な所: この区切りは「後ろが無音で埋まらない窓」まで、次の区切りは「最初の窓」のあとから
      const cleanEnd = starts[k] + fullWindows(ends[k] - starts[k]) * H;
      const cleanStart = starts[k + 1] + H;
      if (cleanStart <= cleanEnd + 1e-9) {
        keepEnd = (cleanStart + cleanEnd) / 2;
        if (aligned) {
          // 窓の境目にそろえる（範囲の中で真ん中にいちばん近い境目）
          const lo = Math.ceil((cleanStart - rs) / H - 1e-6);
          const hi = Math.floor((cleanEnd - rs) / H + 1e-6);
          const w = Math.min(hi, Math.max(lo, Math.floor((keepEnd - rs) / H + 1e-6)));
          keepEnd = rs + w * H;
        }
      } else {
        keepEnd = (starts[k + 1] + ends[k]) / 2; // 重なりが短すぎる → 真ん中で切り替える
      }
      keepEnd = Math.min(ends[k], Math.max(keepStart + 1e-6, keepEnd));
    }
    out.push({ start: starts[k], end: ends[k], keepStart, keepEnd });
  }
  return out;
}

/**
 * メモリの目安（MB）。画面で「この曲だと約◯MB使います」と出すときなどに。
 * decodeFile の AudioBuffer のぶんは含まない。
 */
export function estimateWholeMemoryMB(
  duration: number,
  opts: PlanOptions & { keepContours?: boolean } = {},
  range?: { start: number; end: number },
): { chunks: number; analyzedSec: number; samplesMB: number; rawMB: number; totalMB: number } {
  const plan = planChunks(duration, range, opts);
  if (plan.length === 0) return { chunks: 0, analyzedSec: 0, samplesMB: 0, rawMB: 0, totalMB: 0 };
  const sec = plan.reduce((s, c) => s + (c.end - c.start), 0);
  const fps = SR / 256;
  // 波形は1つの配列を共有するので「範囲の長さ」ぶんだけ
  const samplesMB = ((plan[plan.length - 1].end - plan[0].start) * SR * 4) / 1e6;
  const perFrame = (88 + 88 + (opts.keepContours ? 264 : 0)) * 8; // JS の数の配列は1つ8バイト
  const rawMB = (sec * fps * perFrame) / 1e6;
  return { chunks: plan.length, analyzedSec: sec, samplesMB, rawMB, totalMB: samplesMB + rawMB };
}

// ---------------------------------------------------------------------------
// 2. 区切りごとに AI に通す
// ---------------------------------------------------------------------------

function abortError(): Error {
  const e = new Error('解析を中止しました');
  e.name = 'AbortError';
  return e;
}

/** UI が固まらないように、ブラウザに一瞬処理を返す（使い終わったメモリの片付けの機会にもなる） */
const yieldToBrowser = () => new Promise<void>((r) => setTimeout(r, 0));

/** 秒 → "1:03" の形 */
function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec + 1e-6));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * 曲全体（または range の範囲）を区切りながら解析する。
 *
 * @param buf decodeFile で得た AudioBuffer
 * @param opts しきい値など（notesFromRaw と同じ）＋ chunkSec / overlapSec / keepContours。backend もここで指定
 * @param onProgress 進み具合（0〜1）と「全体を解析中… 2/5（0:57〜1:58）」のような説明文
 * @param signal 中止用。区切りの合間でも、区切りの途中でも止まる（name = 'AbortError' のエラー）
 * @param range 解析する範囲（秒）。省略すると曲全体
 */
export async function analyzeWhole(
  buf: AudioBufferLike,
  opts: WholeRunOptions = {},
  onProgress?: Progress,
  signal?: AbortSignal,
  range?: { start: number; end: number },
): Promise<WholeResult> {
  if (signal?.aborted) throw abortError();
  const sr = buf.sampleRate;
  const duration = buf.length / sr;
  const plan = planChunks(duration, range, opts);
  if (plan.length === 0) {
    onProgress?.(1, '完了');
    return { notes: [], chunks: [] };
  }
  // 進み具合は「解析した秒数」の割合（最後の区切りが長い/短いときもなめらかに進む）
  const total = plan.reduce((s, c) => s + (c.end - c.start), 0);
  const report = (r: number, label: string) => onProgress?.(Math.max(0, Math.min(0.98, r * 0.98)), label);

  // samples[0] の本当の時刻（sliceToMono と同じ丸め方。ずれは 1サンプル未満）。
  // 小数の計算誤差で1サンプル手前から切り出さないよう、1/4サンプルだけ後ろを指定する
  const sliceFrom = (t: number) => t + 0.25 / sr;
  const realStart = (t: number) => Math.max(0, Math.min(buf.length, Math.floor(sliceFrom(t) * sr))) / sr;
  const t0 = realStart(plan[0].start);
  // 全部の区切りで共有する波形の入れ物（重なりのぶんメモリを使わないように）
  let all = new Float32Array(Math.ceil((plan[plan.length - 1].end - t0) * SR) + 64);
  const placed: { offset: number; length: number }[] = [];

  const chunks: Omit<WholeChunk, 'samples'>[] = [];
  let done = 0;
  for (let i = 0; i < plan.length; i++) {
    if (signal?.aborted) throw abortError();
    const p = plan[i];
    const len = p.end - p.start;
    const label = `全体を解析中… ${i + 1}/${plan.length}（${mmss(p.start)}〜${mmss(p.end)}）`;
    report(done / total, label);

    // この区切りだけ 22050Hz モノラルにする（曲全体を一度に変換しないのでメモリが少なくて済む）
    const samples = await toMono22050(buf, { start: sliceFrom(p.start), end: p.end });
    if (signal?.aborted) throw abortError();
    const start = realStart(p.start);

    const raw = await analyzeRaw(
      samples,
      { backend: opts.backend },
      (r, l) => report((done + r * len) / total, l && l.startsWith('AIモデル') ? `${label}・${l}` : label),
      signal,
    );

    // 共有の入れ物に書き写す。重なりの部分は、つなぎ目（keepStart）より後ろだけ上書きする
    const offset = Math.round((start - t0) * SR);
    if (offset + samples.length > all.length) {
      const bigger = new Float32Array(offset + samples.length);
      bigger.set(all);
      all = bigger;
    }
    const from = i === 0 ? 0 : Math.max(0, Math.min(samples.length, Math.round((p.keepStart - start) * SR)));
    all.set(samples.subarray(from), offset + from);
    placed.push({ offset, length: samples.length });

    chunks.push({
      // contours は今は使わないので捨てる（メモリ節約）
      raw: opts.keepContours ? raw : { frames: raw.frames, onsets: raw.onsets, contours: [] },
      start,
      end: start + samples.length / SR,
      keepStart: p.keepStart,
      keepEnd: p.keepEnd,
    });
    done += len;
    // 区切りごとに一息つく（AI の計算用のメモリは analyzeRaw の中で解放済み。この区切りの samples もここで手放す）
    await yieldToBrowser();
  }
  if (signal?.aborted) throw abortError();
  // 各区切りの samples は、共有の入れ物の一部（コピーしない）
  const out: WholeChunk[] = chunks.map((c, i) => ({
    ...c,
    samples: all.subarray(placed[i].offset, placed[i].offset + placed[i].length),
  }));
  onProgress?.(0.98, '音符にまとめ中');
  await yieldToBrowser();
  const notes = notesFromChunks(out, opts);
  onProgress?.(1, '完了');
  return { notes, chunks: out };
}

// ---------------------------------------------------------------------------
// 3. つないで音符にする
// ---------------------------------------------------------------------------

/**
 * 区切りの確率の表を「窓の境目」でつないで、1回で解析したときと同じ表を作る。
 * 区切りがそろっていない・重なりが足りないなどでつなげないときは null。
 */
function spliceChunks(chunks: WholeChunk[]): { raw: RawOutput; samples: Float32Array; start: number } | null {
  const H = MODEL_WINDOW_HOP_SEC;
  const t0 = chunks[0].start;
  const near = (x: number) => Math.abs(x - Math.round(x)) < 1e-3;
  const W: number[] = []; // 各区切りの開始（窓の番号）
  const S: number[] = []; // 各区切りのつなぎ目（窓の番号）。S[k] = 区切り k を使い始める窓
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    const w = (c.start - t0) / H;
    const s = (c.keepStart - t0) / H;
    if (!near(w) || !near(s)) return null;
    W.push(Math.round(w));
    S.push(Math.round(s));
  }
  const frames: number[][] = [];
  const onsets: number[][] = [];
  const contours: number[][] = [];
  const withContours = chunks.every((c) => c.raw.contours.length === c.raw.frames.length && c.raw.frames.length > 0);
  for (let k = 0; k < chunks.length; k++) {
    const c = chunks[k];
    const n = c.raw.frames.length;
    // 区切りの最初の窓は（最初の区切り以外）使わない。最後の区切り以外は「後ろが無音で埋まる窓」も使わない
    if (k > 0 && S[k] < W[k] + 1) return null;
    const a = (S[k] - W[k]) * FRAMES_PER_WIN;
    let b = n;
    if (k < chunks.length - 1) {
      if (S[k + 1] > W[k] + fullWindows(c.end - c.start)) return null;
      b = (S[k + 1] - W[k]) * FRAMES_PER_WIN;
      if (b > n || b <= a) return null;
    }
    // 行（配列）をそのまま参照するだけ（コピーしない）
    for (let f = a; f < b; f++) {
      frames.push(c.raw.frames[f]);
      onsets.push(c.raw.onsets[f]);
      if (withContours) contours.push(c.raw.contours[f]);
    }
  }

  // 波形: analyzeWhole の結果なら全部が1つの配列を共有しているので、そのまま全体を指す（コピーしない）
  const last = chunks[chunks.length - 1];
  const total = Math.round((last.start - t0) * SR) + last.samples.length;
  const first = chunks[0].samples;
  let samples: Float32Array;
  const shared = chunks.every(
    (c) =>
      c.samples.buffer === first.buffer &&
      c.samples.byteOffset === first.byteOffset + Math.round((c.start - t0) * SR) * 4,
  );
  if (shared && first.byteOffset + total * 4 <= first.buffer.byteLength) {
    samples = new Float32Array(first.buffer, first.byteOffset, total);
  } else {
    // 別々の配列 → 1つにまとめる（つなぎ目より後ろは次の区切りの音）
    samples = new Float32Array(total);
    chunks.forEach((c, k) => {
      const off = Math.round((c.start - t0) * SR);
      const from = k === 0 ? 0 : Math.max(0, Math.min(c.samples.length, Math.round((c.keepStart - c.start) * SR)));
      samples.set(c.samples.subarray(from, Math.min(c.samples.length, total - off)), off + from);
    });
  }
  return { raw: { frames, onsets, contours: withContours ? contours : [] }, samples, start: t0 };
}

/**
 * 区切りごとの結果 → 1つの音符リスト（confidence つき、早い順）。AI は使わないので一瞬（5分の曲で1秒未満）。
 * スライダー（しきい値など）を動かしたら、これを新しい設定で呼び直す。
 * （opts.timeOffset は無視する。時刻は各区切りの start から決まる）
 *
 * @param how 'auto'（既定）= 確率の表をつなげるならそうする（1回で解析したのと同じ結果）、だめなら音符でつなぐ。
 *   'frames' / 'notes' でどちらかに決めることもできる（'frames' でつなげないときは 'notes' になる）
 */
export function notesFromChunks(
  chunks: WholeChunk[],
  opts: TranscribeRunOptions = {},
  how: 'auto' | 'frames' | 'notes' = 'auto',
): NoteEvent[] {
  if (chunks.length === 0) return [];
  if (how !== 'notes') {
    const sp = spliceChunks(chunks);
    if (sp) {
      // つないだ表で、曲全体をまとめて音符にする（ゴースト除去・出だしの合わせ直し・確からしさも全体で）
      const notes = notesFromRaw(sp.raw, opts, sp.start, sp.samples);
      return notes.map((n) => ({ ...n, confidence: noteConfidence(n) }));
    }
  }
  // 予備の方法: 区切りごとに音符にしてから、つなぎ目を直す
  const parts: ChunkNotes[] = chunks.map((c) => ({
    notes: notesFromRaw(c.raw, opts, c.start, c.samples),
    start: c.start,
    end: c.end,
    keepStart: c.keepStart,
    keepEnd: c.keepEnd,
  }));
  const merged = stitchChunkNotes(parts);
  // 確からしさは「つないだあとの全体」で計算し直す（つなぎ目の前後の音も見えるように）
  const feats: NoteFeatures[] = [];
  for (const n of merged) {
    const f = getFeatures(n.id);
    if (f) feats.push({ id: f.id, onsetPeak: f.onsetPeak, source: f.source });
  }
  rememberFeatures(feats, merged);
  return merged.map((n) => ({ ...n, confidence: noteConfidence(n) }));
}

interface Cand {
  n: NoteEvent;
  ci: number;
  /** keepStart〜keepEnd の中で始まる音（＝この区切りが「担当」の音） */
  home: boolean;
}

/**
 * 区切りごとの音符をつなぎ合わせる（予備の方法。AI もゴースト除去も使わない、ただの整理）。
 * ・各区切りから keepStart〜keepEnd に始まる音を使う（境目の前後 dedupeSec の音も候補にする＝取りこぼし防止）
 * ・別の区切りに出た「同じ高さ・出だしが dedupeSec 以内」の音は1つにまとめる（担当の区切りの音を優先）
 * ・つなぎ目（keepEnd）をまたいで鳴る音は、終わりを次の区切りの結果から取る（そこは次の区切りのほうが正確）。
 *   次の区切りに同じ出だしの音がある → その終わり。無ければ、次の区切りの始まりすぐに出た同じ高さの音（＝続き）の終わり
 * ・ID の重複をなくし、出だしの早い順に並べる
 */
export function stitchChunkNotes(parts: ChunkNotes[], o: StitchOptions = {}): NoteEvent[] {
  const D = o.dedupeSec ?? WHOLE_DEFAULTS.dedupeSec;
  const edge = o.edgeSec ?? WHOLE_DEFAULTS.edgeSec;
  const last = parts.length - 1;
  if (parts.length === 0) return [];

  // --- 候補を集める ---
  const cands: Cand[] = [];
  parts.forEach((p, ci) => {
    const lo = ci === 0 ? -Infinity : p.keepStart - D;
    const hi = ci === last ? Infinity : p.keepEnd + D;
    for (const n of p.notes) {
      if (n.start < lo || n.start >= hi) continue;
      const home = (ci === 0 || n.start >= p.keepStart) && (ci === last || n.start < p.keepEnd);
      cands.push({ n, ci, home });
    }
  });
  cands.sort((a, b) => a.n.start - b.n.start || Number(b.home) - Number(a.home));

  // 端からの遠さ（大きいほど、その区切りの中でよく見えていた音）
  const edgeDist = (c: Cand) => {
    const p = parts[c.ci];
    return Math.min(c.n.start - p.start, p.end - c.n.start);
  };
  const better = (a: Cand, b: Cand) => (a.home !== b.home ? a.home : edgeDist(a) > edgeDist(b));

  // --- 重なりで2回出た同じ音を1つにする ---
  const kept: Cand[] = [];
  const byPitch = new Map<number, number[]>(); // 高さ → kept の番号（出だしの早い順）
  for (const c of cands) {
    const list = byPitch.get(c.n.pitch) ?? [];
    let dup = -1;
    for (let k = list.length - 1; k >= 0; k--) {
      const a = kept[list[k]];
      if (a.n.start < c.n.start - D - 1e-9) break;
      if (a.ci !== c.ci && Math.abs(a.n.start - c.n.start) <= D + 1e-9) {
        dup = list[k];
        break;
      }
    }
    if (dup >= 0) {
      if (better(c, kept[dup])) kept[dup] = c;
      continue;
    }
    list.push(kept.length);
    byPitch.set(c.n.pitch, list);
    kept.push(c);
  }

  // --- つなぎ目をまたぐ音の終わりを、次の区切りの結果に合わせる ---
  const out: NoteEvent[] = [];
  for (const c of kept) {
    let n = c.n;
    let end = n.start + n.duration;
    let j = c.ci;
    while (j < last && end > parts[j].keepEnd) {
      const next = parts[j + 1];
      let found: NoteEvent | null = null;
      for (const m of next.notes) {
        if (m.pitch !== n.pitch) continue;
        if (Math.abs(m.start - n.start) <= D) {
          found = m; // 次の区切りでも同じ出だしが見えている
          break;
        }
        // 次の区切りの始まりすぐに出た同じ高さの音＝前から鳴り続けている音の続き
        if (!found && m.start >= next.start - 1e-6 && m.start <= next.start + edge && m.start >= n.start && m.start <= end) {
          found = m;
        }
      }
      if (!found) break;
      const e2 = found.start + found.duration;
      if (e2 <= parts[j].keepEnd) break; // 次の区切りでは、つなぎ目より前に終わっている → この区切りの結果のまま
      end = e2;
      j += 1;
    }
    if (end !== n.start + n.duration) n = { ...n, duration: end - n.start };
    out.push(n);
  }

  // --- ID の重複をなくして並べる ---
  const seen = new Set<string>();
  for (let i = 0; i < out.length; i++) {
    if (seen.has(out[i].id)) out[i] = { ...out[i], id: newNoteId('n') };
    seen.add(out[i].id);
  }
  out.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return out;
}
