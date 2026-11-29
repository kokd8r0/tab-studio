// 音声まわり（読み込み・解析・MIDI取り込み）の入口。UI からはここだけ import すればよい。
// transcribe.ts は tfjs（大きい）を「使うときだけ」読み込むので、ここから import しても
// 最初の画面表示は重くならない。

export {
  decodeFile,
  toMono22050,
  getSharedAudioContext,
  sliceToMono,
  resampleLinear,
  TARGET_SAMPLE_RATE,
} from './decode';
export type { AudioBufferLike } from './decode';

export {
  transcribe,
  analyzeRaw,
  notesFromRaw,
  DEFAULT_NOTE_SETTINGS,
  preloadModel,
  disposeModel,
  currentBackend,
  MAX_ANALYSIS_SECONDS,
  GUITAR_MIN_PITCH,
  GUITAR_MAX_PITCH,
} from './transcribe';
export type { TranscribeRunOptions, TfBackend, RawOutput } from './transcribe';

// 音の出だしを波形から細かく合わせ直す（notesFromRaw に波形を渡せば自動で使われる。単独でも呼べる）
export { refineOnsets, REFINE_DEFAULTS } from './refine';
export type { RefineOptions } from './refine';

// 音の「確からしさ」（0〜1）。CONFIDENCE_REVIEW_THRESHOLD（0.5）未満を「要確認」にする
export {
  noteConfidence,
  scoreConfidence,
  CONFIDENCE_REVIEW_THRESHOLD,
  CONFIDENCE_DOUBTFUL_THRESHOLD,
} from './confidence';

// 曲全体を自動で区切って解析する（約60秒ずつ・3秒重ね）。スライダー変更時は notesFromChunks で作り直す
export {
  planChunks,
  analyzeWhole,
  notesFromChunks,
  stitchChunkNotes,
  estimateWholeMemoryMB,
  WHOLE_DEFAULTS,
  MODEL_WINDOW_HOP_SEC,
} from './whole';
export type {
  ChunkPlan,
  PlanOptions,
  WholeChunk,
  WholeResult,
  WholeRunOptions,
  ChunkNotes,
  StitchOptions,
} from './whole';

export { importMidi } from './midi';
export type { ImportedMidi, ImportedMidiTrack } from './midi';

export { isVideoFile, encodeWav, extractAudioFromVideo, VIDEO_WARN_MB } from './video';
export type { ExtractedAudio } from './video';

// 単音モード（同時に鳴る音を1つだけにする。ベースやメロディ向け）
export { enforceMonophonic } from './mono';
export type { MonoOptions } from './mono';
