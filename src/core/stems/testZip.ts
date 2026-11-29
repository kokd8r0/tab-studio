// テスト専用：小さな ZIP を作る道具（アプリ本体では使わない）。
// zip.test.ts / manifest.test.ts から使う。

export interface TestEntry {
  /** 名前（文字列なら UTF-8 で書く）。バイト列を渡すとそのまま書く（Shift_JIS のテスト用） */
  name: string | Uint8Array;
  data: Uint8Array | string;
  /** 0 = STORED（圧縮なし）、8 = DEFLATE */
  method?: 0 | 8;
  /** UTF-8 の印（フラグ11ビット目）を付けるか。文字列の名前ならふつうは true */
  utf8Flag?: boolean;
  /** ほかのフラグ（1 = 暗号化 など） */
  extraFlags?: number;
  /** 目次の大きさを 0xFFFFFFFF にして ZIP64 のふりをする */
  fakeZip64?: boolean;
}

const enc = new TextEncoder();

let crcTable: Uint32Array | null = null;
export function crc32(b: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('deflate-raw');
  const out = await new Response(new Blob([data.slice()]).stream().pipeThrough(cs)).arrayBuffer();
  return new Uint8Array(out);
}

/** ZIP を作る（テスト用。ZIP64・データ記述子などは使わない、いちばん単純な形） */
export async function makeZip(entries: TestEntry[], comment = ''): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  const cen: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = typeof e.name === 'string' ? enc.encode(e.name) : e.name;
    const raw = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    const method = e.method ?? 0;
    const body = method === 8 ? await deflateRaw(raw) : raw;
    const flags = ((e.utf8Flag ?? typeof e.name === 'string') ? 0x0800 : 0) | (e.extraFlags ?? 0);
    const crc = crc32(raw);

    const loc = new Uint8Array(30 + name.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, name.length, true);
    loc.set(name, 30);

    const c = new Uint8Array(46 + name.length);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, e.fakeZip64 ? 0xffffffff : body.length, true);
    cv.setUint32(24, e.fakeZip64 ? 0xffffffff : raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    c.set(name, 46);

    parts.push(loc, body);
    cen.push(c);
    offset += loc.length + body.length;
  }
  const cenSize = cen.reduce((s, c) => s + c.length, 0);
  const com = enc.encode(comment);
  const eocd = new Uint8Array(22 + com.length);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cenSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, com.length, true);
  eocd.set(com, 22);

  const all = [...parts, ...cen, eocd];
  const out = new Uint8Array(all.reduce((s, a) => s + a.length, 0));
  let p = 0;
  for (const a of all) {
    out.set(a, p);
    p += a.length;
  }
  return out;
}

/** 中身が決まった長さのダミー WAV（中身はテストでは見ないので、ヘッダーらしきものだけ） */
export function fakeWav(bytes = 64): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(bytes);
  b.set(enc.encode('RIFF'), 0);
  b.set(enc.encode('WAVE'), 8);
  for (let i = 12; i < bytes; i++) b[i] = i & 0xff;
  return b;
}
