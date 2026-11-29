import { describe, it, expect } from 'vitest';
import { makeStoredZip, crc32 } from './zipWrite';
import { readZip } from './zip';

describe('makeStoredZip', () => {
  it('作った ZIP を readZip で読み戻せる（日本語の名前も）', async () => {
    const wav = new Uint8Array(5000).map((_, i) => i % 251);
    const zip = await makeStoredZip([
      { name: 'テスト曲_ギター.wav', data: new Blob([wav]) },
      { name: 'memo.txt', data: 'こんにちは' },
    ]);
    const files = await readZip(zip);
    expect([...files.keys()].sort()).toEqual(['memo.txt', 'テスト曲_ギター.wav']);
    expect(new Uint8Array(await files.get('テスト曲_ギター.wav')!.arrayBuffer())).toEqual(wav);
    expect(await files.get('memo.txt')!.text()).toBe('こんにちは');
  });
  it('CRC-32 の値が正しい', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});
