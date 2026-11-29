// ネットでよく見るテキストのTAB譜（下のような形）を読む。
//
//   e|-----0-----|-----------|
//   B|---1---1---|---3---3---|
//   G|-0-------0-|-2-------2-|
//   D|-----------|-----------|
//   A|-3---------|-----------|
//   E|-----------|-3---------|
//
// テキストTABにはリズムが書かれていないので、
// 「縦線（|）で区切られた1マス＝1小節」とみなし、小節の中の左右の位置から時間を決める
// （16分音符のマスにそろえる）。縦線がないときは、4文字＝1拍とみなす。
import { newNoteId } from '../audio/ids';
import type { Instrument, TabNote, Tuning } from '../types';
import { BASS5_STANDARD_TUNING, BASS_STANDARD_TUNING, STANDARD_TUNING } from '../types';
import type { ImportedScore } from './types';

export interface AsciiTabOptions {
  /** 楽器を決めておく（省略時は弦の数から推測：5本以下ならベース） */
  instrument?: Instrument;
  /** テンポ（省略時はテキストの「BPM 120」などから。なければ 100） */
  bpm?: number;
  /** 1小節の拍数（既定 4） */
  beatsPerBar?: number;
  /** 列の位置をそのまま時間にする（小節の頭の「-」を飾りとみなさない）。きちんと等間隔で書かれたTAB用 */
  strictColumns?: boolean;
}

const NOTE_PC: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };

/** 弦の数ごとの「ふつうのチューニング」 */
export function standardFor(n: number, instrument?: Instrument): Tuning {
  if (instrument === 'bass' || (!instrument && n <= 5)) {
    if (n === 5) return BASS5_STANDARD_TUNING.slice();
    if (n === 6) return [48, 43, 38, 33, 28, 23];
    return BASS_STANDARD_TUNING.slice(0, n).concat(Array(Math.max(0, n - 4)).fill(23)).slice(0, n);
  }
  if (n === 7) return [...STANDARD_TUNING, 35];
  if (n === 8) return [...STANDARD_TUNING, 35, 30];
  return STANDARD_TUNING.slice(0, n);
}

interface TabLine {
  label: string | null;
  content: string;
}

// 行頭の弦の名前（e / B / Eb / F# など）と区切り（| や :）
const LABEL_RE = /^\s*(?:([A-Ga-g])([#♯♭b]?)\s*)?(\|\||\||:|\[)?/;

/** TABの1行かどうか。ちがえば null */
export function parseTabLine(raw: string): TabLine | null {
  const line = raw.replace(/\t/g, '    ').replace(/[–—―−]/g, '-').trimEnd();
  const m = LABEL_RE.exec(line);
  if (!m) return null;
  let label: string | null = m[1] ? m[1] + (m[2] || '') : null;
  let content = line.slice(m[0].length);
  // 「b|」の b が弦の名前で、区切りがない「b---」などのときもある
  if (label && !m[3] && !/^[-0-9]/.test(content)) return null;
  // ラベルなしで行頭が「|」
  if (!label && !m[3] && !/^[-0-9|]/.test(content.trimStart())) return null;
  if (!label) content = content.trimStart();
  const nonSpace = content.replace(/\s/g, '');
  const dashes = (nonSpace.match(/-/g) || []).length;
  if (dashes < 4 || dashes / Math.max(1, nonSpace.length) < 0.4) return null;
  // TABに出てこない文字が多ければ文章とみなす
  const odd = nonSpace.replace(/[-0-9|hpbrstxXPHBRS/\\~()<>.=*^v[\]{}:]/g, '').length;
  if (odd > nonSpace.length * 0.15) return null;
  return { label, content };
}

/** 弦の名前から開放弦の音（MIDI）を決める。標準の高さにいちばん近いオクターブを選ぶ */
export function pitchFromLabel(label: string, near: number): number | null {
  const letter = NOTE_PC[label[0].toLowerCase()];
  if (letter === undefined) return null;
  const acc = label.slice(1);
  const pc = (letter + (acc === '#' || acc === '♯' ? 1 : acc === 'b' || acc === '♭' ? -1 : 0) + 12) % 12;
  let best = near;
  let bestD = 99;
  for (let p = near - 8; p <= near + 8; p++) {
    if (((p % 12) + 12) % 12 !== pc) continue;
    const d = Math.abs(p - near);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return bestD <= 6 ? best : null;
}

interface RawNote {
  string: number;
  fret: number;
  col: number;
}

function readMeta(text: string) {
  const bpm = /(?:bpm|tempo|テンポ|♩\s*=)\s*[:=]?\s*(\d{2,3})/i.exec(text) ?? /(\d{2,3})\s*bpm/i.exec(text);
  const capo = /(?:capo|カポ)\s*[:：]?\s*(\d{1,2})/i.exec(text);
  return { bpm: bpm ? +bpm[1] : null, capo: capo ? +capo[1] : 0 };
}

export function parseAsciiTab(text: string, opts: AsciiTabOptions = {}): ImportedScore {
  const warnings: string[] = [];
  const lines = text.split(/\r?\n/);
  // TABの行が続いているかたまり（1段）を集める
  const blocks: TabLine[][] = [];
  let cur: TabLine[] = [];
  const flush = () => {
    if (cur.length) blocks.push(cur);
    cur = [];
  };
  for (const raw of lines) {
    const t = parseTabLine(raw);
    if (t) cur.push(t);
    else flush();
  }
  flush();
  const usable = blocks.filter((b) => b.length >= 4 && b.length <= 8);
  if (!usable.length) {
    return { bpm: opts.bpm ?? 100, timeSig: [opts.beatsPerBar ?? 4, 4], tracks: [], warnings: ['TAB譜の行が見つかりませんでした（e|---3--- のような行が4〜8本並んでいる必要があります）'] };
  }
  if (usable.length < blocks.length) warnings.push(`TABとして読めない段が ${blocks.length - usable.length} 個ありました（飛ばしました）`);

  // いちばん多い弦の数に合わせる
  const counts = new Map<number, number>();
  for (const b of usable) counts.set(b.length, (counts.get(b.length) ?? 0) + 1);
  const nStrings = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
  const systems = usable.filter((b) => b.length === nStrings);
  if (systems.length < usable.length) warnings.push(`弦の数がちがう段（${nStrings}本以外）は飛ばしました`);

  const instrument: Instrument = opts.instrument ?? (nStrings <= 5 ? 'bass' : 'guitar');
  const std = standardFor(nStrings, instrument);
  // チューニング：最初の段の弦の名前から
  const tuning = std.map((p, i) => {
    const lab = systems[0][i].label;
    return lab ? (pitchFromLabel(lab, p) ?? p) : p;
  });
  const meta = readMeta(text);
  const bpm = opts.bpm ?? meta.bpm ?? 100;
  const capo = meta.capo;
  const bpb = opts.beatsPerBar ?? 4;
  const spb = 60 / bpm;

  type Ev = { beat: number; string: number; fret: number };
  const events: Ev[] = [];
  const barStarts: number[] = [];
  let beatCursor = 0;

  for (const sys of systems) {
    const width = Math.max(...sys.map((l) => l.content.length));
    const rows = sys.map((l) => l.content.padEnd(width, ' '));
    // 縦線の位置（半分以上の弦にある列）
    const bars: number[] = [];
    for (let c = 0; c < width; c++) {
      let k = 0;
      for (const r of rows) if (r[c] === '|') k++;
      if (k * 2 >= rows.length) bars.push(c);
    }
    // 音を拾う
    const raw: RawNote[] = [];
    rows.forEach((r, si) => {
      for (let c = 0; c < r.length; c++) {
        if (!/[0-9]/.test(r[c])) continue;
        let s = r[c];
        if (/[0-9]/.test(r[c + 1] ?? '') && +(r[c] + r[c + 1]) <= 30) s += r[c + 1];
        raw.push({ string: si + 1, fret: +s, col: c });
        c += s.length - 1;
      }
    });
    // 小節に分ける
    const edges = [-1, ...bars, width];
    const segs: [number, number][] = [];
    for (let i = 0; i + 1 < edges.length; i++) {
      const a = edges[i];
      const b = edges[i + 1];
      if (b - a - 1 >= 2) segs.push([a, b]);
    }
    for (const [a, b] of segs) {
      const inner = b - a - 1;
      const notes = raw.filter((n) => n.col > a && n.col < b);
      // 縦線がない段は、4文字＝1拍
      const beats = bars.length ? bpb : Math.max(1, Math.round(inner / 4));
      if (!bars.length && !notes.length) continue;
      barStarts.push(beatCursor);
      // 小節の頭の「-」1〜2文字は飾り（どの弦も最初の音の前に空けて書くことが多い）
      const first = notes.length ? Math.min(...notes.map((n) => n.col)) - a - 1 : 0;
      const lead = !opts.strictColumns && bars.length && first > 0 && first <= 2 ? first : 0;
      const eff = Math.max(1, inner - lead);
      for (const n of notes) {
        const pos = (n.col - a - 1 - lead) / eff; // 0〜1
        const beat = Math.min(beats - 0.25, Math.round(pos * beats * 4) / 4);
        events.push({ beat: beatCursor + beat, string: n.string, fret: n.fret });
      }
      beatCursor += beats;
    }
  }
  if (!events.length) warnings.push('TABの行はありましたが、数字（フレット）が見つかりませんでした');

  // 長さ：次の音が始まるまで（最長1小節）
  events.sort((x, y) => x.beat - y.beat || x.string - y.string);
  const starts = [...new Set(events.map((e) => e.beat))];
  const nextStart = new Map<number, number>();
  starts.forEach((s, i) => nextStart.set(s, starts[i + 1] ?? s + 1));
  const notes: TabNote[] = events.map((e) => {
    const durBeats = Math.min(bpb, Math.max(0.25, (nextStart.get(e.beat) ?? e.beat + 1) - e.beat));
    return {
      id: newNoteId('t'),
      pitch: tuning[e.string - 1] + capo + e.fret,
      start: e.beat * spb,
      duration: durBeats * spb,
      velocity: 0.8,
      string: e.string,
      fret: e.fret,
    };
  });
  return {
    bpm,
    timeSig: [bpb, 4],
    tracks: [{ name: instrument === 'bass' ? 'ベース' : 'ギター', instrument, tuning, capo, notes }],
    warnings,
  };
}

/** テキストがTAB譜っぽいか（貼り付け欄の判定などに） */
export function looksLikeAsciiTab(text: string): boolean {
  let run = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (parseTabLine(raw)) {
      run++;
      if (run >= 4) return true;
    } else run = 0;
  }
  return false;
}
