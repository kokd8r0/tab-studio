// 音の出だし（発音時刻）を波形から細かく合わせ直すモジュール。
//
// Basic Pitch の時刻は 1フレーム ≒ 11.6ミリ秒 刻みで、しかも平均 4〜5ミリ秒 早めに出る（合成音5曲で測定）。
// そこで、それぞれの音について
//   1. 予想時刻のまわり（既定 −30〜+20ミリ秒）だけ、短い窓（512サンプル≒23ミリ秒）の FFT を
//      64サンプル（≒2.9ミリ秒）おきに計算し、
//   2. 「その音の基音＋倍音」の周波数の大きさの合計がいちばん急に増えた所（＝弾いた瞬間）を探して、
//   3. 出だしをそこへ動かす（音の終わりは動かさず、長さを調整する）。
// 窓の中心がちょうど出だしに来たとき「大きさの増え方」が最大になる（ハン窓の性質）ので、
// 余計な補正なしでほぼ出だしの時刻になる（測定でも偏りは ±1ミリ秒以内）。
//
// 守っていること:
//  ・はっきりした立ち上がりが見つからない音（同じ弦の弾き直しで音量が変わらない・濃い和音など）は、
//    Basic Pitch の平均的な早さ（biasMs = 5ミリ秒）だけ直す
//  ・和音の中では、近くで鳴り始める別の音と重なる倍音を使わない（他の弦の立ち上がりにつられないように）。
//    全部重なる音は予想のすぐ近くだけ探す。3音以上の和音で1つだけずらし幅がかけ離れた音は探し直す
//    （ストロークで数ミリ秒ずつずれるのはそのまま）
//  ・同じ高さの前後の音の出だしを越えては動かさない（前の同じ音と重なったら、前の音の終わりを縮める）
//
// 速さ: 90秒・約360音で 0.1〜0.2秒（Node）。スペクトルは音の近くだけ計算し、使い終わったら捨てる。
import type { NoteEvent } from '../types';

const SR = 22050;
/** 倍音どうしが「重なる」とみなす近さ（FFT のビン数）。ハン窓の山の半分の幅 = 2ビン */
const SHARE_BINS = 2;

export interface RefineOptions {
  /** 予想時刻より前を何ミリ秒まで探すか。既定 30 */
  searchBeforeMs?: number;
  /** 予想時刻より後を何ミリ秒まで探すか。既定 20 */
  searchAfterMs?: number;
  /** 立ち上がりが見つからないとき、予想時刻に足すミリ秒（Basic Pitch の平均的な早さの補正）。既定 REFINE_DEFAULTS.biasMs */
  biasMs?: number;
  /** 和音とみなす出だしの近さ（ミリ秒）。既定 30 */
  chordMs?: number;
  /** 和音の中で、まわりとずらし幅がこれ以上ちがう音は「別の立ち上がりに飛んだ」とみなす（ミリ秒）。既定 20 */
  jumpMs?: number;
  /** FFT の長さ（サンプル、2のべき）。既定 512 */
  fftSize?: number;
  /** FFT をずらす幅（サンプル）。既定 64（≒2.9ミリ秒） */
  hop?: number;
  /** 立ち上がりとして認める最小の点数。既定 REFINE_DEFAULTS.minRise */
  minRise?: number;
  /** 予想時刻からの近さの重み（ミリ秒）。既定 REFINE_DEFAULTS.proximityMs */
  proximityMs?: number;
  /**
   * 近くで鳴り始める別の高さの音と重なる倍音を使わない（和音の中で他の弦の立ち上がりにつられないように）。
   * 全部重なる音は、全部の倍音を使って予想のすぐ近く（shadowedBeforeMs / shadowedAfterMs）だけ探す。既定 true
   */
  excludeShared?: boolean;
  /** 全部の倍音が近くの別の音と重なる音（例: パワーコードの上のオクターブ）を探す範囲（ミリ秒）。既定 15 / 20 */
  shadowedBeforeMs?: number;
  shadowedAfterMs?: number;
}

/** 既定値（scripts/eval-transcribe.ts --timing の結果で決めた） */
export const REFINE_DEFAULTS = {
  searchBeforeMs: 30,
  searchAfterMs: 20,
  biasMs: 5,
  chordMs: 30,
  jumpMs: 20,
  fftSize: 512,
  hop: 64,
  /** 予想時刻からの近さの重み（ミリ秒）。遠い立ち上がりほど選ばれにくい */
  proximityMs: 25,
  /** 立ち上がりとして認める最小の点数（1ホップで増えた量 ÷ 探す範囲での最大の大きさ） */
  minRise: 0.12,
  excludeShared: true,
  shadowedBeforeMs: 15,
  shadowedAfterMs: 20,
  /** 使う倍音の数 */
  harmonics: 8,
  /** 動かしたあとの最短の長さ（秒） */
  minDuration: 0.02,
};

// ---------------------------------------------------------------------------
// 小さな FFT（実数入力 → 大きさ）。radix-2、係数は最初に1回だけ作る
// ---------------------------------------------------------------------------
interface Fft {
  n: number;
  /** x（長さ n の実数）→ 大きさ |X[k]|（k = 0..n/2） */
  mag(x: Float32Array, out: Float32Array): void;
}

function makeFft(n: number): Fft {
  if (n & (n - 1)) throw new Error('fftSize は2のべきにしてください');
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  return {
    n,
    mag(x, out) {
      for (let i = 0; i < n; i++) {
        re[rev[i]] = x[i];
        im[rev[i]] = 0;
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const step = n / size;
        for (let s = 0; s < n; s += size) {
          for (let j = 0, t = 0; j < half; j++, t += step) {
            const a = s + j;
            const b = a + half;
            const wr = cos[t];
            const wi = sin[t];
            const xr = re[b] * wr - im[b] * wi;
            const xi = re[b] * wi + im[b] * wr;
            re[b] = re[a] - xr;
            im[b] = im[a] - xi;
            re[a] += xr;
            im[a] += xi;
          }
        }
      }
      for (let k = 0; k <= n / 2; k++) out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    },
  };
}

// ---------------------------------------------------------------------------
// スペクトルのキャッシュ（窓の中心 = g × hop サンプル）。和音の音どうしで使い回す
// ---------------------------------------------------------------------------
class SpecCache {
  private map = new Map<number, Float32Array>();
  private fft: Fft;
  readonly n: number;
  private win: Float32Array;
  private buf: Float32Array;
  constructor(
    private samples: Float32Array,
    n: number,
    readonly hop: number,
  ) {
    this.n = n;
    this.fft = makeFft(n);
    this.win = new Float32Array(n);
    for (let i = 0; i < n; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n);
    this.buf = new Float32Array(n);
  }
  get(g: number): Float32Array {
    let m = this.map.get(g);
    if (m) return m;
    const c = g * this.hop - this.n / 2;
    const x = this.samples;
    for (let i = 0; i < this.n; i++) {
      const j = c + i;
      this.buf[i] = j >= 0 && j < x.length ? x[j] * this.win[i] : 0;
    }
    m = new Float32Array(this.n / 2 + 1);
    this.fft.mag(this.buf, m);
    this.map.set(g, m);
    return m;
  }
  /** g より前のスペクトルを捨てる（メモリ節約。iPhone 向け） */
  dropBefore(g: number) {
    for (const k of this.map.keys()) if (k < g) this.map.delete(k);
  }
}

/** 音の高さ（MIDI）→ 基音と倍音のビン（周波数の番号、端数あり） */
function harmonicBins(pitch: number, n: number, harmonics: number): number[] {
  const f0 = 440 * Math.pow(2, (pitch - 69) / 12);
  const bins: number[] = [];
  for (let h = 1; h <= harmonics; h++) {
    const b = (f0 * h * n) / SR;
    if (b > n / 2 - 2) break;
    bins.push(b);
  }
  return bins;
}

/**
 * その音の倍音のうち、近くで鳴り始める別の音の倍音と重ならないものだけ残す（和音の中で
 * 他の弦の立ち上がりにつられないように）。全部重なったら null。
 */
function ownBins(pitch: number, others: number[], n: number, harmonics: number): number[] | null {
  const mine = harmonicBins(pitch, n, harmonics);
  if (others.length === 0) return mine;
  const theirs: number[] = [];
  for (const q of others) if (q !== pitch) theirs.push(...harmonicBins(q, n, 64));
  const keep = mine.filter((b) => !theirs.some((c) => Math.abs(b - c) < SHARE_BINS));
  return keep.length ? keep : null;
}

function bandEnergy(spec: Float32Array, bins: number[]): number {
  let s = 0;
  for (const b of bins) {
    const lo = Math.floor(b);
    const a = spec[lo];
    const c = spec[lo + 1];
    s += a > c ? a : c;
  }
  return s;
}

interface Found {
  /** 見つけた出だし（秒、timeOffset を引いた時刻） */
  t: number;
  /** 立ち上がりの強さ（近さの重みをかけた点数） */
  score: number;
}

/**
 * 大きさの並び e → 「立ち上がりの強さ」の並び。
 * 増えた量（前の窓との差。マイナスは0）を3点でならし、並び全体の最大の大きさで割る。
 */
function riseCurve(e: Float64Array): Float64Array {
  const len = e.length;
  let eMax = 0;
  for (let i = 0; i < len; i++) if (e[i] > eMax) eMax = e[i];
  const r = new Float64Array(len);
  if (eMax <= 1e-12) return r;
  const d = new Float64Array(len);
  for (let i = 1; i < len; i++) d[i] = Math.max(0, e[i] - e[i - 1]);
  for (let i = 1; i < len - 1; i++) r[i] = (0.25 * d[i - 1] + 0.5 * d[i] + 0.25 * d[i + 1]) / eMax;
  return r;
}

interface SearchParams {
  before: number;
  after: number;
  proxSec: number;
  minRise: number;
}

/**
 * 予想時刻 pred（秒）のまわり [pred − before, pred + after] で、その音の基音＋倍音の大きさが
 * 最も急に増えた山を探す（予想時刻から遠いほど点数を下げる）。見つからなければ null。
 */
function findAttack(cache: SpecCache, bins: number[], pred: number, p: SearchParams): Found | null {
  const hop = cache.hop;
  const hopSec = hop / SR;
  // 差をとる・ならす・山を判定するための余分を前後にとる
  const g0 = Math.floor(((pred - p.before) * SR) / hop) - 3;
  const g1 = Math.ceil(((pred + p.after) * SR) / hop) + 3;
  const len = g1 - g0 + 1;
  const e = new Float64Array(len);
  for (let i = 0; i < len; i++) e[i] = bandEnergy(cache.get(g0 + i), bins);
  const sc = riseCurve(e);
  let best = -1;
  let bestScore = 0;
  for (let i = 2; i < len - 1; i++) {
    if (!(sc[i] >= sc[i - 1] && sc[i] > sc[i + 1])) continue; // 山の頂上だけ
    const t = (g0 + i - 0.5) * hopSec;
    if (t < pred - p.before || t > pred + p.after) continue;
    if (sc[i] < p.minRise) continue;
    const dt = (t - pred) / p.proxSec;
    const v = sc[i] * Math.exp(-0.5 * dt * dt);
    if (v > bestScore) {
      bestScore = v;
      best = i;
    }
  }
  if (best < 0) return null;
  // 放物線で山の頂上を細かく求める（2.9ミリ秒より細かく）
  const y0 = sc[best - 1];
  const y1 = sc[best];
  const y2 = sc[best + 1];
  const den = y0 - 2 * y1 + y2;
  const frac = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
  return { t: (g0 + best + frac - 0.5) * hopSec, score: bestScore };
}

/**
 * 音の出だしを波形から合わせ直す（終わりの時刻は変えない）。元の配列は変えず、新しい配列を返す。
 * 順番・ID・高さ・強さはそのまま（出だしが変わるので、返す配列は出だし順に並べ直す）。
 *
 * @param notes notesFromRaw などで作った音（start は「音源の先頭からの秒」）
 * @param samples22050 解析に使ったのと同じ モノラル 22050Hz の音（切り出した範囲）
 * @param timeOffset 切り出した範囲の開始秒（notes.start − timeOffset が samples22050 の中の時刻）
 */
export function refineOnsets(notes: NoteEvent[], samples22050: Float32Array, timeOffset = 0, opts: RefineOptions = {}): NoteEvent[] {
  const D = REFINE_DEFAULTS;
  const before = (opts.searchBeforeMs ?? D.searchBeforeMs) / 1000;
  const after = (opts.searchAfterMs ?? D.searchAfterMs) / 1000;
  const bias = (opts.biasMs ?? D.biasMs) / 1000;
  const chord = (opts.chordMs ?? D.chordMs) / 1000;
  const jump = (opts.jumpMs ?? D.jumpMs) / 1000;
  const n = opts.fftSize ?? D.fftSize;
  const hop = opts.hop ?? D.hop;
  const sp: SearchParams = {
    before,
    after,
    proxSec: (opts.proximityMs ?? D.proximityMs) / 1000,
    minRise: opts.minRise ?? D.minRise,
  };
  const durSec = samples22050.length / SR;
  if (notes.length === 0) return [];
  if (samples22050.length < n) return notes.map((x) => ({ ...x }));

  const cache = new SpecCache(samples22050, n, hop);
  const order = notes.map((_, i) => i).sort((a, b) => notes[a].start - notes[b].start);
  const newStart = new Float64Array(notes.length);
  // 近く（探す範囲＋30ミリ秒）で鳴り始める別の高さの音
  const NEAR = 0.03;
  const excl = opts.excludeShared ?? D.excludeShared;
  const shBefore = (opts.shadowedBeforeMs ?? D.shadowedBeforeMs) / 1000;
  const shAfter = (opts.shadowedAfterMs ?? D.shadowedAfterMs) / 1000;
  const startsSorted = order.map((i) => notes[i]);
  // 使う倍音。shadowed = 全部の倍音が近くの別の音と重なる（自分だけの手がかりが無い）
  const bins = (i: number): { bins: number[]; shadowed: boolean } => {
    const t = notes[i].start;
    const all = harmonicBins(notes[i].pitch, n, D.harmonics);
    if (!excl) return { bins: all, shadowed: false };
    const others: number[] = [];
    let lo = 0;
    let hi = startsSorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (startsSorted[mid].start < t - before - NEAR) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo; j < startsSorted.length && startsSorted[j].start <= t + after + NEAR; j++) {
      const q = startsSorted[j];
      if (q.pitch !== notes[i].pitch && !others.includes(q.pitch)) others.push(q.pitch);
    }
    const own = ownBins(notes[i].pitch, others, n, D.harmonics);
    return own ? { bins: own, shadowed: false } : { bins: all, shadowed: true };
  };

  // 和音（出だしが chord 秒以内につながる音）ごとに処理する
  for (let k = 0; k < order.length; ) {
    let k2 = k + 1;
    while (
      k2 < order.length &&
      notes[order[k2]].start - notes[order[k2 - 1]].start <= chord &&
      notes[order[k2]].start - notes[order[k]].start <= 3 * chord
    )
      k2++;
    const group = order.slice(k, k2);
    k = k2;
    const pred0 = notes[group[0]].start - timeOffset;
    cache.dropBefore(Math.floor(((pred0 - before) * SR) / hop) - 4);

    const inside = group.map((i) => {
      const pred = notes[i].start - timeOffset;
      return pred >= 0 && pred <= durSec;
    });
    const found: (Found | null)[] = group.map((i, j) => {
      const pred = notes[i].start - timeOffset;
      if (!inside[j]) return null;
      const b = bins(i);
      // 自分だけの倍音が無い音は、別の弦の立ち上がりに飛ばないよう、予想のすぐ近くだけ探す
      if (b.shadowed) return findAttack(cache, b.bins, pred, { ...sp, before: Math.min(before, shBefore), after: Math.min(after, shAfter) });
      return findAttack(cache, b.bins, pred, sp);
    });
    group.forEach((i, j) => {
      const pred = notes[i].start - timeOffset;
      // 音源の外の音は動かさない
      newStart[i] = found[j] ? found[j]!.t : inside[j] ? pred + bias : pred;
    });

    if (group.length >= 3) {
      // 和音の中で、ずらし幅が他とかけ離れた音（別の弦の立ち上がりに飛んだ音）だけ、まわりのずらし幅の近くで探し直す。
      // ストロークで弦ごとに数ミリ秒ずつずれるのはそのまま（jump 以内なら触らない）
      const shifts = group
        .map((i, j) => (found[j] ? newStart[i] - (notes[i].start - timeOffset) : NaN))
        .filter((x) => !Number.isNaN(x))
        .sort((a, b) => a - b);
      if (shifts.length >= 3) {
        const med = shifts[Math.floor((shifts.length - 1) / 2)] * 0.5 + shifts[Math.ceil((shifts.length - 1) / 2)] * 0.5;
        group.forEach((i, j) => {
          if (!found[j]) return; // 見つからなかった音は平均的なずれ（bias）だけ直したまま
          const pred = notes[i].start - timeOffset;
          if (Math.abs(newStart[i] - pred - med) <= jump) return;
          const c = pred + med;
          const f = findAttack(cache, bins(i).bins, c, { ...sp, before: 0.01, after: 0.01, minRise: sp.minRise * 0.5 });
          newStart[i] = f ? f.t : c;
        });
      }
    }
  }

  // 結果を組み立てる（終わりは固定）
  const out: NoteEvent[] = notes.map((x, i) => {
    const end = x.start + x.duration;
    let s = Math.max(0, newStart[i]) + timeOffset;
    s = Math.min(s, end - D.minDuration);
    s = Math.max(s, x.start - before); // 念のため探した範囲の外へは出さない
    if (s > x.start + after) s = x.start + after;
    if (x.duration <= D.minDuration) s = x.start; // とても短い音は動かさない
    return { ...x, start: s, duration: end - s };
  });

  // 同じ高さの音どうし: 前後の音の「元の出だし」を越えない。前の音と重なったら前の音の終わりを縮める
  const byPitch = new Map<number, number[]>();
  order.forEach((i) => {
    const a = byPitch.get(notes[i].pitch);
    if (a) a.push(i);
    else byPitch.set(notes[i].pitch, [i]);
  });
  const GAP = D.minDuration;
  for (const idx of byPitch.values()) {
    for (let j = 0; j < idx.length; j++) {
      const cur = out[idx[j]];
      const end = cur.start + cur.duration;
      let s = cur.start;
      if (j > 0) s = Math.max(s, notes[idx[j - 1]].start + GAP, out[idx[j - 1]].start + GAP);
      if (j + 1 < idx.length) s = Math.min(s, notes[idx[j + 1]].start - GAP);
      if (s > end - D.minDuration) s = Math.min(notes[idx[j]].start, end - D.minDuration);
      cur.start = s;
      cur.duration = end - s;
      if (j > 0) {
        const prev = out[idx[j - 1]];
        if (prev.start + prev.duration > cur.start) prev.duration = Math.max(D.minDuration, cur.start - prev.start);
      }
    }
  }
  return out.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}
