// ZIP を作る（圧縮なし＝STORED）。
// claude.ai の中では WAV や MusicXML をそのまま保存できないので、ZIP に包んで保存するのに使う。
// iPhone のファイルアプリでは、ZIP をタップすると中身が出てくる。

let table: Uint32Array | null = null;
/** ファイルが壊れていないかを確かめるための数（CRC-32） */
export function crc32(b: Uint8Array, crc = 0): number {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntryIn {
  name: string;
  data: Blob | Uint8Array | string;
}

const enc = new TextEncoder();

/** 中身のファイルを並べた ZIP（Blob）を作る。大きいファイルは Blob のままつなぐのでコピーが少ない */
export async function makeStoredZip(entries: ZipEntryIn[]): Promise<Blob> {
  const parts: BlobPart[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const e of entries) {
    const name = enc.encode(e.name);
    const blob = typeof e.data === 'string' ? new Blob([e.data]) : e.data instanceof Blob ? e.data : new Blob([e.data.slice()]);
    const size = blob.size;
    if (size >= 0xffffffff || offset >= 0xffffffff) throw new Error('ファイルが大きすぎて ZIP にできません');
    // CRC は 8MB ずつ読みながら計算する
    let crc = 0;
    for (let p = 0; p < size; p += 8 << 20) crc = crc32(new Uint8Array(await blob.slice(p, p + (8 << 20)).arrayBuffer()), crc);
    const loc = new Uint8Array(30 + name.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // 名前は UTF-8
    lv.setUint16(8, 0, true); // STORED
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    loc.set(name, 30);
    const cen = new Uint8Array(46 + name.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    cen.set(name, 46);
    parts.push(loc, blob);
    central.push(cen);
    offset += loc.length + size;
  }
  const cenSize = central.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cenSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end] as BlobPart[], { type: 'application/zip' });
}
