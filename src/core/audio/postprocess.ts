// AI（Basic Pitch）が出した「確率の表」を「音符のリスト」にまとめる処理。
// tfjs を使わない普通の計算だけなので、テストや画面のスライダー調整でも気軽に何度でも呼べる。
//
// ・extractNoteFrames … Basic Pitch の outputToNotesPoly（@spotify/basic-pitch, Apache-2.0）を
//   同じ結果になるように書き写したもの。ゴースト判定に使う「出だしの強さ（onsetPeak）」も一緒に記録する。
//   （ライブラリ版と結果が一致することは postprocess.test.ts で確かめている）
// ・removeGhostNotes … 弦の鳴り続け・倍音などで出る「ニセの音（ゴースト）」を控えめに消すフィルタ。

/** モデルの生の出力（1行 = 1フレーム ≒ 11.6ミリ秒、1列 = 1半音。列0 = MIDI 21 = A0） */
export interface RawOutput {
  /** 音が鳴っている確率 [フレーム][88] */
  frames: number[][];
  /** 音の出だしの確率 [フレーム][88] */
  onsets: number[][];
  /** 細かい音程（1半音を3分割）[フレーム][264]。今は使っていない（チョーキング検出用に残す） */
  contours: number[][];
}

export const MIDI_OFFSET = 21;
const AUDIO_SAMPLE_RATE = 22050;
const FFT_HOP = 256;
/** 1秒あたりのフレーム数（= 86） */
export const ANNOTATIONS_FPS = Math.floor(AUDIO_SAMPLE_RATE / FFT_HOP);
const ANNOT_N_FRAMES = ANNOTATIONS_FPS * 2;
const AUDIO_N_SAMPLES = AUDIO_SAMPLE_RATE * 2 - FFT_HOP;
const WINDOW_OFFSET = (FFT_HOP / AUDIO_SAMPLE_RATE) * (ANNOT_N_FRAMES - AUDIO_N_SAMPLES / FFT_HOP) + 0.0018;
const MAX_FREQ_IDX = 87;

/** フレーム番号 → 秒（Basic Pitch の modelFrameToTime と同じ。2秒ごとの区切りのずれを補正） */
export function frameToTime(frame: number): number {
  return (frame * FFT_HOP) / AUDIO_SAMPLE_RATE - WINDOW_OFFSET * Math.floor(frame / ANNOT_N_FRAMES);
}

export interface NoteExtractOptions {
  onsetThresh: number;
  frameThresh: number;
  /** 最短の長さ（フレーム数）。これ「以下」の音は捨てる（ライブラリと同じ） */
  minNoteLen: number;
  /** 「確率が急に上がった所」も出だし扱いにする（ライブラリ既定 true） */
  inferOnsets: boolean;
  /** 出だしが見つからなかった残りのエネルギーからも音を作る（ライブラリ既定 true） */
  melodiaTrick: boolean;
  /** 音が途切れても何フレームまでは続いているとみなすか（ライブラリ既定 11） */
  energyTolerance: number;
}

/** フレーム単位の音符（＋ゴースト判定用の情報） */
export interface FrameNote {
  startFrame: number;
  durationFrames: number;
  pitchMidi: number;
  /** 音が鳴っている間の確率の平均（= NoteEvent.velocity になる） */
  amplitude: number;
  /** 出だし付近（±1フレーム）の「AIが出した」出だし確率の最大値。0〜1。melodia で作った音は低いことが多い */
  onsetPeak: number;
  /** どの方法で見つけた音か: 'onset' = 出だし確率、'inferred' = 確率の急上昇、'melodia' = 残りのエネルギー */
  source: 'onset' | 'inferred' | 'melodia';
}

/** 「確率が急に上がった所」を出だしの候補に足す（ライブラリの getInferredOnsets と同じ） */
function inferredOnsets(onsets: number[][], frames: number[][], nDiff = 2): number[][] {
  const T = frames.length;
  const P = frames[0].length;
  const diff: number[][] = [];
  let onsetMax = 0;
  let diffMax = 0;
  for (let r = 0; r < T; r++) {
    const row = new Array<number>(P).fill(0);
    for (let c = 0; c < P; c++) {
      if (onsets[r][c] > onsetMax) onsetMax = onsets[r][c];
      if (r < nDiff) continue;
      let m = Infinity;
      for (let n = 1; n <= nDiff; n++) {
        const prev = r - n >= 0 ? frames[r - n][c] : 0;
        m = Math.min(m, frames[r][c] - prev);
      }
      row[c] = Math.max(m, 0);
      if (row[c] > diffMax) diffMax = row[c];
    }
    diff.push(row);
  }
  // ライブラリは diffMax = 0（無音）のとき 0 で割って全部 NaN になる。ここでは割らずに 0 のままにする
  const scale = diffMax > 0 ? onsetMax / diffMax : 0;
  for (let r = 0; r < T; r++) {
    const row = diff[r];
    for (let c = 0; c < P; c++) row[c] = Math.max(onsets[r][c], row[c] * scale);
  }
  return diff;
}

/**
 * 確率の表 → フレーム単位の音符。Basic Pitch の outputToNotesPoly と同じ手順・同じ結果
 * （maxFreq/minFreq は使わない）。違いは onsetPeak と source を記録することと、
 * melodia の「いちばん大きい所を探す」を毎回表全体から探さず、最初に並べ替えておくことで速くしたこと。
 */
export function extractNoteFrames(frames: number[][], onsets: number[][], o: NoteExtractOptions): FrameNote[] {
  const nFrames = frames.length;
  if (nFrames === 0) return [];
  const P = frames[0].length;
  const thr = o.frameThresh;
  const tol = o.energyTolerance;
  const peakSrc = o.inferOnsets ? inferredOnsets(onsets, frames) : onsets;

  // 出だしの候補 = 時間方向で前後より大きい点（argRelMax）で、しきい値を超えるもの
  const starts: [number, number][] = [];
  for (let r = 0; r < nFrames; r++) {
    for (let c = 0; c < P; c++) {
      const v = peakSrc[r][c];
      const isMax = (r === 0 || v > peakSrc[r - 1][c]) && (r === nFrames - 1 || v > peakSrc[r + 1][c]);
      if (isMax && v > o.onsetThresh) starts.push([r, c]);
    }
  }
  starts.reverse(); // 後ろの音から順に（ライブラリと同じ順番）

  const remaining = frames.map((f) => f.slice());
  const zero3 = (j: number, c: number) => {
    remaining[j][c] = 0;
    if (c < MAX_FREQ_IDX) remaining[j][c + 1] = 0;
    if (c > 0) remaining[j][c - 1] = 0;
  };
  const meanAmp = (a: number, b: number, c: number) => {
    let s = 0;
    for (let j = a; j < b; j++) s += frames[j][c];
    return s / (b - a);
  };
  const peakAround = (r: number, c: number) => {
    let m = 0;
    for (let j = Math.max(0, r - 1); j <= Math.min(nFrames - 1, r + 1); j++) m = Math.max(m, onsets[j][c]);
    return m;
  };

  const notes: FrameNote[] = [];
  for (const [start, c] of starts) {
    if (start >= nFrames - 1) continue;
    let i = start + 1;
    let k = 0;
    while (i < nFrames - 1 && k < tol) {
      if (remaining[i][c] < thr) k += 1;
      else k = 0;
      i += 1;
    }
    i -= k;
    if (i - start <= o.minNoteLen) continue;
    for (let j = start; j < i; j++) zero3(j, c);
    notes.push({
      startFrame: start,
      durationFrames: i - start,
      pitchMidi: c + MIDI_OFFSET,
      amplitude: meanAmp(start, i, c),
      onsetPeak: peakAround(start, c),
      source: o.inferOnsets && peakSrc[start][c] > onsets[start][c] ? 'inferred' : 'onset',
    });
  }

  if (o.melodiaTrick) {
    // 残ったエネルギーの大きい順に見ていく。値は「0にされる」以外に変わらないので、
    // 最初に並べた順で、まだ0にされていない最初のセルが「その時点の最大」になる（ライブラリと同じ結果）
    const cells: [number, number, number][] = [];
    for (let r = 0; r < nFrames; r++) {
      for (let c = 0; c < P; c++) if (remaining[r][c] > thr) cells.push([remaining[r][c], r, c]);
    }
    // 同じ値なら「早い行」「同じ行なら後ろの列」を優先（ライブラリの探し方と同じ）
    cells.sort((a, b) => b[0] - a[0] || a[1] - b[1] || b[2] - a[2]);
    for (const [v, iMid, c] of cells) {
      if (remaining[iMid][c] !== v) continue; // もう使われた
      remaining[iMid][c] = 0;
      let i = iMid + 1;
      let k = 0;
      while (i < nFrames - 1 && k < tol) {
        if (remaining[i][c] < thr) k += 1;
        else k = 0;
        zero3(i, c);
        i += 1;
      }
      const iEnd = i - 1 - k;
      i = iMid - 1;
      k = 0;
      while (i > 0 && k < tol) {
        if (remaining[i][c] < thr) k += 1;
        else k = 0;
        zero3(i, c);
        i -= 1;
      }
      const iStart = i + 1 + k;
      if (iEnd - iStart <= o.minNoteLen) continue;
      notes.push({
        startFrame: iStart,
        durationFrames: iEnd - iStart,
        pitchMidi: c + MIDI_OFFSET,
        amplitude: meanAmp(iStart, iEnd, c),
        onsetPeak: peakAround(iStart, c),
        source: 'melodia',
      });
    }
  }
  return notes;
}
