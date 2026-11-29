import { describe, it, expect } from 'vitest';
import { readZip } from './zip';
import { parseStemsZip, stemsFromFiles, inferStemName, loadStems, loadStemsZip, stemLabel } from './manifest';
import { makeZip, fakeWav } from './testZip';

// Colab のノートブック ⑥ が書くのと同じ形の manifest.json
const colabManifest = {
  format: 'tab-studio-stems',
  version: 1,
  title: '夜に駆ける',
  sourceName: '夜に駆ける.m4a',
  sampleRate: 32000,
  durationSec: 261.5,
  trimStartSec: 0,
  tempoBpm: 130.1,
  model: 'htdemucs_6s',
  stems: [
    { name: 'vocals', label: 'ボーカル', file: 'vocals.wav', midi: 'vocals.mid', silent: false, rms: 0.05 },
    { name: 'drums', label: 'ドラム', file: 'drums.wav', midi: null, silent: false, rms: 0.07 },
    { name: 'bass', label: 'ベース', file: 'bass.wav', midi: 'bass.mid', silent: false, rms: 0.06 },
    { name: 'guitar', label: 'ギター', file: 'guitar.wav', midi: 'guitar.mid', silent: false, rms: 0.04 },
    { name: 'piano', label: 'ピアノ', file: null, midi: null, silent: true, rms: 0.0001 },
    { name: 'other', label: 'その他', file: 'other.wav', midi: 'other.mid', silent: false, rms: 0.02 },
  ],
};

async function colabZip(prefix = '') {
  const entries = [{ name: prefix + 'manifest.json', data: JSON.stringify(colabManifest) }];
  for (const s of colabManifest.stems) {
    if (s.file) entries.push({ name: prefix + s.file, data: fakeWav() as any });
    if (s.midi) entries.push({ name: prefix + s.midi, data: 'MThd' });
  }
  return makeZip(entries);
}

describe('parseStemsZip（manifest.json あり）', () => {
  it('Colab の ZIP を読める：順番・名前・無音・MIDI・曲の情報', async () => {
    const files = await readZip((await colabZip()).buffer as ArrayBuffer);
    const pkg = await parseStemsZip(files);
    expect(pkg.source).toBe('manifest');
    expect(pkg.title).toBe('夜に駆ける');
    expect(pkg.sampleRate).toBe(32000);
    expect(pkg.durationSec).toBe(261.5);
    expect(pkg.trimStartSec).toBe(0);
    expect(pkg.tempoBpm).toBe(130.1);
    expect(pkg.warnings).toEqual([]);
    expect(pkg.stems.map((s) => s.name)).toEqual(['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']);
    expect(pkg.stems.map((s) => s.label)).toEqual(['ボーカル', 'ドラム', 'ベース', 'ギター', 'ピアノ', 'その他']);
    const piano = pkg.stems.find((s) => s.name === 'piano')!;
    expect(piano).toMatchObject({ silent: true, audio: null, midi: null });
    const drums = pkg.stems.find((s) => s.name === 'drums')!;
    expect(drums.audio).not.toBeNull();
    expect(drums.midi).toBeNull();
    const guitar = pkg.stems.find((s) => s.name === 'guitar')!;
    expect(guitar.audioName).toBe('guitar.wav');
    expect(guitar.midiName).toBe('guitar.mid');
    expect(guitar.audio!.type).toBe('audio/wav');
    expect(await guitar.midi!.text()).toBe('MThd');
    expect(guitar.rms).toBe(0.04);
  });

  it('フォルダごと ZIP にしたもの（曲_stems/manifest.json）でも読める', async () => {
    const files = await readZip((await colabZip('夜に駆ける_stems/')).buffer as ArrayBuffer);
    const pkg = await parseStemsZip(files);
    expect(pkg.source).toBe('manifest');
    expect(pkg.stems.find((s) => s.name === 'bass')!.audioName).toBe('夜に駆ける_stems/bass.wav');
  });

  it('manifest に書いてあるファイルが無ければ注意を出す（ほかは読める）', async () => {
    const zip = await makeZip([
      { name: 'manifest.json', data: JSON.stringify(colabManifest) },
      { name: 'guitar.wav', data: fakeWav() },
    ]);
    const pkg = await parseStemsZip(await readZip(zip.buffer as ArrayBuffer));
    expect(pkg.stems.find((s) => s.name === 'guitar')!.audio).not.toBeNull();
    expect(pkg.stems.find((s) => s.name === 'bass')!.audio).toBeNull();
    expect(pkg.warnings.some((w) => w.includes('bass.wav'))).toBe(true);
  });

  it('壊れた manifest.json ならファイル名から当てる', async () => {
    const zip = await makeZip([
      { name: 'manifest.json', data: '{こわれている' },
      { name: 'guitar.wav', data: fakeWav() },
    ]);
    const pkg = await parseStemsZip(await readZip(zip.buffer as ArrayBuffer), { fallbackTitle: '曲' });
    expect(pkg.source).toBe('filenames');
    expect(pkg.title).toBe('曲');
    expect(pkg.stems.map((s) => s.name)).toEqual(['guitar']);
    expect(pkg.warnings.length).toBe(1);
  });
});

describe('parseStemsZip（manifest.json なし）', () => {
  it('ファイル名からパートを当てて、決まった順に並べる。曲名は共通部分', async () => {
    const zip = await makeZip([
      { name: 'Song (Other).wav', data: fakeWav() },
      { name: 'Song (Guitar).wav', data: fakeWav() },
      { name: 'Song (Vocals).wav', data: fakeWav() },
      { name: 'Song (Guitar).mid', data: 'MThd' },
      { name: 'Song (Bass).flac', data: 'fLaC' },
      { name: 'readme.txt', data: 'これは無視' },
    ]);
    const pkg = await parseStemsZip(await readZip(zip.buffer as ArrayBuffer));
    expect(pkg.source).toBe('filenames');
    expect(pkg.title).toBe('Song');
    expect(pkg.stems.map((s) => s.name)).toEqual(['vocals', 'bass', 'guitar', 'other']);
    const g = pkg.stems.find((s) => s.name === 'guitar')!;
    expect(g.audio).not.toBeNull();
    expect(g.midi).not.toBeNull();
    expect(g.silent).toBe(false);
  });

  it('同じパートが2つあれば「ギター2」、知らない名前はそのまま', async () => {
    const zip = await makeZip([
      { name: 'guitar.wav', data: fakeWav() },
      { name: 'guitar_old.wav', data: fakeWav() },
      { name: 'synth pad.wav', data: fakeWav() },
    ]);
    const pkg = await parseStemsZip(await readZip(zip.buffer as ArrayBuffer), { fallbackTitle: 'x' });
    expect(pkg.stems.map((s) => [s.name, s.label])).toEqual([
      ['guitar', 'ギター'],
      ['guitar_2', 'ギター2'],
      ['synth pad', 'synth pad'],
    ]);
  });

  it('音声も MIDI も無ければエラー', async () => {
    const zip = await makeZip([{ name: 'readme.txt', data: 'x' }]);
    await expect(parseStemsZip(await readZip(zip.buffer as ArrayBuffer))).rejects.toThrow(/見つかりません/);
  });
});

describe('inferStemName', () => {
  it.each([
    ['guitar.wav', 'guitar'],
    ['vocals.wav', 'vocals'],
    ['Vocals.WAV', 'vocals'],
    ['drums.wav', 'drums'],
    ['bass.wav', 'bass'],
    ['piano.wav', 'piano'],
    ['other.wav', 'other'],
    ['no_vocals.wav', 'instrumental'],
    ['Song_(Instrumental).wav', 'instrumental'],
    ['1_Song_(Vocals).wav', 'vocals'],
    ['song - Karaoke.mp3', 'instrumental'],
    ['minus one.wav', 'instrumental'],
    ['no_drums.wav', 'no_drums'],
    ['song_drumless.wav', 'no_drums'],
    ['Guitar Hero - Bass.wav', 'bass'],
    ['lead guitar.wav', 'guitar'],
    ['Keys.wav', 'piano'],
    ['ギター.wav', 'guitar'],
    ['ﾍﾞｰｽ.wav', 'bass'],
    ['曲名_ボーカル.wav', 'vocals'],
    ['ボーカルなし.wav', 'instrumental'],
    ['オフボーカル.wav', 'instrumental'],
    ['その他.wav', 'other'],
    ['歌.wav', 'vocals'],
    ['歌姫.wav', null],
    ['mix.wav', null],
    ['01vocals.wav', 'vocals'],
    ['folder/sub/htdemucs_6s_guitar.wav', 'guitar'],
  ])('%s → %s', (file, want) => {
    expect(inferStemName(file)).toBe(want);
  });

  it('日本語の名前', () => {
    expect(stemLabel('guitar')).toBe('ギター');
    expect(stemLabel('no_drums')).toBe('ドラムなし');
    expect(stemLabel('instrumental')).toBe('インスト（ボーカルなし）');
    expect(stemLabel('synth')).toBe('synth');
  });
});

describe('stemsFromFiles / loadStems', () => {
  const file = (name: string, data: BlobPart, type = '') => new File([data], name, { type });

  it('WAV / MIDI をまとめて選んだときに読める', async () => {
    const pkg = await stemsFromFiles([
      file('bass.wav', fakeWav(), 'audio/wav'),
      file('guitar.wav', fakeWav(), 'audio/wav'),
      file('guitar.mid', 'MThd', 'audio/midi'),
    ]);
    expect(pkg.stems.map((s) => s.name)).toEqual(['bass', 'guitar']);
    expect(pkg.stems[1].midi).not.toBeNull();
    expect(pkg.title).toBe('分離した音');
  });

  it('展開した Colab の ZIP の中身（manifest.json 付き）を選んだときも manifest を使う', async () => {
    const files = await readZip((await colabZip()).buffer as ArrayBuffer);
    const list = [...files].map(([n, b]) => file(n, b));
    const pkg = await stemsFromFiles(list);
    expect(pkg.source).toBe('manifest');
    expect(pkg.title).toBe('夜に駆ける');
    expect(pkg.stems.find((s) => s.name === 'piano')!.silent).toBe(true);
  });

  it('loadStems：ZIP 1つなら開く。manifest が無ければ ZIP の名前を曲名にする', async () => {
    const zip = await makeZip([{ name: 'vocals.wav', data: fakeWav() }, { name: 'no_vocals.wav', data: fakeWav() }]);
    const pkg = await loadStems([file('マリーゴールド_stems.zip', zip, 'application/zip')]);
    expect(pkg.title).toBe('マリーゴールド');
    expect(pkg.stems.map((s) => s.name)).toEqual(['vocals', 'instrumental']);
    const pkg2 = await loadStemsZip(file('a.zip', await colabZip()));
    expect(pkg2.title).toBe('夜に駆ける');
    await expect(loadStems([file('a.zip', zip), file('b.zip', zip)])).rejects.toThrow(/ZIP/);
  });
});
