// パート（ボーカル・ドラム・ベース・ギター・ピアノ・その他）ごとの音量をまとめて、1本の音にする。
// 各パートは「モノラル・32000Hz」の数の並びにして持っておき、
// 音量を変えたら足し算し直して WAV にし、いつもの再生のしくみ（速さ変更・くり返し・同期）でそのまま流す。
import { encodeWav } from '../core/audio/video';

export const MIX_RATE = 32000;

export interface StemTrack {
  name: string; // 'guitar' など
  label: string; // 'ギター' など
  data: Float32Array; // モノラル・MIX_RATE
  original: Blob | null; // ZIPに入っていた元のファイル（そのまま保存できるように）
  gain: number; // 0〜1.5
  mute: boolean;
  solo: boolean;
}

/** 音声ファイルを、モノラル・指定のサンプリング周波数の数の並びにする */
export async function decodeMono(blob: Blob, rate = MIX_RATE): Promise<Float32Array> {
  const data = await blob.arrayBuffer();
  const OAC = window.OfflineAudioContext || (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  // 長さ1の OfflineAudioContext でも decodeAudioData はできる。そのとき rate に合わせて読み直してくれる
  const ctx = new OAC(1, 1, rate);
  const buf: AudioBuffer = await new Promise((res, rej) => {
    const p = ctx.decodeAudioData(data, res, rej);
    if (p && typeof (p as Promise<AudioBuffer>).then === 'function') (p as Promise<AudioBuffer>).then(res, rej);
  });
  if (buf.numberOfChannels === 1) return buf.getChannelData(0).slice();
  const out = new Float32Array(buf.length);
  const n = buf.numberOfChannels;
  for (let c = 0; c < n; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / n;
  }
  return out;
}

/** ソロ・消音を考えた、実際の音量 */
export function effectiveGain(t: StemTrack, all: StemTrack[]): number {
  const anySolo = all.some((s) => s.solo);
  if (anySolo) return t.solo ? t.gain : 0;
  return t.mute ? 0 : t.gain;
}

/** 全パートを音量どおりに足し算する。大きすぎて割れるときは全体を少し下げる */
export function mixTracks(tracks: StemTrack[]): Float32Array {
  const len = Math.max(0, ...tracks.map((t) => t.data.length));
  const out = new Float32Array(len);
  for (const t of tracks) {
    const g = effectiveGain(t, tracks);
    if (g <= 0) continue;
    const d = t.data;
    for (let i = 0; i < d.length; i++) out[i] += d[i] * g;
  }
  let peak = 0;
  for (let i = 0; i < len; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.98) {
    const k = 0.98 / peak;
    for (let i = 0; i < len; i++) out[i] *= k;
  }
  return out;
}

export function mixToWav(tracks: StemTrack[]): Blob {
  return encodeWav([mixTracks(tracks)], MIX_RATE);
}

/** 解析用：1パートぶんを「読み込み済みの音」と同じ形にする（toMono22050 にそのまま渡せる） */
export function asAudioBufferLike(data: Float32Array, rate = MIX_RATE) {
  return { numberOfChannels: 1, sampleRate: rate, length: data.length, duration: data.length / rate, getChannelData: () => data };
}

/** よく使う組み合わせ */
export type MixPreset = 'all' | 'noGuitar' | 'drumsOnly' | 'guitarOnly' | 'noVocals';
export function applyPreset(tracks: StemTrack[], preset: MixPreset): StemTrack[] {
  return tracks.map((t) => {
    const base = { ...t, gain: 1, mute: false, solo: false };
    if (preset === 'noGuitar') return { ...base, mute: t.name === 'guitar' };
    if (preset === 'noVocals') return { ...base, mute: t.name === 'vocals' };
    if (preset === 'drumsOnly') return { ...base, solo: t.name === 'drums' };
    if (preset === 'guitarOnly') return { ...base, solo: t.name === 'guitar' };
    return base;
  });
}
