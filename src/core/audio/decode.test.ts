// decode.ts のうち、Node でも動く部分（範囲切り出し・モノラル化・予備の周波数変換）のテスト
import { describe, expect, it } from 'vitest';
import { resampleLinear, sliceToMono, toMono22050, type AudioBufferLike } from './decode';

function fakeBuffer(channels: Float32Array[], sampleRate: number): AudioBufferLike {
  return {
    numberOfChannels: channels.length,
    sampleRate,
    length: channels[0].length,
    getChannelData: (c: number) => channels[c] as Float32Array<ArrayBuffer>,
  };
}

describe('decode helpers', () => {
  it('sliceToMono は範囲を切り出して左右を平均する', () => {
    const sr = 10;
    const L = new Float32Array(30).fill(1);
    const R = new Float32Array(30).fill(0);
    const mono = sliceToMono(fakeBuffer([L, R], sr), { start: 1, end: 2 });
    expect(mono.length).toBe(10);
    expect(mono[0]).toBeCloseTo(0.5);
  });

  it('範囲がはみ出しても切り詰める', () => {
    const buf = fakeBuffer([new Float32Array(100)], 100);
    expect(sliceToMono(buf, { start: 0.5, end: 9 }).length).toBe(50);
    expect(sliceToMono(buf, { start: 5, end: 9 }).length).toBe(0);
  });

  it('resampleLinear: 44100→22050 で長さが半分・周波数が保たれる', () => {
    const sr = 44100;
    const f = 440;
    const x = new Float32Array(sr); // 1秒
    for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * f * i) / sr);
    const y = resampleLinear(x, sr, 22050);
    expect(y.length).toBe(22050);
    // ゼロ交差の数で周波数を確認（440Hz → 1秒に約880回）
    let zc = 0;
    for (let i = 1; i < y.length; i++) if (y[i - 1] < 0 !== y[i] < 0) zc++;
    expect(Math.abs(zc - 880)).toBeLessThan(5);
  });

  it('toMono22050 は Node（OfflineAudioContext なし）でも予備の方法で動く', async () => {
    const buf = fakeBuffer([new Float32Array(48000), new Float32Array(48000)], 48000);
    const y = await toMono22050(buf, { start: 0, end: 0.5 });
    expect(y.length).toBe(Math.floor(24000 / (48000 / 22050)));
  });
});
