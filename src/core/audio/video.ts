// 動画（iPhoneで撮った MOV・MP4 など）から音だけを取り出して、音声ファイル（WAV）にする。
// ブラウザの decodeAudioData は、動画ファイルを渡しても中の音（AAC など）を読んでくれる。
import { decodeFile } from './decode';

const VIDEO_EXT = /\.(mov|mp4|m4v|3gp|webm|qt)$/i;

/** 動画ファイルかどうか（種類か拡張子で判断） */
export function isVideoFile(f: { name: string; type: string }): boolean {
  return f.type.startsWith('video/') || VIDEO_EXT.test(f.name);
}

/** これより大きい動画は、iPhoneのメモリが足りなくなるおそれがあるので注意を出す（MB） */
export const VIDEO_WARN_MB = 400;

/**
 * 音の波（-1〜1 の数の並び）を WAV ファイルにする。
 * WAV は「最初に44バイトの説明（ヘッダー）＋あとは16ビットの数がずらっと並ぶ」だけの、いちばん単純な音声ファイル。
 */
export function encodeWav(channels: Float32Array[], sampleRate: number): Blob {
  const nCh = channels.length;
  const len = channels[0]?.length ?? 0;
  const bytesPerSample = 2;
  const dataBytes = len * nCh * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt の長さ
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * nCh * bytesPerSample, true);
  v.setUint16(32, nCh * bytesPerSample, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < nCh; c++) {
      const x = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

export interface ExtractedAudio {
  /** 取り出した音（WAV）。そのまま音源として使える */
  wav: Blob;
  /** 解析にそのまま使える、読み込み済みの音 */
  buffer: AudioBuffer;
  duration: number;
}

/**
 * 動画から音を取り出す。ステレオのまま（ギターの左右の広がりも残す）、元のサンプリング周波数で WAV にする。
 * 取り出せないとき（音が入っていない動画・対応していない形式）はエラーを投げる。
 */
export async function extractAudioFromVideo(file: Blob): Promise<ExtractedAudio> {
  let buffer: AudioBuffer;
  try {
    buffer = await decodeFile(file);
  } catch {
    throw new Error('この動画から音を取り出せませんでした（音が入っていないか、対応していない形式です）');
  }
  if (!buffer.length) throw new Error('この動画には音が入っていないようです');
  const chans: Float32Array[] = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) chans.push(buffer.getChannelData(c));
  return { wav: encodeWav(chans, buffer.sampleRate), buffer, duration: buffer.duration };
}
