import { describe, it, expect } from 'vitest';
import { readZip, isZipFile, decodeZipName } from './zip';
import { makeZip, fakeWav } from './testZip';

const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
const textOf = (b: Blob) => b.text();

describe('isZipFile', () => {
  it('種類・拡張子で見分ける', () => {
    expect(isZipFile({ name: '曲_stems.zip', type: '' })).toBe(true);
    expect(isZipFile({ name: 'x', type: 'application/zip' })).toBe(true);
    expect(isZipFile({ name: 'x', type: 'application/x-zip-compressed' })).toBe(true);
    expect(isZipFile({ name: 'guitar.wav', type: 'audio/wav' })).toBe(false);
  });
});

describe('readZip', () => {
  it('STORED（圧縮なし）のファイルを取り出せる（ArrayBuffer・Blob どちらでも）', async () => {
    const wav = fakeWav(100);
    const zip = await makeZip([
      { name: 'manifest.json', data: '{"a":1}' },
      { name: 'guitar.wav', data: wav },
    ]);
    for (const input of [zip.buffer as ArrayBuffer, new Blob([zip])]) {
      const files = await readZip(input);
      expect([...files.keys()]).toEqual(['manifest.json', 'guitar.wav']);
      expect(await textOf(files.get('manifest.json')!)).toBe('{"a":1}');
      const g = files.get('guitar.wav')!;
      expect(g.type).toBe('audio/wav');
      expect(await bytesOf(g)).toEqual(wav);
    }
  });

  it('DEFLATE（ふつうの圧縮）も読める（DecompressionStream）', async () => {
    const big = new Uint8Array(5000).map((_, i) => (i % 7) * 3);
    const zip = await makeZip([
      { name: 'a.txt', data: 'あいうえお'.repeat(50), method: 8 },
      { name: 'b.bin', data: big, method: 8 },
      { name: 'c.mid', data: 'MThd', method: 0 },
    ]);
    const files = await readZip(new Blob([zip]));
    expect(await textOf(files.get('a.txt')!)).toBe('あいうえお'.repeat(50));
    expect(await bytesOf(files.get('b.bin')!)).toEqual(big);
    expect(files.get('c.mid')!.type).toBe('audio/midi');
  });

  it('UTF-8 の名前（印あり・印なし・Mac の濁点分かれ）を読める', async () => {
    const nfd = 'ボーカル.wav'.normalize('NFD');
    const zip = await makeZip([
      { name: 'ギター.wav', data: 'x' },
      { name: 'ドラム.wav', data: 'y', utf8Flag: false },
      { name: nfd, data: 'z' },
    ]);
    const files = await readZip(zip.buffer as ArrayBuffer);
    expect([...files.keys()]).toEqual(['ギター.wav', 'ドラム.wav', 'ボーカル.wav']);
  });

  it('Shift_JIS の名前（日本語の Windows で作った ZIP）を読める・読めなければ latin1', async () => {
    // 「ベース.wav」を Shift_JIS で書いたバイト列
    const sjis = new Uint8Array([0x83, 0x78, 0x81, 0x5b, 0x83, 0x58, 0x2e, 0x77, 0x61, 0x76]);
    const junk = new Uint8Array([0xff, 0xff, 0x2e, 0x77, 0x61, 0x76]);
    const zip = await makeZip([
      { name: sjis, data: 'b', utf8Flag: false },
      { name: junk, data: 'j', utf8Flag: false },
    ]);
    const files = await readZip(zip.buffer as ArrayBuffer);
    expect([...files.keys()]).toEqual(['ベース.wav', 'ÿÿ.wav']);
    expect(decodeZipName(new TextEncoder().encode('abc'), false)).toBe('abc');
  });

  it('フォルダ・__MACOSX・._ファイル・.DS_Store は入れない。フォルダの中のファイルはパスのまま', async () => {
    const zip = await makeZip(
      [
        { name: '曲_stems/', data: '' },
        { name: '曲_stems/guitar.wav', data: 'g' },
        { name: '__MACOSX/曲_stems/._guitar.wav', data: 'junk' },
        { name: '曲_stems/._bass.wav', data: 'junk' },
        { name: '曲_stems/.DS_Store', data: 'junk' },
      ],
      'コメント付き',
    );
    const files = await readZip(zip.buffer as ArrayBuffer);
    expect([...files.keys()]).toEqual(['曲_stems/guitar.wav']);
  });

  it('暗号化・ZIP64・壊れたファイルは日本語のエラー', async () => {
    const enc = await makeZip([{ name: 'a.wav', data: 'x', extraFlags: 1 }]);
    await expect(readZip(enc.buffer as ArrayBuffer)).rejects.toThrow(/パスワード/);
    const z64 = await makeZip([{ name: 'a.wav', data: 'x', fakeZip64: true }]);
    await expect(readZip(z64.buffer as ArrayBuffer)).rejects.toThrow(/ZIP64/);
    await expect(readZip(new TextEncoder().encode('これはZIPではありません。'.repeat(3)).buffer as ArrayBuffer)).rejects.toThrow(
      /壊れている/,
    );
    await expect(readZip(new ArrayBuffer(5))).rejects.toThrow(/壊れている/);
  });
});
