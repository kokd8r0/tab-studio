// TAB Studio 共通の型。すべてのモジュールはこのファイルの型でデータをやりとりする。
// （企画書＝仕様書。ここを勝手に変えない。変える必要があればまとめ役に相談する）

/** 検出された1つの音（時間は秒） */
export interface NoteEvent {
  id: string;
  /** MIDIノート番号（E4 = 64） */
  pitch: number;
  /** 発音時刻（秒、音源の先頭から） */
  start: number;
  /** 長さ（秒） */
  duration: number;
  /** 強さ 0〜1 */
  velocity: number;
  /** AIがどのくらい自信を持っているか 0〜1（解析した音だけ。0.5未満は「要確認」） */
  confidence?: number;
}

/** 弦・フレットが割り当てられた音 */
export interface TabNote extends NoteEvent {
  /** 弦番号 1〜6（1 = いちばん細い1弦 = 高いE、6 = 6弦 = 低いE） */
  string: number;
  /** フレット番号（0 = 開放、カポ位置からの相対） */
  fret: number;
  /** ユーザーが手で直した音は true（自動割り当てのやり直しで上書きしない） */
  locked?: boolean;
}

/** 弦1〜6の開放弦の音（MIDI）。index 0 = 1弦 */
export type Tuning = number[];
export const STANDARD_TUNING: Tuning = [64, 59, 55, 50, 45, 40];
export const MAX_FRET = 22;

export interface Project {
  id: string;
  title: string;
  artist?: string;
  createdAt: number;
  updatedAt: number;
  /** テンポ（拍/分）。リズムを小節に並べるときに使う */
  bpm: number;
  /** 拍子（分子, 分母） */
  timeSig: [number, number];
  tuning: Tuning;
  capo: number;
  /** 1拍目（小節線の基準）が音源の何秒目か */
  offset: number;
  notes: TabNote[];
  audioName?: string;
  /** 解析した範囲（秒） */
  range?: { start: number; end: number };
}

/** 音符検出のパラメータ */
export interface TranscribeOptions {
  /** 発音の検出しきい値 0〜1（大きいほど音が減る）既定 0.5 */
  onsetThreshold?: number;
  /** 音が続いている判定のしきい値 0〜1 既定 0.3 */
  frameThreshold?: number;
  /** 最短の音の長さ（ミリ秒）既定 60 */
  minNoteMs?: number;
  /** ギターの音域（E2〜おおよそ22フレット）以外の音を捨てる 既定 true */
  guitarRangeOnly?: boolean;
}

export type Progress = (ratio: number, label: string) => void;
