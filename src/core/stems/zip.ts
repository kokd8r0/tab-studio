// ZIP ファイルを読むだけの、小さな自作モジュール（新しいライブラリを入れないため）。
//
// ZIP のしくみ（ざっくり）:
//   [ファイル1の見出し + 中身] [ファイル2の見出し + 中身] … [目次（セントラルディレクトリ）] [最後の目印（EOCD）]
//   1. ファイルの「いちばん最後」にある目印（EOCD）を探す → 目次の場所がわかる
//   2. 目次を読む → 各ファイルの名前・大きさ・圧縮方式・中身の場所がわかる
//   3. 中身を取り出す
//      - STORED（方式0、圧縮なし）… そのまま切り出すだけ（コピーしないので iPhone のメモリにやさしい）
//      - DEFLATE（方式8、ふつうの圧縮）… ブラウザの DecompressionStream('deflate-raw') でもどす
//        （iPhone は iOS 16.4 以降の Safari、Node は 18 以降で使える）
//   Colab のノートブックが作る ZIP は STORED なので、古い iPhone でも読める。

/** ZIP の中のファイルにつける種類（Blob.type）。拡張子から決める */
const MIME_BY_EXT: Record<string, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  aif: 'audio/aiff',
  aiff: 'audio/aiff',
  caf: 'audio/x-caf',
  mid: 'audio/midi',
  midi: 'audio/midi',
  json: 'application/json',
  txt: 'text/plain',
};

/** ファイル名（パス）から種類を決める。わからなければ '' */
export function mimeFromName(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return (m && MIME_BY_EXT[m[1].toLowerCase()]) || '';
}

/** ZIP ファイルかどうか（種類か拡張子で判断） */
export function isZipFile(f: { name: string; type: string }): boolean {
  return /zip/i.test(f.type) || /\.zip$/i.test(f.name);
}

// 目印（シグネチャ）。ZIP の各部分の先頭に書いてある決まった4バイト
const SIG_EOCD = 0x06054b50; // 最後の目印
const SIG_CEN = 0x02014b50; // 目次の1行
const SIG_LOC = 0x04034b50; // 各ファイルの見出し

const ERR_BROKEN = 'ZIPファイルが壊れているか、ZIPではありません';
const ERR_ZIP64 =
  'このZIPは大きすぎる形式（ZIP64）なので読めません。4GB未満になるように曲を短くして作り直してください';
const ERR_ENCRYPTED = 'パスワード付き（暗号化）のZIPは読めません。パスワードなしで作り直してください';

/** 古い Safari 向け：Blob.arrayBuffer が無ければ FileReader で読む */
function readBytes(b: Blob): Promise<Uint8Array> {
  if (typeof b.arrayBuffer === 'function') return b.arrayBuffer().then((ab) => new Uint8Array(ab));
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(new Uint8Array(fr.result as ArrayBuffer));
    fr.onerror = () => reject(fr.error ?? new Error('ファイルを読めませんでした'));
    fr.readAsArrayBuffer(b);
  });
}

const latin1 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
};

function tryDecode(bytes: Uint8Array, label: string): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null; // その文字コードでは読めない（またはブラウザが対応していない）
  }
}

/**
 * ファイル名のバイト列を文字にする。
 * - UTF-8 の印（フラグの11ビット目）があれば UTF-8
 * - 印がなくても、Mac で作った ZIP は UTF-8 のことが多いので、まず UTF-8 で読めるか試す
 * - だめなら Shift_JIS（日本語の Windows で作った ZIP）→ それもだめなら1バイト=1文字（latin1）
 * 最後に NFC（濁点などを1文字にまとめる形）にそろえる。Mac は「ホ＋゛」のように分けて書くことがあるため。
 */
export function decodeZipName(bytes: Uint8Array, utf8Flag: boolean): string {
  let s: string;
  if (bytes.every((b) => b < 0x80)) s = latin1(bytes);
  else s = tryDecode(bytes, 'utf-8') ?? (utf8Flag ? null : tryDecode(bytes, 'shift_jis')) ?? latin1(bytes);
  return s.normalize('NFC');
}

/** 無視するファイル（フォルダ、Mac が勝手に入れるおまけファイル） */
function isJunk(path: string): boolean {
  if (path.endsWith('/') || path.endsWith('\\')) return true; // フォルダ
  if (/(^|\/)__MACOSX\//.test(path)) return true;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.startsWith('._') || base === '.DS_Store' || base === 'Thumbs.db' || base === '';
}

/** 「deflate-raw」で圧縮された中身をもどす */
async function inflateRaw(data: Blob, type: string): Promise<Blob> {
  const DS = (globalThis as any).DecompressionStream as
    | (new (format: string) => TransformStream<Uint8Array, Uint8Array>)
    | undefined;
  let ds: TransformStream<Uint8Array, Uint8Array> | null = null;
  if (DS && typeof data.stream === 'function') {
    try {
      ds = new DS('deflate-raw');
    } catch {
      ds = null; // 'deflate-raw' に対応していない古いブラウザ
    }
  }
  if (!ds) {
    throw new Error(
      'このブラウザは圧縮されたZIPを読めません。iPhone を iOS 16.4 以降に更新するか、Colab のノートブックで作った ZIP（圧縮なし）を使ってください',
    );
  }
  const stream = data.stream().pipeThrough(ds);
  const out = await new Response(stream).blob();
  return type ? new Blob([out], { type }) : out;
}

interface CenEntry {
  name: string;
  method: number;
  flags: number;
  compSize: number;
  size: number;
  localOffset: number;
}

/**
 * ZIP を読んで「ファイル名（ZIP の中のパス）→ 中身」の一覧を返す。
 * フォルダ・__MACOSX・._xxx などのおまけファイルは入れない。
 * 例: const files = await readZip(file); files.get('guitar.wav')
 * 読めないときは日本語のエラーを投げる。
 */
export async function readZip(data: ArrayBuffer | Blob): Promise<Map<string, Blob>> {
  const blob = data instanceof Blob ? data : new Blob([data]);
  const total = blob.size;
  if (total < 22) throw new Error(ERR_BROKEN);

  // 1. 最後の目印（EOCD）を探す。後ろにコメント（最大 65535 バイト）が付くことがあるので、後ろから探す
  const tailStart = Math.max(0, total - (22 + 0xffff));
  const tail = await readBytes(blob.slice(tailStart, total));
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(ERR_BROKEN);
  const count = tv.getUint16(eocd + 10, true);
  const cenSize = tv.getUint32(eocd + 12, true);
  const cenOffset = tv.getUint32(eocd + 16, true);
  if (count === 0xffff || cenSize === 0xffffffff || cenOffset === 0xffffffff) throw new Error(ERR_ZIP64);
  if (cenOffset + cenSize > total) throw new Error(ERR_BROKEN);

  // 2. 目次を読む
  const cen = await readBytes(blob.slice(cenOffset, cenOffset + cenSize));
  const cv = new DataView(cen.buffer, cen.byteOffset, cen.byteLength);
  const entries: CenEntry[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cen.length || cv.getUint32(p, true) !== SIG_CEN) throw new Error(ERR_BROKEN);
    const flags = cv.getUint16(p + 8, true);
    const method = cv.getUint16(p + 10, true);
    const compSize = cv.getUint32(p + 20, true);
    const size = cv.getUint32(p + 24, true);
    const nameLen = cv.getUint16(p + 28, true);
    const extraLen = cv.getUint16(p + 30, true);
    const commentLen = cv.getUint16(p + 32, true);
    const localOffset = cv.getUint32(p + 42, true);
    if (p + 46 + nameLen > cen.length) throw new Error(ERR_BROKEN);
    const name = decodeZipName(cen.subarray(p + 46, p + 46 + nameLen), (flags & 0x0800) !== 0);
    p += 46 + nameLen + extraLen + commentLen;

    if (isJunk(name)) continue;
    if (flags & 0x0001 || method === 99) throw new Error(ERR_ENCRYPTED); // 99 = AES 暗号化
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new Error(ERR_ZIP64);
    entries.push({ name, method, flags, compSize, size, localOffset });
  }

  // 3. 中身を取り出す
  const files = new Map<string, Blob>();
  for (const e of entries) {
    // 各ファイルの見出し（30バイト＋名前＋おまけ情報）を読んで、中身が始まる位置を出す
    const head = await readBytes(blob.slice(e.localOffset, e.localOffset + 30));
    const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (head.length < 30 || hv.getUint32(0, true) !== SIG_LOC) throw new Error(ERR_BROKEN);
    const start = e.localOffset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
    const end = start + e.compSize;
    if (end > total) throw new Error(ERR_BROKEN);
    const type = mimeFromName(e.name);

    let out: Blob;
    if (e.method === 0) {
      if (e.compSize !== e.size) throw new Error(ERR_BROKEN);
      out = blob.slice(start, end, type); // 切り出すだけ（コピーしない）
    } else if (e.method === 8) {
      out = await inflateRaw(blob.slice(start, end), type);
      if (out.size !== e.size) throw new Error(`${e.name} を展開できませんでした（ZIPが壊れている可能性があります）`);
    } else {
      throw new Error(`${e.name} は対応していない圧縮方式（${e.method}）です。圧縮なしかふつうの圧縮（Deflate）のZIPにしてください`);
    }
    files.set(e.name, out);
  }
  return files;
}
