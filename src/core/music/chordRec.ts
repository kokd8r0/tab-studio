// 音源からコード進行を当てる（コード譜を作る）。
//
// 1音ずつ拾うのではなく、拍ごとに「12の音名（C〜B）がどれくらい鳴っているか」（クロマ）を見て、
// コードの形（テンプレート）にいちばん近いものを選ぶ。1音拾い損ねても全体の響きで決まるので崩れにくい。
// さらに「コードは急にころころ変わらない」「小節の頭で変わりやすい」「曲の調に合うコードが多い」を使って、
// 拍の並び全体でいちばん自然な進行を選ぶ（ビタビ法）。
// 低い音（ベース）のクロマも別に取って、ルートの判定とオンコード（C/E など）に使う。

import { pcName } from './noteNames';

// ---------------- FFT ----------------
function fftInPlace(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

export interface ChromaFrames {
  /** 1フレームの秒数 */
  hop: number;
  /** フレーム k が表す時刻は k × hop + center（窓の真ん中） */
  center: number;
  /** 中〜高い音のクロマ（フレーム × 12） */
  treble: Float32Array[];
  /** 低い音（ベース）のクロマ */
  bass: Float32Array[];
  /** フレームの音の大きさ（無音の判定用） */
  energy: Float32Array;
}

/** クロマを計算する。bassSamples を渡すと、ベースのクロマはそちらから取る（パート分けしたベース） */
export function computeChroma(samples: Float32Array, sr: number, bassSamples?: Float32Array): ChromaFrames {
  const N = sr > 30000 ? 16384 : 8192;
  const hopN = N / 4;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  // 周波数ビン → 音名と重み（半音の中心に近いほど重い）
  const map = (lo: number, hi: number) => {
    const out: { bin: number; pc: number; w: number }[] = [];
    for (let b = 1; b < N / 2; b++) {
      const f = (b * sr) / N;
      if (f < lo || f > hi) continue;
      const midi = 69 + 12 * Math.log2(f / 440);
      const near = Math.round(midi);
      const dev = midi - near;
      const w = Math.exp(-(dev * dev) / (2 * 0.18 * 0.18));
      if (w < 0.05) continue;
      out.push({ bin: b, pc: ((near % 12) + 12) % 12, w });
    }
    return out;
  };
  const trebleMap = map(110, 2100);
  const bassMap = map(36, 200);
  const frames = Math.max(0, Math.floor((samples.length - N) / hopN) + 1);
  const treble: Float32Array[] = [];
  const bass: Float32Array[] = [];
  const energy = new Float32Array(frames);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const mags = (src: Float32Array, off: number) => {
    for (let i = 0; i < N; i++) {
      re[i] = (src[off + i] ?? 0) * win[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    const m = new Float64Array(N / 2);
    for (let b = 0; b < N / 2; b++) m[b] = Math.sqrt(re[b] * re[b] + im[b] * im[b]);
    return m;
  };
  for (let f = 0; f < frames; f++) {
    const off = f * hopN;
    const m = mags(samples, off);
    let e = 0;
    for (let b = 1; b < N / 2; b++) e += m[b] * m[b];
    energy[f] = Math.sqrt(e / N);
    const t = new Float32Array(12);
    for (const { bin, pc, w } of trebleMap) t[pc] += m[bin] * w;
    treble.push(t);
    const mb = bassSamples ? mags(bassSamples, off) : m;
    const bs = new Float32Array(12);
    for (const { bin, pc, w } of bassMap) bs[pc] += mb[bin] * mb[bin] * w;
    bass.push(bs);
  }
  return { hop: hopN / sr, center: N / 2 / sr, treble, bass, energy };
}

// ---------------- 拍の見当（テンポがわからないとき） ----------------

/** 音の出だしの強さ（スペクトルの増え方）から、テンポと1拍目の位置を見当づける */
export function estimateBeatGrid(samples: Float32Array, sr: number): { bpm: number; offset: number } {
  const N = 1024;
  const hop = 512;
  const frames = Math.max(0, Math.floor((samples.length - N) / hop));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  let prev = new Float64Array(N / 2);
  const flux = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < N; i++) {
      re[i] = samples[f * hop + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
      im[i] = 0;
    }
    fftInPlace(re, im);
    const cur = new Float64Array(N / 2);
    let s = 0;
    for (let b = 1; b < N / 2; b++) {
      cur[b] = Math.log1p(Math.sqrt(re[b] * re[b] + im[b] * im[b]) * 20);
      const d = cur[b] - prev[b];
      if (d > 0) s += d;
    }
    flux[f] = s;
    prev = cur;
  }
  // 平均を引いて、出だしだけ残す
  const w = 16;
  const on = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let m = 0;
    let n = 0;
    for (let k = Math.max(0, f - w); k <= Math.min(frames - 1, f + w); k++) {
      m += flux[k];
      n++;
    }
    on[f] = Math.max(0, flux[f] - m / n);
  }
  const fps = sr / hop;
  let bestBpm = 120;
  let best = -Infinity;
  for (let bpm = 60; bpm <= 190; bpm += 0.5) {
    const lag = (60 / bpm) * fps;
    let s = 0;
    for (let f = 0; f + 2 * lag < frames; f++) {
      const a = Math.floor(f + lag);
      const b = Math.floor(f + 2 * lag);
      s += on[f] * (on[a] + 0.5 * on[b]);
    }
    // 速すぎ・遅すぎは少し割り引く（120前後を好む）
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    s *= prior;
    if (s > best) {
      best = s;
      bestBpm = bpm;
    }
  }
  const per = (60 / bestBpm) * fps;
  let bestPh = 0;
  let bestS = -Infinity;
  for (let ph = 0; ph < per; ph += 0.5) {
    let s = 0;
    for (let t = ph; t < frames; t += per) s += on[Math.round(t)] ?? 0;
    if (s > bestS) {
      bestS = s;
      bestPh = ph;
    }
  }
  return { bpm: bestBpm, offset: (bestPh * hop + N / 2) / sr };
}

// ---------------- コードの形 ----------------

export const QUALITIES: { q: string; iv: number[]; prior: number }[] = [
  { q: '', iv: [0, 4, 7], prior: 0 },
  { q: 'm', iv: [0, 3, 7], prior: 0 },
  { q: '7', iv: [0, 4, 7, 10], prior: -0.05 },
  { q: 'm7', iv: [0, 3, 7, 10], prior: -0.05 },
  { q: 'maj7', iv: [0, 4, 7, 11], prior: -0.07 },
  { q: 'sus4', iv: [0, 5, 7], prior: -0.08 },
  { q: 'dim', iv: [0, 3, 6], prior: -0.1 },
];

export interface ChordSym {
  root: number;
  q: string;
  /** ベースの音（ルートとちがうときだけ） */
  bass?: number;
}

export type Spelling = 'flat' | 'sharp' | 'mixed';
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function noteNameIn(pc: number, sp: Spelling): string {
  return sp === 'flat' ? FLAT_NAMES[pc] : sp === 'sharp' ? SHARP_NAMES[pc] : pcName(pc);
}

/** 調に合わせて、シャープ・フラットを選んで名前にする */
export function chordLabel(c: ChordSym | null, sp: Spelling | boolean = 'mixed'): string {
  if (!c) return 'N.C.';
  const spell: Spelling = sp === true ? 'flat' : sp === false ? 'sharp' : sp;
  const nm = (pc: number) => noteNameIn(pc, spell);
  return nm(c.root) + c.q + (c.bass !== undefined && c.bass !== c.root ? '/' + nm(c.bass) : '');
}

function templates() {
  const out: { root: number; q: string; prior: number; t: Float32Array; iv: number[] }[] = [];
  for (const { q, iv, prior } of QUALITIES) {
    for (let r = 0; r < 12; r++) {
      // 楽器の音には倍音（オクターブ上・5度上・3度上…）があるので、テンプレートにも入れておく
      // （入れないと、ドミソの「ミ」の倍音のシで Cmaj7 とまちがえる）
      const t = new Float32Array(12);
      const HARM = [0, 12, 19, 24, 28, 31];
      iv.forEach((x, k) => {
        const w0 = k === 0 ? 1.15 : k === 3 ? 0.8 : 1;
        HARM.forEach((h, n) => (t[(r + x + h) % 12] += w0 * 0.6 ** n));
      });
      out.push({ root: r, q, prior, t: normalize(t), iv });
    }
  }
  return out;
}

function normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return v.map((x) => x / s) as Float32Array;
}

const KEY_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KEY_MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** 曲の調（Krumhansl のプロフィールとの相関） */
export function estimateKey(chroma: Float32Array): { tonic: number; minor: boolean } {
  let best = { tonic: 0, minor: false, r: -Infinity };
  const corr = (a: number[], b: Float32Array, rot: number) => {
    const ma = a.reduce((x, y) => x + y) / 12;
    const mb = b.reduce((x, y) => x + y) / 12;
    let n = 0;
    let da = 0;
    let db = 0;
    for (let i = 0; i < 12; i++) {
      const x = a[(i - rot + 12) % 12] - ma;
      const y = b[i] - mb;
      n += x * y;
      da += x * x;
      db += y * y;
    }
    return n / Math.sqrt(da * db || 1);
  };
  for (let r = 0; r < 12; r++) {
    const a = corr(KEY_MAJ, chroma, r);
    if (a > best.r) best = { tonic: r, minor: false, r: a };
    const b = corr(KEY_MIN, chroma, r);
    if (b > best.r) best = { tonic: r, minor: true, r: b };
  }
  return { tonic: best.tonic, minor: best.minor };
}

/** その調でふつうの書き方（♭系・#系・C/Amはまぜる） */
export function spellingFor(key: { tonic: number; minor: boolean }): Spelling {
  const major = key.minor ? (key.tonic + 3) % 12 : key.tonic;
  if ([5, 10, 3, 8, 1].includes(major)) return 'flat';
  if ([7, 2, 9, 4, 11, 6].includes(major)) return 'sharp';
  return 'mixed';
}

/** 調の中のコード（ダイアトニック）か */
function diatonic(root: number, q: string, key: { tonic: number; minor: boolean }): boolean {
  const major = key.minor ? (key.tonic + 3) % 12 : key.tonic;
  const deg = (root - major + 12) % 12;
  const minorish = q === 'm' || q === 'm7';
  const majorish = q === '' || q === '7' || q === 'maj7';
  if ([0, 5, 7].includes(deg)) return majorish || q === 'sus4';
  if ([2, 4, 9].includes(deg)) return minorish;
  if (deg === 11) return q === 'dim' || q === 'm7';
  return false;
}

export interface ChordChartSpan {
  start: number;
  end: number;
  name: string;
  chord: ChordSym | null;
  /** 0〜1。低いと自信がない */
  conf: number;
  /** ほかの候補（名前） */
  alts: string[];
}

export interface RecognizeOptions {
  bpm: number;
  offset: number;
  beatsPerBar: number;
  /** 範囲（秒）。省略で全体 */
  start?: number;
  end?: number;
  /** 小節の頭（1拍目）の位置を、コードが変わりやすい拍に合わせて選び直す（テンポを音源から見当づけたとき） */
  adjustDownbeat?: boolean;
}

export interface ChordResult {
  spans: ChordChartSpan[];
  key: { tonic: number; minor: boolean };
  keyName: string;
  /** 使った1拍目の位置（adjustDownbeat で選び直したときは変わる） */
  offset: number;
}

/** クロマから、拍ごとのコードを決めて区間にまとめる */
export function recognizeChords(ch: ChromaFrames, opts: RecognizeOptions): ChordResult {
  if (opts.adjustDownbeat && opts.beatsPerBar > 1) {
    // 小節の区切りを気にせずに一度決めて、コードが変わった拍の位置を数える。
    // いちばん変わりやすい位置（次にその半小節後）を1拍目にする。
    const flat = recognizeChords(ch, { ...opts, adjustDownbeat: false, beatsPerBar: 1 });
    const beat = 60 / opts.bpm;
    const bpb = opts.beatsPerBar;
    const count = new Array(bpb).fill(0);
    for (const sp of flat.spans.slice(1)) {
      const k = Math.round((sp.start - opts.offset) / beat);
      count[((k % bpb) + bpb) % bpb]++;
    }
    let best = 0;
    let bestV = -1;
    for (let k = 0; k < bpb; k++) {
      const v = count[k] + (bpb % 2 === 0 ? 0.5 * count[(k + bpb / 2) % bpb] : 0);
      if (v > bestV) {
        bestV = v;
        best = k;
      }
    }
    const offset = opts.offset + best * beat;
    return recognizeChords(ch, { ...opts, adjustDownbeat: false, offset: offset - Math.floor(offset / (beat * bpb)) * beat * bpb });
  }
  const T = ch.treble.length;
  const dur = T * ch.hop;
  const beat = 60 / opts.bpm;
  const start = Math.max(0, opts.start ?? 0);
  const end = Math.min(dur + ch.hop * 2, opts.end ?? dur + ch.hop * 2);
  // 拍の境目（1拍目の位置から前後に）
  const firstK = Math.ceil((start - opts.offset) / beat - 1e-6);
  const beats: { t0: number; t1: number; k: number }[] = [];
  for (let k = firstK; opts.offset + k * beat < end; k++) {
    const t0 = Math.max(start, opts.offset + k * beat);
    const t1 = Math.min(end, opts.offset + (k + 1) * beat);
    if (t1 - t0 > beat * 0.25) beats.push({ t0, t1, k });
  }
  // 最初の拍より前の部分も拾う
  if (beats.length && beats[0].t0 > start + beat * 0.25) beats.unshift({ t0: start, t1: beats[0].t0, k: firstK - 1 });
  const B = beats.length;
  if (!B) return { spans: [], key: { tonic: 0, minor: false }, keyName: 'C', offset: opts.offset };

  // 拍ごとのクロマ（中心寄りのフレームを重く）
  const maxE = Math.max(1e-9, ...ch.energy);
  const bt: Float32Array[] = [];
  const bb: Float32Array[] = [];
  const be: number[] = [];
  const total = new Float32Array(12);
  for (const { t0, t1 } of beats) {
    const f0 = Math.max(0, Math.floor((t0 - ch.center) / ch.hop));
    const f1 = Math.min(T - 1, Math.max(f0, Math.ceil((t1 - ch.center) / ch.hop) - 1));
    const t = new Float32Array(12);
    const b = new Float32Array(12);
    let e = 0;
    let n = 0;
    for (let f = f0; f <= f1; f++) {
      for (let i = 0; i < 12; i++) {
        t[i] += ch.treble[f]?.[i] ?? 0;
        b[i] += ch.bass[f]?.[i] ?? 0;
      }
      e += ch.energy[f] ?? 0;
      n++;
    }
    for (let i = 0; i < 12; i++) total[i] += t[i];
    bt.push(t);
    bb.push(b);
    be.push(n ? e / n / maxE : 0);
  }
  const key = estimateKey(total);
  const flats = spellingFor(key);
  const tpl = templates();
  const S = tpl.length + 1; // 最後は N.C.（コードなし）
  // 各拍・各コードの点数
  const score: Float32Array[] = [];
  for (let i = 0; i < B; i++) {
    // 拍の中の平均をひいて、目立つ音名だけを強める
    const t = bt[i];
    const mean = t.reduce((a, x) => a + x, 0) / 12;
    const v = normalize(t.map((x) => Math.max(0, x - mean * 0.6)) as Float32Array);
    const bs = bb[i];
    const bsum = bs.reduce((a, x) => a + x, 0) || 1;
    const sc = new Float32Array(S);
    for (let s = 0; s < tpl.length; s++) {
      const c = tpl[s];
      let dot = 0;
      for (let k = 0; k < 12; k++) dot += v[k] * c.t[k];
      // ベースがルートなら加点、コードの音でなければ少し減点
      const bRoot = bs[c.root] / bsum;
      let bTones = 0;
      for (const x of c.iv) bTones += bs[(c.root + x) % 12] / bsum;
      sc[s] = dot + c.prior + 0.22 * bRoot + 0.08 * bTones + (diatonic(c.root, c.q, key) ? 0.05 : 0);
    }
    // 静かな所は N.C.
    sc[S - 1] = be[i] < 0.04 ? 1.5 : 0.25;
    score.push(sc);
  }
  // ビタビ：同じコードが続きやすく、小節の頭（つぎに半小節）で変わりやすい
  const K = 14;
  const bpb = opts.beatsPerBar;
  const lp = (x: number) => Math.log(x);
  const dp = new Float64Array(S);
  const back: Int16Array[] = [];
  for (let s = 0; s < S; s++) dp[s] = K * score[0][s];
  for (let i = 1; i < B; i++) {
    const pos = (((beats[i].k % bpb) + bpb) % bpb);
    const stay = pos === 0 ? 0.55 : bpb % 2 === 0 && pos === bpb / 2 ? 0.8 : 0.93;
    const ls = lp(stay);
    const lc = lp((1 - stay) / (S - 1));
    let bestPrev = 0;
    for (let s = 1; s < S; s++) if (dp[s] > dp[bestPrev]) bestPrev = s;
    const nd = new Float64Array(S);
    const bk = new Int16Array(S);
    for (let s = 0; s < S; s++) {
      const a = dp[s] + ls;
      const b = dp[bestPrev] + lc;
      if (a >= b || bestPrev === s) {
        nd[s] = a + K * score[i][s];
        bk[s] = s;
      } else {
        nd[s] = b + K * score[i][s];
        bk[s] = bestPrev;
      }
    }
    dp.set(nd);
    back.push(bk);
  }
  const path = new Int16Array(B);
  let cur = 0;
  for (let s = 1; s < S; s++) if (dp[s] > dp[cur]) cur = s;
  path[B - 1] = cur;
  for (let i = B - 1; i > 0; i--) {
    cur = back[i - 1][cur];
    path[i - 1] = cur;
  }
  // 区間にまとめる
  const name = (s: number, bass?: number): string => (s === S - 1 ? 'N.C.' : chordLabel({ root: tpl[s].root, q: tpl[s].q, bass }, flats));
  const spans: ChordChartSpan[] = [];
  for (let i = 0; i < B; ) {
    let j = i + 1;
    while (j < B && path[j] === path[i]) j++;
    const s = path[i];
    // 区間の平均点：自信と候補
    const avg = new Float32Array(S);
    const bsAvg = new Float32Array(12);
    for (let k = i; k < j; k++) {
      for (let x = 0; x < S; x++) avg[x] += score[k][x] / (j - i);
      for (let x = 0; x < 12; x++) bsAvg[x] += bb[k][x];
    }
    const order = [...avg.keys()].filter((x) => x !== S - 1).sort((a, b) => avg[b] - avg[a]);
    const second = order.find((x) => x !== s) ?? s;
    const conf = s === S - 1 ? 1 : Math.max(0, Math.min(1, (avg[s] - avg[second]) / 0.08));
    let chord: ChordSym | null = null;
    if (s !== S - 1) {
      chord = { root: tpl[s].root, q: tpl[s].q };
      // ベースがはっきり3度か5度ならオンコード
      const bsum = bsAvg.reduce((a, x) => a + x, 0) || 1;
      let top = 0;
      for (let x = 1; x < 12; x++) if (bsAvg[x] > bsAvg[top]) top = x;
      const iv = (top - chord.root + 12) % 12;
      if (top !== chord.root && bsAvg[top] / bsum > 0.35 && bsAvg[top] > bsAvg[chord.root] * 2 && tpl[s].iv.includes(iv)) chord.bass = top;
    }
    spans.push({
      start: beats[i].t0,
      end: beats[j - 1].t1,
      name: chord ? chordLabel(chord, flats) : 'N.C.',
      chord,
      conf,
      alts: order.filter((x) => x !== s).slice(0, 4).map((x) => name(x)),
    });
    i = j;
  }
  const keyName = noteNameIn(key.tonic, flats) + (key.minor ? 'm' : '');
  return { spans, key, keyName, offset: opts.offset };
}

/** コード名（"C#m7/G#" など）を読む */
export function parseChordName(name: string): ChordSym | null {
  const m = /^([A-G])([#b♯♭]?)(.*?)(?:\/([A-G])([#b♯♭]?))?$/.exec(name.trim());
  if (!m) return null;
  const pcOf = (l: string, a: string) => (({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 })[l as 'C']! + (a === '#' || a === '♯' ? 1 : a === 'b' || a === '♭' ? -1 : 0) + 12) % 12;
  const root = pcOf(m[1], m[2]);
  const q = m[3];
  if (!QUALITIES.some((x) => x.q === q)) return null;
  const c: ChordSym = { root, q };
  if (m[4]) c.bass = pcOf(m[4], m[5]);
  return c;
}
