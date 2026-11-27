// MIDIファイル（.mid）を読み込んで、このアプリの NoteEvent の形に直すモジュール。
// Colab のノートブックで作った guitar.mid や、ネットで手に入れたMIDIを取り込むのに使う。
// MIDI は「何秒に・どの高さの音を・どれくらいの長さ・強さで」がそのまま書いてあるので、
// AI 解析なしで一瞬で取り込める。

import { Midi } from '@tonejs/midi';
import type { NoteEvent } from '../types';
import { newNoteId } from './ids';

export interface ImportedMidiTrack {
  /** トラック名（無ければ楽器名、それも無ければ「トラック1」など） */
  name: string;
  /** 発音時刻の早い順。start/duration は秒、velocity は 0〜1 */
  notes: NoteEvent[];
  /** ドラム（MIDIの10チャンネル）なら true。TAB にはふつう使わない */
  isDrum: boolean;
}

export interface ImportedMidi {
  /** 最初のテンポ（拍/分）。書かれていなければ 120 */
  bpm: number;
  /** 最初の拍子。書かれていなければ [4, 4] */
  timeSig: [number, number];
  /** 音が1つ以上入っているトラックだけ */
  tracks: ImportedMidiTrack[];
}

/**
 * MIDI ファイルの中身（ArrayBuffer）を読み込む。
 * 例: const data = await file.arrayBuffer(); const midi = importMidi(data);
 * 壊れたファイルだとエラーを投げる。
 */
export function importMidi(data: ArrayBuffer): ImportedMidi {
  let midi: Midi;
  try {
    midi = new Midi(data);
  } catch (e) {
    throw new Error('MIDIファイルを読み込めませんでした（壊れているか、MIDIではない可能性があります）');
  }

  // テンポ・拍子は「曲の最初のもの」を使う（途中で変わる曲は最初の値で代表させる）
  const tempo = midi.header.tempos[0]?.bpm;
  const bpm = tempo && isFinite(tempo) && tempo > 0 ? Math.round(tempo * 100) / 100 : 120;
  const ts = midi.header.timeSignatures[0]?.timeSignature;
  const timeSig: [number, number] =
    ts && ts.length >= 2 && ts[0] > 0 && ts[1] > 0 ? [ts[0], ts[1]] : [4, 4];

  const tracks: ImportedMidiTrack[] = [];
  midi.tracks.forEach((t, i) => {
    if (t.notes.length === 0) return;
    const notes: NoteEvent[] = t.notes.map((n) => ({
      id: newNoteId('m'),
      pitch: n.midi,
      start: n.time,
      duration: n.duration,
      velocity: Math.max(0, Math.min(1, n.velocity)),
    }));
    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    const instName = t.instrument?.name;
    tracks.push({
      name: t.name?.trim() || instName || `トラック${i + 1}`,
      notes,
      isDrum: !!t.instrument?.percussion || t.channel === 9,
    });
  });

  return { bpm, timeSig, tracks };
}
