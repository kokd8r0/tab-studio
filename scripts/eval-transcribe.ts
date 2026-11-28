/// <reference types="node" />
// 音符検出の精度をはかるスクリプト（開発用。アプリ本体には入らない）。
//
//   npx vite-node scripts/eval-transcribe.ts            … 全クリップ × 主な設定の表
//   npx vite-node scripts/eval-transcribe.ts --grid     … 設定の組み合わせを総当たり（平均F1順）
//   npx vite-node scripts/eval-transcribe.ts --dump clip_arp   … 既定設定での「余分な音・見逃し」を詳しく表示
//   npx vite-node scripts/eval-transcribe.ts --fresh    … キャッシュを使わずAIを回し直す
//   npx vite-node scripts/eval-transcribe.ts --param harmonicAmpRatio=0.6   … ゴースト判定のしきい値を試す
//
// ・WAV（16/24/32bit PCM・32bit float）を読み → モノラル → 22050Hz（2:1 なら FIR で間引き）
// ・AI（Basic Pitch, CPU）は各クリップ1回だけ回し、確率の表を /home/claude/work/raw.json に保存して使い回す
// ・正解（clip.json の events: {t, midi}）と「発音時刻 ±50ms かつ 音程が完全一致」で1対1に対応づけ、
//   適合率 P（出した音のうち正しい割合）・再現率 R（正解のうち見つけた割合）・F1 を出す
import fs from 'node:fs';
import path from 'node:path';
import { analyzeRaw, notesFromRaw, DEFAULT_NOTE_SETTINGS, type TranscribeRunOptions } from '../src/core/audio/transcribe';
import { resampleLinear } from '../src/core/audio/decode';
import { scoreConfidence, noteConfidence, getFeatures, CONFIDENCE_REVIEW_THRESHOLD } from '../src/core/audio/confidence';
import { extractNoteFrames, frameToTime, type RawOutput } from '../src/core/audio/postprocess';
import { removeGhostNotes, GHOST_PARAMS } from '../src/core/audio/ghosts';
import type { NoteEvent } from '../src/core/types';

const WORK = '/home/claude/work';
const CLIPS = ['test_guitar', 'clip_mono', 'clip_repeat', 'clip_legato', 'clip_arp'];
const CACHE = path.join(WORK, 'raw.json');
const TOL = 0.05;

// ---------------------------------------------------------------------------
// WAV 読み込み
// ---------------------------------------------------------------------------
function readWav(file: string): { sr: number; mono: Float32Array } {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('WAVではありません: ' + file);
  let p = 12;
  let fmt: { format: number; ch: number; sr: number; bits: number } | null = null;
  let data: Buffer | null = null;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    const body = b.subarray(p + 8, p + 8 + size);
    if (id === 'fmt ') {
      let format = body.readUInt16LE(0);
      if (format === 0xfffe) format = body.readUInt16LE(24); // WAVE_FORMAT_EXTENSIBLE
      fmt = { format, ch: body.readUInt16LE(2), sr: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    } else if (id === 'data') data = body;
    p += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('fmt/data がありません');
  const bytes = fmt.bits / 8;
  const n = Math.floor(data.length / (bytes * fmt.ch));
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < fmt.ch; c++) {
      const o = (i * fmt.ch + c) * bytes;
      if (fmt.format === 3) s += bytes === 4 ? data.readFloatLE(o) : data.readDoubleLE(o);
      else if (fmt.bits === 16) s += data.readInt16LE(o) / 32768;
      else if (fmt.bits === 24) s += data.readIntLE(o, 3) / 8388608;
      else if (fmt.bits === 32) s += data.readInt32LE(o) / 2147483648;
      else if (fmt.bits === 8) s += (data.readUInt8(o) - 128) / 128;
    }
    mono[i] = s / fmt.ch;
  }
  return { sr: fmt.sr, mono };
}

/** 44100 → 22050 はローパス FIR（窓付き sinc）をかけてから1つおきに拾う。それ以外は decode.ts の簡易変換 */
function to22050(x: Float32Array, sr: number): Float32Array {
  if (sr === 22050) return x;
  if (sr !== 44100) return resampleLinear(x, sr, 22050);
  const taps = 95;
  const fc = 0.45 / 2; // 出力ナイキストの 90%（入力サンプル基準の周波数）
  const h = new Float64Array(taps);
  const M = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const k = i - M;
    const sinc = k === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * k) / (Math.PI * k);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  const out = new Float32Array(Math.floor(x.length / 2));
  for (let j = 0; j < out.length; j++) {
    const c = 2 * j;
    let acc = 0;
    for (let i = 0; i < taps; i++) {
      const idx = c + i - M;
      if (idx >= 0 && idx < x.length) acc += h[i] * x[idx];
    }
    out[j] = acc / sum;
  }
  return out;
}

// ---------------------------------------------------------------------------
// AIの出力をキャッシュ
// ---------------------------------------------------------------------------
type Cache = Record<string, { key: string; raw: RawOutput }>;

async function getRaw(name: string, fresh: boolean): Promise<RawOutput> {
  const wav = path.join(WORK, name + '.wav');
  const st = fs.statSync(wav);
  const key = `${st.size}-${Math.round(st.mtimeMs)}`;
  const cache: Cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {};
  if (!fresh && cache[name]?.key === key) return cache[name].raw;
  const { sr, mono } = readWav(wav);
  const x = to22050(mono, sr);
  const t0 = Date.now();
  const raw = await analyzeRaw(x, { backend: 'cpu' });
  console.error(`[AI] ${name}: ${(x.length / 22050).toFixed(1)} 秒の音 → ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
  cache[name] = { key, raw };
  fs.writeFileSync(CACHE, JSON.stringify(cache));
  return raw;
}

// ---------------------------------------------------------------------------
// 採点
// ---------------------------------------------------------------------------
interface Truth {
  t: number;
  midi: number;
}
interface Score {
  tp: number;
  fp: number;
  fn: number;
  p: number;
  r: number;
  f1: number;
  fpNotes: NoteEvent[];
  fnTruth: Truth[];
}

function score(notes: NoteEvent[], truth: Truth[]): Score {
  // 「音程が同じ & ずれ 50ms 以内」の組を、ずれが小さい順に1対1で確定していく
  const pairs: [number, number, number][] = [];
  notes.forEach((n, i) =>
    truth.forEach((g, j) => {
      const d = Math.abs(n.start - g.t);
      if (n.pitch === g.midi && d <= TOL) pairs.push([d, i, j]);
    }),
  );
  pairs.sort((a, b) => a[0] - b[0]);
  const usedN = new Set<number>();
  const usedT = new Set<number>();
  for (const [, i, j] of pairs) {
    if (usedN.has(i) || usedT.has(j)) continue;
    usedN.add(i);
    usedT.add(j);
  }
  const tp = usedN.size;
  const fp = notes.length - tp;
  const fn = truth.length - tp;
  const p = notes.length ? tp / notes.length : 1;
  const r = truth.length ? tp / truth.length : 1;
  return {
    tp,
    fp,
    fn,
    p,
    r,
    f1: p + r ? (2 * p * r) / (p + r) : 0,
    fpNotes: notes.filter((_, i) => !usedN.has(i)),
    fnTruth: truth.filter((_, j) => !usedT.has(j)),
  };
}

// ---------------------------------------------------------------------------
// 比べる設定
// ---------------------------------------------------------------------------
const NAMED: [string, TranscribeRunOptions][] = [
  ['旧既定 (infer+melodia)', { inferOnsets: true, melodiaTrick: true, removeGhosts: false }],
  ['infer なし', { inferOnsets: false, melodiaTrick: true, removeGhosts: false }],
  ['melodia なし', { inferOnsets: true, melodiaTrick: false, removeGhosts: false }],
  ['両方なし', { inferOnsets: false, melodiaTrick: false, removeGhosts: false }],
  ['旧既定 + ghost', { inferOnsets: true, melodiaTrick: true, removeGhosts: true }],
  ['infer なし + ghost', { inferOnsets: false, melodiaTrick: true, removeGhosts: true }],
  ['両方なし + ghost', { inferOnsets: false, melodiaTrick: false, removeGhosts: true }],
  ['新既定', {}],
];

const pct = (x: number) => (x * 100).toFixed(0).padStart(3);

async function main() {
  const args = process.argv.slice(2);
  const fresh = args.includes('--fresh');
  // --param harmonicAmpRatio=0.6 のようにゴースト判定のしきい値を試しに変えられる
  args.forEach((a, i) => {
    if (a !== '--param') return;
    const [k, v] = args[i + 1].split('=');
    if (!(k in GHOST_PARAMS)) throw new Error('GHOST_PARAMS に無い名前: ' + k);
    (GHOST_PARAMS as Record<string, number>)[k] = Number(v);
    console.log(`GHOST_PARAMS.${k} = ${v}`);
  });
  const data: { name: string; raw: RawOutput; truth: Truth[] }[] = [];
  for (const name of CLIPS) {
    const truth = (JSON.parse(fs.readFileSync(path.join(WORK, name + '.json'), 'utf8')).events as Truth[]).slice();
    data.push({ name, raw: await getRaw(name, fresh), truth });
  }
  console.log('既定値（DEFAULT_NOTE_SETTINGS）:', JSON.stringify(DEFAULT_NOTE_SETTINGS));

  const dumpIdx = args.indexOf('--dump');
  if (dumpIdx >= 0) {
    const clip = args[dumpIdx + 1];
    const vname = args[dumpIdx + 2];
    const opts = (NAMED.find(([n]) => n === vname) ?? NAMED[NAMED.length - 1])[1];
    for (const d of data.filter((x) => !clip || x.name === clip)) {
      const notes = notesFromRaw(d.raw, opts);
      const conf = scoreConfidence(notes);
      const s = score(notes, d.truth);
      console.log(`\n== ${d.name}  P=${pct(s.p)} R=${pct(s.r)}  余分 ${s.fp} / 見逃し ${s.fn}`);
      const fpIds = new Set(s.fpNotes.map((n) => n.id));
      for (const n of notes) {
        console.log(
          `${fpIds.has(n.id) ? '×余分' : '  ok '} p=${n.pitch} t=${n.start.toFixed(3)} d=${n.duration.toFixed(3)} v=${n.velocity.toFixed(2)} conf=${(conf.get(n.id) ?? 0).toFixed(2)} ${featStr(n.id)}`,
        );
      }
      for (const g of s.fnTruth) console.log(`  ○見逃し p=${g.midi} t=${g.t.toFixed(3)}`);
      // ゴースト除去で消えた音（本物を消していないか確認用）
      const st = { ...DEFAULT_NOTE_SETTINGS, ...opts };
      const fnotes = extractNoteFrames(d.raw.frames, d.raw.onsets, {
        onsetThresh: st.onsetThreshold,
        frameThresh: st.frameThreshold,
        minNoteLen: Math.max(1, Math.floor((st.minNoteMs / 1000) * 86)),
        inferOnsets: st.inferOnsets,
        melodiaTrick: st.melodiaTrick,
        energyTolerance: st.energyTolerance,
      }).filter((n) => n.pitchMidi >= 40 && n.pitchMidi <= 86);
      removeGhostNotes(fnotes, d.raw, {
        frameThresh: st.frameThreshold,
        onRemove: (n, reason, by) => {
          const t = frameToTime(n.startFrame);
          const real = d.truth.some((g) => g.midi === n.pitchMidi && Math.abs(g.t - t) <= TOL);
          console.log(
            `  [ghost:${reason}] ${real ? '★本物?' : '      '} p=${n.pitchMidi} t=${t.toFixed(3)} v=${n.amplitude.toFixed(2)} on=${n.onsetPeak.toFixed(2)}` +
              (by ? `  ← p=${by.pitchMidi} t=${frameToTime(by.startFrame).toFixed(3)} v=${by.amplitude.toFixed(2)} on=${by.onsetPeak.toFixed(2)}` : ''),
          );
        },
      });
    }
    return;
  }

  let variants = NAMED;
  if (args.includes('--grid')) {
    variants = [];
    for (const inferOnsets of [true, false])
      for (const melodiaTrick of [true, false])
        for (const removeGhosts of [false, true])
          for (const onsetThreshold of [0.4, 0.5, 0.6])
            for (const energyTolerance of [6, 11])
              variants.push([
                `inf=${+inferOnsets} mel=${+melodiaTrick} gh=${+removeGhosts} on=${onsetThreshold} tol=${energyTolerance}`,
                { inferOnsets, melodiaTrick, removeGhosts, onsetThreshold, energyTolerance },
              ]);
  }

  const rows: { name: string; scores: Score[]; meanF1: number; minR: number }[] = [];
  for (const [vname, opts] of variants) {
    const scores = data.map((d) => score(notesFromRaw(d.raw, opts), d.truth));
    rows.push({
      name: vname,
      scores,
      meanF1: scores.reduce((a, s) => a + s.f1, 0) / scores.length,
      minR: Math.min(...scores.map((s) => s.r)),
    });
  }
  if (args.includes('--grid')) rows.sort((a, b) => b.meanF1 - a.meanF1);

  const head = ['設定'.padEnd(24), ...data.map((d) => `${d.name} (${d.truth.length}音) P/R/F1 余分`.padEnd(30)), '平均F1'];
  console.log('\n' + head.join(' | '));
  for (const r of rows) {
    const cells = r.scores.map((s) => `${pct(s.p)}/${pct(s.r)}/${pct(s.f1)}  ${String(s.fp).padStart(2)}`.padEnd(30));
    console.log([r.name.padEnd(24), ...cells, pct(r.meanF1)].join(' | '));
  }
  if (!args.includes('--grid')) confidenceReport(data);
}

/** 確からしさ（scoreConfidence）が「余分な音」と「正しい音」をどれくらい分けられるか */
function confidenceReport(data: { name: string; raw: RawOutput; truth: Truth[] }[]) {
  console.log('\n確からしさ（新既定の結果に対して）: 「要確認」(< しきい値) になった割合  余分な音 / 正しい音   と AUC');
  const all: { c: number; c1: number; ok: boolean }[] = [];
  for (const d of data) {
    const notes = notesFromRaw(d.raw, {});
    const conf = scoreConfidence(notes);
    const s = score(notes, d.truth);
    const fp = new Set(s.fpNotes.map((n) => n.id));
    const items = notes.map((n) => {
      const it = { c: conf.get(n.id)!, c1: noteConfidence(n), ok: !fp.has(n.id) };
      velOf.set(it, n.velocity);
      return it;
    });
    all.push(...items);
    console.log(`  ${d.name.padEnd(12)} ${confLine(items)}`);
  }
  console.log(`  ${'全部'.padEnd(12)} ${confLine(all)}`);
  for (const th of [0.3, 0.35, 0.4, 0.45, 0.5]) {
    const fpN = all.filter((x) => !x.ok);
    const tpN = all.filter((x) => x.ok);
    console.log(
      `    しきい値 ${th.toFixed(2)}: 余分な音の ${pct(fpN.filter((x) => x.c < th).length / fpN.length)}% / 正しい音の ${pct(tpN.filter((x) => x.c < th).length / tpN.length)}% が要確認` +
        `（velocity だけだと ${pct(fpN.filter((x) => vOf(x) < th).length / fpN.length)}% / ${pct(tpN.filter((x) => vOf(x) < th).length / tpN.length)}%）`,
    );
  }
}
const velOf = new WeakMap<object, number>();
const vOf = (x: object) => velOf.get(x) ?? 1;
function auc(items: { c: number; ok: boolean }[], key: (x: { c: number; ok: boolean }) => number): number {
  const pos = items.filter((x) => x.ok).map(key);
  const neg = items.filter((x) => !x.ok).map(key);
  let w = 0;
  for (const p of pos) for (const q of neg) w += p > q ? 1 : p === q ? 0.5 : 0;
  return pos.length && neg.length ? w / (pos.length * neg.length) : NaN;
}
function confLine(items: { c: number; c1: number; ok: boolean }[]): string {
  const th = CONFIDENCE_REVIEW_THRESHOLD;
  const fpN = items.filter((x) => !x.ok);
  const tpN = items.filter((x) => x.ok);
  return (
    `要確認: 余分 ${fpN.filter((x) => x.c < th).length}/${fpN.length}  正しい ${tpN.filter((x) => x.c < th).length}/${tpN.length}` +
    `   AUC scoreConfidence=${auc(items, (x) => x.c).toFixed(2)}  velocity=${auc(items, (x) => vOf(x)).toFixed(2)}`
  );
}

function featStr(id: string): string {
  const f = getFeatures(id);
  return f ? `onset=${f.onsetPeak.toFixed(2)} src=${f.source}` : '';
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
