// 音名の書き方（このフォルダ共通のルール）
//
// ギターの楽譜・コード譜でよく見る書き方にそろえる：
//   C  C#  D  Eb  E  F  F#  G  Ab  A  Bb  B
// - シャープ（#）にするのは C# と F# だけ（C#m, F#m がよく出てくるため）
// - フラット（b）にするのは Eb, Ab, Bb（Bb, Eb のコードがよく出てくるため）
// - 記号はキーボードで打てる半角の「#」「b」を使う（♭♯ はPDFのフォントで表示できないことがある）
// ※ src/core/tab の pitchName() はシャープだけ（D#, G#, A#）なので、表示が混ざらないよう注意。

export const PC_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

/** 0〜11 の「ピッチクラス」（オクターブを無視した音の種類。C=0, C#=1, …, B=11） */
export function pitchClass(midi: number): number {
  return ((Math.round(midi) % 12) + 12) % 12;
}

/** ピッチクラス → 音名（0 → "C", 10 → "Bb"） */
export function pcName(pc: number): string {
  return PC_NAMES[((pc % 12) + 12) % 12];
}

/** 周波数(Hz) → MIDI番号（小数つき。A4 = 440Hz = 69） */
export function freqToMidi(freq: number): number {
  return 69 + 12 * Math.log2(freq / 440);
}

/** MIDI番号 → 周波数(Hz) */
export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}
