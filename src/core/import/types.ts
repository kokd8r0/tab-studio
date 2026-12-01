// 外から読み込んだTAB譜（テキストTAB・Guitar Pro・MusicXML・写真/PDF）の共通の形
import type { Instrument, TabNote, Tuning } from '../types';

export interface ImportedTrack {
  /** パートの名前（Guitar Pro のトラック名など） */
  name: string;
  instrument: Instrument;
  tuning: Tuning;
  capo: number;
  /** TABの弦・フレットそのまま。start/duration は秒 */
  notes: TabNote[];
  /** ドラムなど、TABにできないパート */
  isDrum?: boolean;
}

export interface ImportedScore {
  title?: string;
  artist?: string;
  bpm: number;
  timeSig: [number, number];
  tracks: ImportedTrack[];
  /** 小節の数（わかるとき） */
  bars?: number;
  /** 読めなかった所などの注意（画面に出す） */
  warnings: string[];
}
