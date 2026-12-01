import type { ChordChartSpan } from './music/chordRec';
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
  /** 弦番号 1〜弦の数（1 = いちばん細い1弦。ギターは 6 = 低いE、4弦ベースは 4 = 低いE） */
  string: number;
  /** フレット番号（0 = 開放、カポ位置からの相対） */
  fret: number;
  /** ユーザーが手で直した音は true（自動割り当てのやり直しで上書きしない） */
  locked?: boolean;
}

/** 各弦の開放弦の音（MIDI）。index 0 = 1弦（いちばん細い弦）。配列の長さ = 弦の数 */
export type Tuning = number[];
/** ギターのレギュラーチューニング（E4 B3 G3 D3 A2 E2） */
export const STANDARD_TUNING: Tuning = [64, 59, 55, 50, 45, 40];
/** ギターのフレット数 */
export const MAX_FRET = 22;

// ── 楽器（ギター / ベース）
/** 楽器の種類。弦の数はチューニング配列の長さで決まる（ギター 6、ベース 4 か 5） */
export type Instrument = 'guitar' | 'bass';

/** 4弦ベースのレギュラー（G2 D2 A1 E1）。ギターより1オクターブ低い */
export const BASS_STANDARD_TUNING: Tuning = [43, 38, 33, 28];
/** 5弦ベースのレギュラー（G2 D2 A1 E1 B0） */
export const BASS5_STANDARD_TUNING: Tuning = [43, 38, 33, 28, 23];
/** ベースのフレット数（ふつうは 20） */
export const BASS_MAX_FRET = 20;

/** チューニングの選択肢（画面のプルダウン用） */
export interface TuningPreset {
  id: string;
  /** 画面に出す名前 */
  name: string;
  tuning: Tuning;
}

export const GUITAR_TUNINGS: TuningPreset[] = [
  { id: 'standard', name: 'レギュラー（E-A-D-G-B-E）', tuning: STANDARD_TUNING },
  { id: 'dropD', name: 'ドロップD（D-A-D-G-B-E）', tuning: [64, 59, 55, 50, 45, 38] },
  { id: 'halfDown', name: '半音下げ（E♭）', tuning: STANDARD_TUNING.map((n) => n - 1) },
  { id: 'wholeDown', name: '全音下げ（D）', tuning: STANDARD_TUNING.map((n) => n - 2) },
];

export const BASS_TUNINGS: TuningPreset[] = [
  { id: 'bass4', name: '4弦レギュラー（E-A-D-G）', tuning: BASS_STANDARD_TUNING },
  { id: 'bass4HalfDown', name: '4弦半音下げ（E♭）', tuning: BASS_STANDARD_TUNING.map((n) => n - 1) },
  { id: 'bass4DropD', name: '4弦ドロップD（D-A-D-G）', tuning: [43, 38, 33, 26] },
  { id: 'bass5', name: '5弦レギュラー（B-E-A-D-G）', tuning: BASS5_STANDARD_TUNING },
];

/** 楽器ごとのフレット数（ギター 22、ベース 20）。省略時はギター */
export function maxFretFor(instrument: Instrument = 'guitar'): number {
  return instrument === 'bass' ? BASS_MAX_FRET : MAX_FRET;
}

/** 楽器を省略したときのチューニング（ギター → 6弦レギュラー、ベース → 4弦レギュラー） */
export function defaultTuningFor(instrument: Instrument = 'guitar'): Tuning {
  return (instrument === 'bass' ? BASS_STANDARD_TUNING : STANDARD_TUNING).slice();
}

/** 楽器が書かれていないときの推測：弦が5本以下ならベース、6本以上ならギター */
export function instrumentForTuning(tuning: Tuning): Instrument {
  return tuning.length <= 5 ? 'bass' : 'guitar';
}

/** プロジェクトの楽器（書かれていなければギター） */
export function instrumentOf(p: Pick<Project, 'instrument'>): Instrument {
  return p.instrument ?? 'guitar';
}

/** 弦の数（= チューニング配列の長さ） */
export function stringCount(p: Pick<Project, 'tuning'>): number {
  return p.tuning.length;
}

/**
 * その楽器で出せる音の範囲（MIDI）。
 * min = いちばん低い開放弦 + カポ、max = いちばん高い開放弦 + maxFret（カポがあっても本体の最終フレットは同じ）
 */
export function instrumentRange(
  tuning: Tuning,
  capo = 0,
  maxFret: number = maxFretFor(instrumentForTuning(tuning)),
): { min: number; max: number } {
  if (tuning.length === 0) return { min: 0, max: -1 };
  return { min: Math.min(...tuning) + capo, max: Math.max(...tuning) + maxFret };
}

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
  /** 楽器（書かれていなければ 'guitar'）。弦の数は tuning.length */
  instrument?: Instrument;
  tuning: Tuning;
  capo: number;
  /** 1拍目（小節線の基準）が音源の何秒目か */
  offset: number;
  notes: TabNote[];
  audioName?: string;
  /** 解析した範囲（秒） */
  range?: { start: number; end: number };
  /** 音源から作ったコード譜（コード進行） */
  chords?: ChordChartSpan[];
  /** コード譜を作ったときの曲の調（表示用。"Bbm" など） */
  chordKey?: string;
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
