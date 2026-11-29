// 音（モノラル 22050Hz の波形）から「どの高さの音が、いつ、どれくらい鳴ったか」を検出するモジュール。
// Spotify の Basic Pitch という AI モデルを使う。
//
// 流れ:
//   1. AIモデルを読み込む（初回だけ。2回目以降は使い回す）
//   2. 音を約2秒ずつの区切り（少しずつ重ねて）に分けて AI に通す
//      → 1フレーム（約11.6ミリ秒）ごとに「各音程が鳴っている確率」「音の出だしの確率」が出てくる
//   3. 確率の表を「音符のリスト」にまとめる（postprocess.ts。Basic Pitch の outputToNotesPoly と同じ計算で約100倍速い）
//   4. ゴースト（鳴り続け・倍音のニセの音）を控えめに取り除く（ghosts.ts）
//   5. このアプリの NoteEvent の形（秒・MIDI番号・強さ0〜1・ID）に直し、短すぎる音や
//      ギターで弾けない高さの音を捨てる。確からしさ（confidence.ts）も計算しておく
//
// ■ 1〜2（重い）は analyzeRaw、3〜5（一瞬）は notesFromRaw。transcribe は両方を続けて呼ぶだけ。
//   analyzeRaw の結果（RawOutput）をとっておけば、しきい値のスライダーを動かすたびに
//   notesFromRaw だけ呼び直せばよい（AIを回し直さなくてよい）。
//
// ■ 解析の長さの目安: 1回あたり 最大90秒（MAX_ANALYSIS_SECONDS）。
//   iPhone はメモリが少なく、長い音を一度に解析すると Safari ごと落ちることがある。
//   長い曲は範囲を区切って何回かに分けて解析すること。
//
// ■ 時刻について: 返す NoteEvent.start は「音源の先頭からの秒」にするため、
//   切り出した範囲の開始秒 range.start を transcribe の5番目の引数（または opts.timeOffset）に渡すこと
//   （toMono22050(buf, range) と組で使う）。
//   timeOffset を渡さないと、切り出した部分の先頭を 0 秒とした時刻になる。

import type { GraphModel, Tensor, Tensor2D, Tensor3D } from '@tensorflow/tfjs';
import type { NoteEvent, Progress, TranscribeOptions } from '../types';
import { newNoteId } from './ids';
import { ANNOTATIONS_FPS, extractNoteFrames, type RawOutput } from './postprocess';
import { removeGhostNotes } from './ghosts';
import { rememberFeatures, type NoteFeatures } from './confidence';
import { refineOnsets } from './refine';

export type { RawOutput } from './postprocess';

/** 1回の解析でおすすめする最大の長さ（秒）。これ以上はメモリ不足で落ちる危険が増える */
export const MAX_ANALYSIS_SECONDS = 90;

/** ギターで弾ける音域（MIDI番号）。40 = 6弦開放E2、86 = 1弦22フレットD6 */
export const GUITAR_MIN_PITCH = 40;
export const GUITAR_MAX_PITCH = 86;

export type TfBackend = 'auto' | 'webgl' | 'cpu';

/** transcribe に渡せる設定（共通の TranscribeOptions + このモジュール独自の追加分） */
export interface TranscribeRunOptions extends TranscribeOptions {
  /**
   * 結果の時刻に足す秒数。toMono22050(buf, range) で切り出したなら range.start を渡す。
   * 既定 0（＝切り出した部分の先頭が0秒）
   */
  timeOffset?: number;
  /**
   * 計算に使う仕組み。'auto'（既定）= まず WebGL（GPU）を試し、だめなら CPU。
   * テスト（Node）では 'cpu' を指定する。
   */
  backend?: TfBackend;
  /**
   * 「確率が急に上がった所」も音の出だしとみなす（Basic Pitch の inferOnsets）。
   * true だと弱い出だしも拾えるが、鳴り続けの弦に「ニセの弾き直し」が出やすい。既定は DEFAULT_NOTE_SETTINGS を参照
   */
  inferOnsets?: boolean;
  /** 出だしが見つからなかった残りのエネルギーからも音を作る（Basic Pitch の melodiaTrick）。既定は DEFAULT_NOTE_SETTINGS */
  melodiaTrick?: boolean;
  /** 確率が下がっても何フレーム（1フレーム≒11.6ミリ秒）までは同じ音が続いているとみなすか。既定 11 */
  energyTolerance?: number;
  /** ゴースト（鳴り続け・倍音などのニセの音）を取り除く（removeGhostNotes）。既定は DEFAULT_NOTE_SETTINGS */
  removeGhosts?: boolean;
  /**
   * 音の出だしを波形から細かく合わせ直す（refine.ts の refineOnsets）。既定 true。
   * notesFromRaw では、4番目の引数に波形（samples22050）を渡したときだけ働く。
   */
  refineTiming?: boolean;
}

/**
 * 設定を省略したときの値（評価スクリプト scripts/eval-transcribe.ts の結果で決めた）。
 * ・inferOnsets / melodiaTrick は Basic Pitch の既定では true だが、ここでは false。
 *   ギターは「はじく」楽器なので本物の音にはほぼ必ず出だしがあり、AIの出だし確率で十分拾える。
 *   true にすると、鳴り続けの弦や残響から「出だしの無いニセの音」が増えた（同音連打・レガートの見逃しは増えなかった）。
 *   inferOnsets は、出だしの山が平らになって本物の音が消えることもあった。
 * ・removeGhosts は true（ゴーストを控えめに消す。同音連打は消さないことを確認済み）。
 */
export const DEFAULT_NOTE_SETTINGS = {
  onsetThreshold: 0.5,
  frameThreshold: 0.3,
  minNoteMs: 60,
  guitarRangeOnly: true,
  inferOnsets: false,
  melodiaTrick: false,
  energyTolerance: 11,
  removeGhosts: true,
  refineTiming: true,
};

function resolveNoteSettings(o: TranscribeRunOptions): typeof DEFAULT_NOTE_SETTINGS {
  const d = DEFAULT_NOTE_SETTINGS;
  return {
    onsetThreshold: o.onsetThreshold ?? d.onsetThreshold,
    frameThreshold: o.frameThreshold ?? d.frameThreshold,
    minNoteMs: o.minNoteMs ?? d.minNoteMs,
    guitarRangeOnly: o.guitarRangeOnly ?? d.guitarRangeOnly,
    inferOnsets: o.inferOnsets ?? d.inferOnsets,
    melodiaTrick: o.melodiaTrick ?? d.melodiaTrick,
    energyTolerance: o.energyTolerance ?? d.energyTolerance,
    removeGhosts: o.removeGhosts ?? d.removeGhosts,
    refineTiming: o.refineTiming ?? d.refineTiming,
  };
}

// ---------------------------------------------------------------------------
// Basic Pitch の定数（@spotify/basic-pitch の inference.ts と同じ値）
// ---------------------------------------------------------------------------
const AUDIO_SAMPLE_RATE = 22050;
const FFT_HOP = 256;
/** AIに1回で渡す音の長さ（約2秒ぶんのサンプル数） */
const AUDIO_N_SAMPLES = AUDIO_SAMPLE_RATE * 2 - FFT_HOP;
const N_OVERLAPPING_FRAMES = 30;
const N_OVERLAP_OVER_2 = Math.floor(N_OVERLAPPING_FRAMES / 2);
const OVERLAP_LENGTH_FRAMES = N_OVERLAPPING_FRAMES * FFT_HOP;
/** 区切りをずらす幅（重なりぶんを引いた長さ） */
const HOP_SIZE = AUDIO_N_SAMPLES - OVERLAP_LENGTH_FRAMES;
/** モデルの出力の名前（frames = 音が鳴っている確率、onsets = 出だしの確率、contours = 細かい音程） */
const OUTPUT_NAMES = ['Identity_1', 'Identity_2', 'Identity'];
/** 1つの区切りから使うフレーム数（172 − 前後15ずつ = 142） */
const FRAMES_PER_BATCH = ANNOTATIONS_FPS * 2 - 2 * N_OVERLAP_OVER_2;

/**
 * フレーム番号 → 秒（runModel の区切り方に合わせた正確な時刻）。
 * 区切り1つで 142 フレーム（= 142×256 サンプル）ぶんの結果が出るが、音は HOP_SIZE（36164 サンプル）しか進まない。
 * Basic Pitch 本来の modelFrameToTime（postprocess.ts の frameToTime）は 172 フレームごとに補正するので、
 * 区切りの位置によって最大 ±8ミリ秒くらい時刻がずれる（90秒だとずれ方がのこぎり状に繰り返す）。
 */
export function modelFrameToTime(frame: number): number {
  const batch = Math.floor(frame / FRAMES_PER_BATCH);
  return (frame * FFT_HOP - batch * (FRAMES_PER_BATCH * FFT_HOP - HOP_SIZE)) / AUDIO_SAMPLE_RATE;
}

// ---------------------------------------------------------------------------
// モデルの読み込みとキャッシュ
// ---------------------------------------------------------------------------

type TfModule = typeof import('@tensorflow/tfjs');
type BasicPitchModule = typeof import('@spotify/basic-pitch');

interface Loaded {
  tf: TfModule;
  bp: BasicPitchModule;
  model: GraphModel;
  backend: string;
}

let cache: { key: TfBackend; promise: Promise<Loaded> } | null = null;

/** Base64の文字列（モデルの重みを文字で埋め込んだもの）をバイト列に戻す */
function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** 計算の仕組み（バックエンド）を選ぶ。WebGL（GPU）が速いが、使えない端末では CPU にする */
async function chooseBackend(tf: TfModule, want: TfBackend): Promise<string> {
  if (want === 'cpu') {
    await tf.setBackend('cpu');
  } else {
    let ok = false;
    try {
      ok = await tf.setBackend('webgl');
    } catch {
      ok = false;
    }
    if (ok && want === 'auto') {
      // 32bit小数で計算できない GPU（古い端末）だと結果がおかしくなりやすいので CPU に切り替える
      try {
        if (!tf.env().getBool('WEBGL_RENDER_FLOAT32_ENABLED')) ok = false;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      if (want === 'webgl') throw new Error('WebGL が使えません');
      await tf.setBackend('cpu');
    }
  }
  await tf.ready();
  return tf.getBackend();
}

async function loadAll(want: TfBackend, onProgress?: Progress): Promise<Loaded> {
  onProgress?.(0, 'AIモデルを準備中');
  // tfjs・Basic Pitch・モデル本体（約1.1MB）は大きいので、必要になったときだけ読み込む（動的 import）
  const [tf, bp, m] = await Promise.all([
    import('@tensorflow/tfjs'),
    import('@spotify/basic-pitch'),
    import('./modelEmbedded'),
  ]);
  const backend = await chooseBackend(tf, want);
  onProgress?.(0.4, 'AIモデルを読み込み中');

  const handler = tf.io.fromMemory({
    modelTopology: m.MODEL_TOPOLOGY,
    weightSpecs: m.MODEL_WEIGHT_SPECS,
    weightData: base64ToArrayBuffer(m.MODEL_WEIGHTS_B64),
    format: m.MODEL_FORMAT,
    generatedBy: m.MODEL_GENERATED_BY,
    convertedBy: m.MODEL_CONVERTED_BY,
    signature: m.MODEL_SIGNATURE,
  } as any);
  // BasicPitch クラスにも同じモデルを渡しておく（ライブラリ本来の使い方）。
  // ただし実際の推論ループはメモリ解放と中止に対応させるため、下の runModel で自前で回す。
  const basicPitch = new bp.BasicPitch(tf.loadGraphModel(handler));
  const model = await basicPitch.model;

  if (backend === 'webgl') {
    // WebGL は初回の計算でGPU用プログラムを作るので遅い。ここで空の音を1回通して準備しておく
    onProgress?.(0.7, 'AIモデルを準備中（初回のみ）');
    const outs = tf.tidy(() => {
      const r = model.execute(tf.zeros([1, AUDIO_N_SAMPLES, 1]), OUTPUT_NAMES);
      return Array.isArray(r) ? r : [r];
    });
    await Promise.all(outs.map((t) => t.data()));
    tf.dispose(outs);
  }
  onProgress?.(1, 'AIモデルの準備完了');
  return { tf, bp, model, backend };
}

function getLoaded(want: TfBackend, onProgress?: Progress): Promise<Loaded> {
  if (cache && cache.key === want) return cache.promise;
  // 別のバックエンドを頼まれた → 古いモデルを捨てて読み直す
  if (cache) {
    const old = cache.promise;
    old.then((l) => l.model.dispose()).catch(() => {});
  }
  const promise = loadAll(want, onProgress);
  cache = { key: want, promise };
  // 失敗したらキャッシュを消して、次回やり直せるようにする
  promise.catch(() => {
    if (cache && cache.promise === promise) cache = null;
  });
  return promise;
}

/**
 * AIモデルを先に読み込んでおく（任意）。
 * 画面を開いたときなどに呼んでおくと、「解析」ボタンを押してからの待ち時間が減る。
 * @returns 実際に使われるバックエンド名（'webgl' または 'cpu'）
 */
export async function preloadModel(onProgress?: Progress, backend: TfBackend = 'auto'): Promise<string> {
  const l = await getLoaded(backend, onProgress);
  return l.backend;
}

/** 読み込んだモデルをメモリから消す（解析画面を閉じたときなどに。次回はまた読み込み直し） */
export async function disposeModel(): Promise<void> {
  const c = cache;
  cache = null;
  if (!c) return;
  try {
    const l = await c.promise;
    l.model.dispose();
  } catch {
    /* 読み込み失敗していたなら何もしない */
  }
}

// ---------------------------------------------------------------------------
// 推論（AI に音を通す）
// ---------------------------------------------------------------------------

function abortError(): Error {
  const e = new Error('解析を中止しました');
  e.name = 'AbortError';
  return e;
}

/** UI が固まらないように、ブラウザに一瞬処理を返す */
const yieldToBrowser = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * BasicPitch.evaluateModel と同じ計算を、メモリをこまめに解放しながら行う。
 * （ライブラリ版は区切りごとに作ったテンソルを解放しないので、iPhone ではメモリが膨らむ）
 */
async function runModel(
  l: Loaded,
  audio: Float32Array,
  onRatio: (r: number) => void,
  signal?: AbortSignal,
): Promise<RawOutput> {
  const { tf, model } = l;
  // 先頭に「重なり半分」の無音を足し、約2秒ずつ（重ねながら）区切る → [区切りの数, 43844, 1]
  const framed = tf.tidy(() => {
    const wav = tf.concat1d([
      tf.zeros([Math.floor(OVERLAP_LENGTH_FRAMES / 2)], 'float32'),
      tf.tensor1d(audio, 'float32'),
    ]);
    return tf.expandDims(tf.signal.frame(wav, AUDIO_N_SAMPLES, HOP_SIZE, true, 0), -1) as Tensor3D;
  });

  const frames: number[][] = [];
  const onsets: number[][] = [];
  const contours: number[][] = [];
  try {
    const nBatches = framed.shape[0];
    // 最終的に欲しいフレーム数（元の音の長さぶん）
    // 1フレーム = 256サンプル（22050/256 ≈ 86.13 フレーム/秒）。
    // もとのライブラリは 86 で割っていたため、曲の最後の約0.7%が切り捨てられていた
    const nOutputFramesOriginal = Math.floor(audio.length / 256);
    let calculated = 0;

    for (let i = 0; i < nBatches; i++) {
      if (signal?.aborted) throw abortError();
      onRatio(i / nBatches);
      if (calculated >= nOutputFramesOriginal) break;

      // tf.tidy の中で作ったテンソルは、返したもの以外すべて自動で解放される
      let untrimmed = 0;
      const outs = tf.tidy(() => {
        const single = tf.slice(framed, i, 1);
        const res = model.execute(single, OUTPUT_NAMES) as Tensor3D[];
        // 区切りの前後の重なり部分（15フレームずつ）を捨てて [フレーム数, 音程数] の表にする
        let unwrapped = res.map((r) => {
          const s = r.slice([0, N_OVERLAP_OVER_2, 0], [-1, r.shape[1] - 2 * N_OVERLAP_OVER_2, -1]);
          return s.reshape([s.shape[0] * s.shape[1], s.shape[2]]) as Tensor2D;
        });
        const n = unwrapped[0].shape[0];
        untrimmed = n;
        if (calculated + n >= nOutputFramesOriginal) {
          // 最後の区切り：元の音の長さを超えたぶんを切り落とす
          const keep = nOutputFramesOriginal - calculated;
          unwrapped = unwrapped.map((u) => u.slice([0, 0], [keep, -1]));
        }
        return unwrapped;
      });
      // 中身を普通の配列として取り出したら、テンソルはすぐ解放する
      const [f, o, c] = await Promise.all(outs.map((t) => t.array() as Promise<number[][]>));
      tf.dispose(outs as Tensor[]);
      for (const row of f) frames.push(row);
      for (const row of o) onsets.push(row);
      for (const row of c) contours.push(row);
      // ライブラリと同じく「切り落とす前」の数を足す（足りたら次の区切りで止める）
      calculated += untrimmed;
      await yieldToBrowser();
    }
  } finally {
    framed.dispose();
  }
  onRatio(1);
  return { frames, onsets, contours };
}

// ---------------------------------------------------------------------------
// 公開関数
// ---------------------------------------------------------------------------

/**
 * ① AI に音を通して「確率の表」（RawOutput）だけを作る（重い。約1〜2秒/音1秒）。
 * 結果をとっておけば、しきい値やゴースト除去を変えて notesFromRaw で何度でも作り直せる（一瞬）。
 *
 * @param samples22050 toMono22050() で作った音
 * @param opts 使うのは opts.backend だけ
 * @param onProgress 進み具合（0〜1）と説明文
 * @param signal 中止用。中止すると name = 'AbortError' のエラー
 */
export async function analyzeRaw(
  samples22050: Float32Array,
  opts: Pick<TranscribeRunOptions, 'backend'> = {},
  onProgress?: Progress,
  signal?: AbortSignal,
): Promise<RawOutput> {
  const backend = opts.backend ?? 'auto';
  if (signal?.aborted) throw abortError();
  if (samples22050.length === 0) {
    onProgress?.(1, '完了');
    return { frames: [], onsets: [], contours: [] };
  }
  // 進み具合の配分: モデル準備 0〜11%、AI解析 11〜100%
  const l = await getLoaded(backend, (r, label) => onProgress?.(r * 0.11, label));
  if (signal?.aborted) throw abortError();
  const raw = await runModel(l, samples22050, (r) => onProgress?.(0.11 + r * 0.89, '音を解析中'), signal);
  if (signal?.aborted) throw abortError();
  return raw;
}

/**
 * ② 確率の表 → 音符（NoteEvent）。軽い計算だけ（AIは使わない）なので、設定を変えて何度呼んでもよい。
 *
 * @param raw analyzeRaw の結果
 * @param opts しきい値・ゴースト除去など（backend は使わない）
 * @param timeOffset 結果の時刻に足す秒（切り出した範囲の開始秒）。省略時は opts.timeOffset、それも無ければ 0
 * @param samples22050 analyzeRaw に渡したのと同じ音（任意）。渡すと出だしを波形から細かく合わせ直す
 *   （opts.refineTiming === false なら合わせない）。渡さなければ AI のフレーム刻み（約11.6ミリ秒）の時刻のまま
 * @returns 発音時刻の早い順に並んだ NoteEvent の配列（呼ぶたびに新しい ID）
 */
export function notesFromRaw(
  raw: RawOutput,
  opts: TranscribeRunOptions = {},
  timeOffset?: number,
  samples22050?: Float32Array,
): NoteEvent[] {
  const s = resolveNoteSettings(opts);
  const offset = timeOffset ?? opts.timeOffset ?? 0;
  if (raw.frames.length === 0) return [];

  // 最短の長さ（ミリ秒）をフレーム数に直す（1フレーム ≒ 11.6ミリ秒）
  const minNoteFrames = Math.max(1, Math.floor((s.minNoteMs / 1000) * ANNOTATIONS_FPS));
  // 確率の表 → 音符（フレーム単位）。Basic Pitch の outputToNotesPoly と同じ計算
  let fnotes = extractNoteFrames(raw.frames, raw.onsets, {
    onsetThresh: s.onsetThreshold,
    frameThresh: s.frameThreshold,
    minNoteLen: minNoteFrames,
    inferOnsets: s.inferOnsets,
    melodiaTrick: s.melodiaTrick,
    energyTolerance: s.energyTolerance,
  });
  if (s.guitarRangeOnly) {
    fnotes = fnotes.filter((n) => n.pitchMidi >= GUITAR_MIN_PITCH && n.pitchMidi <= GUITAR_MAX_PITCH);
  }
  if (s.removeGhosts) fnotes = removeGhostNotes(fnotes, raw, { frameThresh: s.frameThreshold });

  // フレーム単位の誤差（半フレーム）までは許して、最短の長さで絞る
  const minDur = s.minNoteMs / 1000 - 0.5 / ANNOTATIONS_FPS;
  const out: NoteEvent[] = [];
  const feats: NoteFeatures[] = [];
  for (const n of fnotes) {
    const start = modelFrameToTime(n.startFrame);
    const duration = modelFrameToTime(n.startFrame + n.durationFrames) - start;
    if (duration < minDur) continue;
    const ev: NoteEvent = {
      id: newNoteId('n'),
      pitch: n.pitchMidi,
      start: Math.max(0, start) + offset,
      duration,
      velocity: Math.max(0, Math.min(1, n.amplitude)),
    };
    out.push(ev);
    feats.push({ id: ev.id, onsetPeak: n.onsetPeak, source: n.source });
  }
  // 出だしの細かい合わせ直し（確からしさは時刻も見るので、覚える前にやる）
  const res = samples22050 && s.refineTiming ? refineOnsets(out, samples22050, offset) : out;
  res.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  rememberFeatures(feats, res);
  return res;
}

/**
 * モノラル 22050Hz の音から音符を検出する（= analyzeRaw → notesFromRaw）。
 *
 * @param samples22050 toMono22050() で作った音（最大 MAX_ANALYSIS_SECONDS 秒くらいまで推奨）
 * @param opts しきい値など。opts.timeOffset に切り出し開始秒を入れると、結果が「音源の先頭からの秒」になる
 * @param onProgress 進み具合（0〜1）と、画面に出す説明文
 * @param signal 中止ボタン用（AbortController.signal）。中止すると name = 'AbortError' のエラーになる
 * @param timeOffset 結果の時刻に足す秒（= 切り出した範囲の開始秒 range.start）。opts.timeOffset と同じ意味で、
 *   こちらを渡した場合はこちらが優先。どちらも無ければ 0。
 * @returns 発音時刻の早い順に並んだ NoteEvent の配列
 */
export async function transcribe(
  samples22050: Float32Array,
  opts: TranscribeRunOptions = {},
  onProgress?: Progress,
  signal?: AbortSignal,
  timeOffset?: number,
): Promise<NoteEvent[]> {
  if (signal?.aborted) throw abortError();
  if (samples22050.length === 0) {
    onProgress?.(1, '完了');
    return [];
  }
  // 進み具合の配分: モデル準備＋AI解析 0〜90%、音符にまとめる 90〜100%
  const raw = await analyzeRaw(samples22050, opts, (r, label) => onProgress?.(r * 0.9, label), signal);
  onProgress?.(0.9, '音符にまとめ中');
  await yieldToBrowser();
  if (signal?.aborted) throw abortError();
  const out = notesFromRaw(raw, opts, timeOffset, samples22050);
  onProgress?.(1, '完了');
  return out;
}

/** 今どのバックエンドで動いているか（読み込み前なら null）。画面の「GPU使用中」表示などに */
export async function currentBackend(): Promise<string | null> {
  if (!cache) return null;
  try {
    return (await cache.promise).backend;
  } catch {
    return null;
  }
}
