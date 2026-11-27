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
  preloadModel,
  disposeModel,
  currentBackend,
  MAX_ANALYSIS_SECONDS,
  GUITAR_MIN_PITCH,
  GUITAR_MAX_PITCH,
} from './transcribe';
export type { TranscribeRunOptions, TfBackend } from './transcribe';

export { importMidi } from './midi';
export type { ImportedMidi, ImportedMidiTrack } from './midi';
