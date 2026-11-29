// パート（ステム）分けした音のまとまりを読み込むモジュール。
//
// 入力は2通り:
//   - Colab のノートブックが作った ZIP（readZip で開いたもの）→ parseStemsZip
//   - 「ファイル」アプリで WAV / MIDI を何個かまとめて選んだもの → stemsFromFiles
// どちらも manifest.json（目次）があればそれを使い、無ければファイル名からパートを当てる。
//   例: "guitar.wav" "Song (Vocals).wav" "no_vocals.wav" "ベース.wav" など

import { isZipFile, readZip } from './zip';

/** パートの名前。Demucs の6つ＋それ以外（"instrumental" "no_drums" や、ファイル名そのもの） */
export type StemName = 'vocals' | 'drums' | 'bass' | 'guitar' | 'piano' | 'other' | (string & {});

export interface StemTrack {
  name: StemName;
  /** 画面に出す名前（ボーカル・ドラム・ベース・ギター・ピアノ・その他 など） */
  label: string;
  /** そのパートだけの音。無音のパートや、MIDI しかないときは null */
  audio: Blob | null;
  /** そのパートの MIDI（Basic Pitch の結果）。無ければ null */
  midi: Blob | null;
  /** 音がほとんど入っていないパート（manifest.json に書いてあるときだけ true になる） */
  silent: boolean;
  /** ZIP の中・選んだファイルの名前（あれば） */
  audioName?: string;
  midiName?: string;
  /** 音量の目安（manifest.json にあれば） */
  rms?: number;
}

export interface StemsPackage {
  title: string;
  /** ボーカル → ドラム → ベース → ギター → ピアノ → その他 → それ以外 の順 */
  stems: StemTrack[];
  /** どこから読み取ったか（manifest.json か、ファイル名からの推測か） */
  source: 'manifest' | 'filenames';
  /** 以下は manifest.json にあるときだけ */
  sampleRate?: number;
  durationSec?: number;
  /** Colab の ③ で切り出したときの開始位置（秒）。音声・MIDI の 0 秒 = 元の曲のこの秒 */
  trimStartSec?: number;
  tempoBpm?: number;
  /** 読み込めたけれど気をつけること（manifest に書いてあるファイルが見つからない など） */
  warnings: string[];
}

export const MANIFEST_FORMAT = 'tab-studio-stems';

/** 日本語の名前 */
export const STEM_LABELS: Record<string, string> = {
  vocals: 'ボーカル',
  drums: 'ドラム',
  bass: 'ベース',
  guitar: 'ギター',
  piano: 'ピアノ',
  other: 'その他',
  instrumental: 'インスト（ボーカルなし）',
};

/** 並べる順番 */
export const STEM_ORDER: string[] = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'instrumental'];

/** 音の高さがある（MIDI・TAB にできる）パート。ドラムは入らない */
export const PITCHED_STEMS: string[] = ['guitar', 'bass', 'piano', 'vocals', 'other'];
export const isPitchedStem = (name: string): boolean => PITCHED_STEMS.includes(name);

/** パートの名前 → 日本語の名前（知らない名前はそのまま） */
export function stemLabel(name: string): string {
  if (STEM_LABELS[name]) return STEM_LABELS[name];
  const m = /^no_(.+)$/.exec(name);
  if (m && STEM_LABELS[m[1]]) return `${STEM_LABELS[m[1]]}なし`;
  return name;
}

const AUDIO_EXT = /\.(wav|wave|mp3|m4a|aac|flac|ogg|oga|opus|aif|aiff|caf)$/i;
const MIDI_EXT = /\.(mid|midi)$/i;
export const isStemAudioName = (n: string) => AUDIO_EXT.test(n);
export const isStemMidiName = (n: string) => MIDI_EXT.test(n);

const baseName = (path: string) => path.slice(path.replace(/\\/g, '/').lastIndexOf('/') + 1);
const stripExt = (n: string) => n.replace(/\.[^.]+$/, '');

// ---------------------------------------------------------------------------
// ファイル名からパートを当てる
// ---------------------------------------------------------------------------

// 英語の言い方（小文字・単語ごと）→ パート
const WORDS: Record<string, string> = {
  vocals: 'vocals', vocal: 'vocals', vox: 'vocals', voice: 'vocals', voices: 'vocals', singing: 'vocals',
  drums: 'drums', drum: 'drums', percussion: 'drums', perc: 'drums',
  bass: 'bass',
  guitar: 'guitar', guitars: 'guitar', gtr: 'guitar', gtrs: 'guitar',
  piano: 'piano', keys: 'piano', keyboard: 'piano', keyboards: 'piano',
  other: 'other', others: 'other',
};
// 「ボーカルなし（伴奏だけ）」を表す1語
const INSTRUMENTAL_WORDS = new Set([
  'instrumental', 'inst', 'karaoke', 'accompaniment', 'novocals', 'novocal', 'offvocal', 'offvocals', 'nonvocal',
  'withoutvocals', 'minusone', 'backingtrack',
]);
// 打ち消しの言葉（"no vocals" "without drums" など）
const NEGATIONS = new Set(['no', 'without', 'minus', 'non', 'sans', 'off']);
// 日本語の言い方（文字列のどこかに入っていれば）
const JA_WORDS: [string, string][] = [
  ['ボーカル', 'vocals'], ['ヴォーカル', 'vocals'], ['歌声', 'vocals'],
  ['ドラム', 'drums'], ['打楽器', 'drums'],
  ['ベース', 'bass'],
  ['ギター', 'guitar'],
  ['ピアノ', 'piano'], ['キーボード', 'piano'], ['鍵盤', 'piano'],
  ['その他', 'other'], ['そのほか', 'other'],
];
// 1文字だけの日本語は、曲名に入っていることが多いので「その言葉だけ」のときに限る
const JA_WHOLE: Record<string, string> = { 歌: 'vocals', うた: 'vocals', 声: 'vocals' };

/**
 * ファイル名からパートの名前を当てる。わからなければ null。
 * 例: "guitar.wav" → guitar、"Song - Vocals.wav" → vocals、"no_vocals.wav" → instrumental、
 *     "no_drums.wav" → no_drums、"ベース.wav" → bass
 */
export function inferStemName(fileName: string): StemName | null {
  // NFKC ＝ 全角英数字・半角カナを普通の形にそろえる
  const raw = stripExt(baseName(fileName)).normalize('NFKC').toLowerCase();
  const tokens = raw.split(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/).filter(Boolean);

  // 「ボーカルなし」系は先に調べる（"no_vocals" に "vocals" が入っているため）
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    if (INSTRUMENTAL_WORDS.has(t)) return 'instrumental';
    if (t === 'minus' && next === 'one') return 'instrumental';
    if (t === 'backing' && next === 'track') return 'instrumental';
  }
  if (/(オフボーカル|ボーカルなし|ボーカル抜き|カラオケ|インスト|伴奏)/.test(raw)) return 'instrumental';

  // 後ろの単語ほど「パートの名前」であることが多い（"Guitar Hero - Bass" → bass）ので後ろから見る
  for (let i = tokens.length - 1; i >= 0; i--) {
    const w = WORDS[tokens[i]];
    if (!w) continue;
    const prev = tokens[i - 1];
    if (prev && NEGATIONS.has(prev)) return w === 'vocals' ? 'instrumental' : `no_${w}`; // "no drums" など
    return w;
  }
  // "nodrums" "drumless" のように1語になったもの
  for (const t of tokens) {
    const m = /^(?:no|without|minus)(drums?|bass|guitars?|piano|other)$/.exec(t) ?? /^(drum|bass|guitar|piano)less$/.exec(t);
    if (m) return `no_${WORDS[m[1]] ?? m[1]}`;
  }

  // 日本語：いちばん後ろに出てくるものを使う（"ベースとギター" → ギター）
  let best: { end: number; name: string } | null = null;
  for (const [ja, name] of JA_WORDS) {
    const at = raw.lastIndexOf(ja);
    if (at >= 0 && (!best || at + ja.length > best.end)) best = { end: at + ja.length, name };
  }
  if (best) return best.name;
  for (const t of tokens) if (JA_WHOLE[t]) return JA_WHOLE[t];

  // 英単語が前にくっついているとき（"songguitar" "01vocals" など）
  for (const t of tokens) for (const key of ['vocals', 'drums', 'bass', 'guitar', 'piano']) if (t.endsWith(key)) return key;
  return null;
}

/** 曲名を推測する（ファイル名の共通部分。"Song (Vocals).wav" "Song (Bass).wav" → "Song"） */
function guessTitle(names: string[], fallback: string): string {
  const bases = [...new Set(names.map((n) => stripExt(baseName(n)).normalize('NFC')))];
  if (bases.length >= 2) {
    let pre = bases[0];
    for (const b of bases.slice(1)) {
      let k = 0;
      while (k < pre.length && k < b.length && pre[k] === b[k]) k++;
      pre = pre.slice(0, k);
    }
    // 1つのファイル名まるごと（"guitar" と "guitar2" など）なら曲名ではない
    if (bases.includes(pre)) return fallback;
    pre = pre.replace(/[\s_\-.(\[（【「]+$/u, '').trim();
    if (pre.length >= 2 && inferStemName(pre) === null) return pre;
  }
  return fallback;
}

const sortStems = (stems: StemTrack[]) => {
  const rank = (n: string) => {
    const i = STEM_ORDER.indexOf(n);
    return i < 0 ? STEM_ORDER.length : i;
  };
  // 同じ順位どうしは元の順番のまま（Array.prototype.sort は安定）
  return stems.sort((a, b) => rank(a.name) - rank(b.name));
};

// ---------------------------------------------------------------------------
// manifest.json を使う
// ---------------------------------------------------------------------------

interface ManifestStem {
  name?: unknown;
  label?: unknown;
  file?: unknown;
  midi?: unknown;
  silent?: unknown;
  rms?: unknown;
}

/** manifest.json の中に書いてあるファイル名から、実際のファイルを探す */
function findFile(files: Map<string, Blob>, dir: string, ref: unknown): [string, Blob] | null {
  if (typeof ref !== 'string' || !ref) return null;
  const want = ref.normalize('NFC');
  const exact = files.get(dir + want) ?? files.get(want);
  if (exact) return [files.has(dir + want) ? dir + want : want, exact];
  // フォルダが違う・大文字小文字が違うだけなら許す
  const wb = baseName(want).toLowerCase();
  for (const [k, v] of files) if (baseName(k).toLowerCase() === wb) return [k, v];
  return null;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && isFinite(v) ? v : undefined);

function fromManifest(files: Map<string, Blob>, manifestPath: string, json: any): StemsPackage {
  const dir = manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1) : '';
  const warnings: string[] = [];
  if (typeof json.version === 'number' && json.version > 1) {
    warnings.push('新しい形式の manifest.json です。アプリを最新にすると正しく読めるかもしれません');
  }
  const seen = new Set<string>();
  const stems: StemTrack[] = [];
  for (const s of (json.stems as ManifestStem[]) ?? []) {
    if (!s || typeof s.name !== 'string' || !s.name || seen.has(s.name)) continue;
    seen.add(s.name);
    const audio = findFile(files, dir, s.file);
    const midi = findFile(files, dir, s.midi);
    const label = typeof s.label === 'string' && s.label ? s.label : stemLabel(s.name);
    if (typeof s.file === 'string' && s.file && !audio) warnings.push(`${label} の音声（${s.file}）が見つかりません`);
    if (typeof s.midi === 'string' && s.midi && !midi) warnings.push(`${label} の MIDI（${s.midi}）が見つかりません`);
    stems.push({
      name: s.name,
      label,
      audio: audio?.[1] ?? null,
      midi: midi?.[1] ?? null,
      silent: s.silent === true,
      audioName: audio?.[0],
      midiName: midi?.[0],
      rms: num(s.rms),
    });
  }
  return {
    title: typeof json.title === 'string' && json.title.trim() ? json.title.trim() : '',
    stems: sortStems(stems),
    source: 'manifest',
    sampleRate: num(json.sampleRate),
    durationSec: num(json.durationSec),
    trimStartSec: num(json.trimStartSec),
    tempoBpm: num(json.tempoBpm) || undefined,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// ファイル名から推測する
// ---------------------------------------------------------------------------

function fromFileNames(files: Map<string, Blob>): StemsPackage {
  const byName = new Map<string, StemTrack>();
  const order: StemTrack[] = [];
  const get = (name: string, label: string) => {
    let t = byName.get(name);
    if (!t) {
      t = { name, label, audio: null, midi: null, silent: false };
      byName.set(name, t);
      order.push(t);
    }
    return t;
  };
  const used: string[] = [];
  for (const [path, blob] of files) {
    const isAudio = isStemAudioName(path);
    const isMidi = !isAudio && isStemMidiName(path);
    if (!isAudio && !isMidi) continue;
    used.push(path);
    const guessed = inferStemName(path);
    // わからない名前は、ファイル名そのものをパート名にする
    const plain = stripExt(baseName(path)).normalize('NFC');
    let name = guessed ?? plain;
    let label = guessed ? stemLabel(guessed) : plain;
    // 同じパートの音声が2つ以上あるとき（guitar.wav と guitar_old.wav など）は「ギター2」のように分ける
    let n = 2;
    while (true) {
      const t = byName.get(name);
      if (!t || (isAudio ? !t.audio : !t.midi)) break;
      name = `${guessed ?? plain}_${n}`;
      label = `${guessed ? stemLabel(guessed) : plain}${n}`;
      n++;
    }
    const t = get(name, label);
    if (isAudio) {
      t.audio = blob;
      t.audioName = path;
    } else {
      t.midi = blob;
      t.midiName = path;
    }
  }
  return { title: guessTitle(used, ''), stems: sortStems(order), source: 'filenames', warnings: [] };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/** "曲名_stems.zip" → "曲名" */
function titleFromZipName(name: string): string {
  return stripExt(baseName(name)).replace(/[_\- ]?stems$/i, '').trim();
}

/**
 * ZIP の中身（readZip の結果）から、パートの一覧を作る。
 * manifest.json があればそれを使い、無ければファイル名から当てる。
 * fallbackTitle … manifest に曲名が無いときに使う名前（ZIP のファイル名など）
 */
export async function parseStemsZip(
  files: Map<string, Blob>,
  opts: { fallbackTitle?: string } = {},
): Promise<StemsPackage> {
  // いちばん浅いところにある manifest.json を使う
  const manifestPath = [...files.keys()]
    .filter((k) => baseName(k).toLowerCase() === 'manifest.json')
    .sort((a, b) => a.split('/').length - b.split('/').length)[0];

  let pkg: StemsPackage | null = null;
  let manifestWarning: string | null = null;
  if (manifestPath) {
    try {
      const json = JSON.parse(await files.get(manifestPath)!.text());
      if (json && Array.isArray(json.stems) && (json.format === undefined || json.format === MANIFEST_FORMAT)) {
        pkg = fromManifest(files, manifestPath, json);
        // 目次はあるのに、使えるファイルが1つも見つからないときは、ファイル名から当て直す
        if (!pkg.stems.some((s) => s.audio || s.midi) && [...files.keys()].some((k) => isStemAudioName(k) || isStemMidiName(k))) {
          manifestWarning = 'manifest.json の内容とファイルが合わないので、ファイル名からパートを判断しました';
          pkg = null;
        }
      } else {
        manifestWarning = 'manifest.json の形式が違うので、ファイル名からパートを判断しました';
      }
    } catch {
      manifestWarning = 'manifest.json を読めなかったので、ファイル名からパートを判断しました';
    }
  }
  if (!pkg) {
    pkg = fromFileNames(files);
    if (manifestWarning) pkg.warnings.push(manifestWarning);
  }
  if (!pkg.title) pkg.title = opts.fallbackTitle?.trim() || '分離した音';
  if (!pkg.stems.some((s) => s.audio || s.midi)) {
    throw new Error('パートの音声（WAV など）や MIDI が見つかりませんでした');
  }
  return pkg;
}

/**
 * WAV / MIDI（と manifest.json）を何個かまとめて選んだときに、パートの一覧を作る。
 * 例: <input type="file" multiple> で選んだ guitar.wav, bass.wav, guitar.mid
 */
export async function stemsFromFiles(files: File[]): Promise<StemsPackage> {
  const map = new Map<string, Blob>();
  for (const f of files) {
    let key = f.name.normalize('NFC');
    for (let n = 2; map.has(key); n++) key = `${stripExt(f.name)}_${n}${f.name.slice(stripExt(f.name).length)}`;
    map.set(key, f);
  }
  return parseStemsZip(map);
}

/** ZIP ファイル1つを開いて、パートの一覧を作る（readZip ＋ parseStemsZip） */
export async function loadStemsZip(file: Blob & { name?: string }): Promise<StemsPackage> {
  const files = await readZip(file);
  return parseStemsZip(files, { fallbackTitle: file.name ? titleFromZipName(file.name) : undefined });
}

/**
 * 画面の「パートを読み込む」用：選ばれたファイルが ZIP 1つならそれを開き、
 * WAV などが何個かならまとめて読む。いちばん手軽な入口。
 */
export async function loadStems(files: File[]): Promise<StemsPackage> {
  const zips = files.filter((f) => isZipFile(f));
  if (zips.length === 1 && files.length === 1) return loadStemsZip(zips[0]);
  if (zips.length > 0) throw new Error('ZIP は1つずつ、ほかのファイルとは別に読み込んでください');
  return stemsFromFiles(files);
}
