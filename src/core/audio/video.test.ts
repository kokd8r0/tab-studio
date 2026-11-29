import { describe, it, expect } from 'vitest';
import { encodeWav, isVideoFile } from './video';

describe('isVideoFile', () => {
  it('動画の種類・拡張子を見分ける', () => {
    expect(isVideoFile({ name: 'IMG_0001.MOV', type: '' })).toBe(true);
    expect(isVideoFile({ name: 'clip.mp4', type: 'video/mp4' })).toBe(true);
    expect(isVideoFile({ name: 'x', type: 'video/quicktime' })).toBe(true);
    expect(isVideoFile({ name: 'song.m4a', type: 'audio/mp4' })).toBe(false);
    expect(isVideoFile({ name: 'song.mp3', type: 'audio/mpeg' })).toBe(false);
  });
});

describe('encodeWav', () => {
  it('ヘッダーと中身が正しい（ステレオ16ビット）', async () => {
    const l = new Float32Array([0, 0.5, -1, 1]);
    const r = new Float32Array([0, -0.5, 1, -1]);
    const blob = encodeWav([l, r], 44100);
    const b = new DataView(await blob.arrayBuffer());
    const s = (o: number) => String.fromCharCode(b.getUint8(o), b.getUint8(o + 1), b.getUint8(o + 2), b.getUint8(o + 3));
    expect(s(0)).toBe('RIFF');
    expect(s(8)).toBe('WAVE');
    expect(b.getUint16(22, true)).toBe(2);
    expect(b.getUint32(24, true)).toBe(44100);
    expect(b.getUint32(40, true)).toBe(4 * 2 * 2);
    expect(blob.size).toBe(44 + 16);
    expect(b.getInt16(44 + 2 * 2, true)).toBe(16383); // 0.5 × 32767 = 16383.5 → 小数点以下は切り捨て
    expect(b.getInt16(44 + 4 * 2, true)).toBe(-32768);
    expect(b.getInt16(44 + 6 * 2, true)).toBe(32767);
  });
});
