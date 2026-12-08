// 読み込んだTAB譜と、あとから付けた音源を自動で合わせる。
//
// 1. 音源から、時間ごとの「どの音名（C〜B）が鳴っているか」（クロマ）を取る
// 2. TAB譜の音からも、同じ形の「鳴るはずのクロマ」を作る
// 3. 2つの並びを、伸び縮みを許して重ね合わせる（DTW：動的時間伸縮）。音源の前後に余分があってもよい
// 4. 対応した点から「音源の時刻 = a × TAB譜の時刻 + b」を求める（テンポの比 a とずれ b）。
//    うまく1本の直線に乗らない（テンポが揺れる演奏・動画）ときは、対応のとおりに曲げて合わせる
// 5. 最後に、音の出だし（アタック）で細かいずれを直す

import { computeChroma } from './chordRec';
import { estimateBeatGrid } from './chordRec';

export interface AlignNote {
  pitch: number;
  start: number;
  duration: number;
}

export interface AlignResult {
  /** TAB譜の時刻 → 音源の時刻 */
  map: (t: number) => number;
  /** テンポの比（音源の長さ ÷ TAB譜の長さ）。1より大きいと音源の方がゆっくり */
  scale: number;
  /** TAB譜の 0秒 が音源の何秒か */
  shift: number;
  /** 1本の直線で合わせた（true）か、揺れに合わせて曲げた（false）か */
  linear: boolean;
  /** 合い方の目安（0〜1。0.5 より下だと怪しい） */
  score: number;
}

const ORDER = [0, 7, 0, 4]; // 倍音：オクターブ・5度・オクターブ・3度（くらいの音名に響く）
const ORDER_W = [1, 0.35, 0.5, 0.15];

/** TAB譜の音から、時間ごとのクロマを作る */
export function notesChroma(notes: AlignNote[], hop: number, frames: number): Float32Array[] {
  const out = Array.from({ length: frames }, () => new Float32Array(12));
  for (const n of notes) {
    const f0 = Math.max(0, Math.floor(n.start / hop));
    const f1 = Math.min(frames - 1, Math.ceil((n.start + Math.max(0.15, n.duration) + 0.1) / hop));
    for (let f = f0; f <= f1; f++) {
      const t = f * hop - n.start;
      const env = Math.exp(-Math.max(0, t) / 0.8);
      ORDER.forEach((iv, k) => (out[f][(n.pitch + iv) % 12] += env * ORDER_W[k]));
    }
  }
  return out;
}

function unit(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s);
  return s > 1e-9 ? (v.map((x) => x / s) as Float32Array) : v;
}

/**
 * 部分DTW：X（TAB譜）全体を、Y（音源）のどこか一続きの部分に重ねる。
 * 戻り値は対応する点の列 [xi, yj]
 */
export function subsequenceDtw(X: Float32Array[], Y: Float32Array[], band = Infinity): [number, number][] {
  const n = X.length;
  const m = Y.length;
  const Xu = X.map(unit);
  const Yu = Y.map(unit);
  const cost = (i: number, j: number) => {
    let d = 0;
    const a = Xu[i];
    const b = Yu[j];
    for (let k = 0; k < 12; k++) d += a[k] * b[k];
    // 無音どうしは「どちらとも言えない」
    return 1 - d;
  };
  const INF = 1e18;
  let prev = new Float64Array(m).fill(INF);
  let cur = new Float64Array(m);
  const back = new Uint8Array(n * m); // 0: 斜め, 1: X だけ進む（上）, 2: Y だけ進む（左）
  for (let i = 0; i < n; i++) {
    cur.fill(INF);
    for (let j = 0; j < m; j++) {
      if (Math.abs(j - (i * m) / n) > band && band !== Infinity) continue;
      const c = cost(i, j);
      if (i === 0) {
        // 音源のどこから始めてもよい
        cur[j] = c;
        back[j] = 3;
        continue;
      }
      let best = prev[j - 1] !== undefined && j > 0 ? prev[j - 1] + c : INF; // 斜め
      let bk = 0;
      const up = prev[j] + c * 1.5; // TABだけ進む（音源が止まっている）
      if (up < best) {
        best = up;
        bk = 1;
      }
      if (j > 0) {
        const left = cur[j - 1] + c * 1.5; // 音源だけ進む
        if (left < best) {
          best = left;
          bk = 2;
        }
      }
      cur[j] = best;
      back[i * m + j] = bk;
    }
    [prev, cur] = [cur, prev];
  }
  // 終わりも音源のどこでもよい（ただし長さで割って、短く逃げるのを防ぐ）
  let jEnd = 0;
  for (let j = 1; j < m; j++) if (prev[j] < prev[jEnd]) jEnd = j;
  const path: [number, number][] = [];
  let i = n - 1;
  let j = jEnd;
  while (i >= 0 && j >= 0) {
    path.push([i, j]);
    const b = back[i * m + j];
    if (i === 0) break;
    if (b === 0) {
      i--;
      j--;
    } else if (b === 1) i--;
    else j--;
  }
  return path.reverse();
}

/** 点の列に直線を当てはめる（外れた点は2回まで除いて当てはめ直す） */
export function robustLine(pts: [number, number][]): { a: number; b: number; rms: number } {
  let use = pts.slice();
  let a = 1;
  let b = 0;
  let rms = 0;
  for (let it = 0; it < 3; it++) {
    const n = use.length;
    if (n < 2) break;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (const [x, y] of use) {
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
    }
    const d = n * sxx - sx * sx;
    a = d ? (n * sxy - sx * sy) / d : 1;
    b = (sy - a * sx) / n;
    const res = use.map(([x, y]) => Math.abs(y - (a * x + b)));
    rms = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / n);
    const lim = Math.max(0.12, rms * 2);
    const next = use.filter((_, k) => res[k] <= lim);
    if (next.length === use.length) break;
    use = next;
  }
  return { a, b, rms };
}

/** 音の出だしの強さ（細かいずれを直すため） */
function onsetEnvelope(samples: Float32Array, sr: number): { env: Float32Array; hop: number } {
  const hop = Math.round(sr * 0.01);
  const win = hop * 2;
  const frames = Math.max(0, Math.floor((samples.length - win) / hop));
  const env = new Float32Array(frames);
  let prev = 0;
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = 0; i < win; i++) {
      const v = samples[f * hop + i];
      e += v * v;
    }
    const l = Math.log1p(e * 1000);
    env[f] = Math.max(0, l - prev);
    prev = l;
  }
  return { env, hop: hop / sr };
}

/**
 * TAB譜の音と音源を合わせる。
 * samples：音源（モノラル）。TAB譜のパートだけの音（パート分けしたもの）だとより正確
 */
export function alignNotesToAudio(notes: AlignNote[], samples: Float32Array, sr: number): AlignResult | null {
  if (notes.length < 4) return null;
  const ch = computeChroma(samples, sr);
  const hop = ch.hop;
  const Y = ch.treble.map((t, k) => {
    const v = new Float32Array(12);
    const b = ch.bass[k];
    let bs = 0;
    for (const x of b) bs += x;
    let ts = 0;
    for (const x of t) ts += x;
    // 中高音と低音を同じくらいの重みで足す
    for (let i = 0; i < 12; i++) v[i] = (ts ? t[i] / ts : 0) + (bs ? b[i] / bs : 0);
    return v;
  });
  const tabEnd = Math.max(...notes.map((n) => n.start + n.duration));
  const nX = Math.max(2, Math.ceil(tabEnd / hop) + 1);
  const X = notesChroma(notes, hop, nX);
  // 音の鳴っていないTABのフレームは使わない（休みの所）
  const path = subsequenceDtw(X, Y);
  const active = new Set<number>();
  for (const n of notes) active.add(Math.round(n.start / hop));
  const pts: [number, number][] = [];
  let sim = 0;
  let simN = 0;
  for (const [i, j] of path) {
    if (!active.has(i)) continue;
    pts.push([i * hop, j * hop + ch.center]);
    const a = unit(X[i]);
    const b = unit(Y[j]);
    let d = 0;
    for (let k = 0; k < 12; k++) d += a[k] * b[k];
    sim += d;
    simN++;
  }
  if (pts.length < 4) return null;
  const line = robustLine(pts);
  const score = simN ? sim / simN : 0;
  let map: (t: number) => number;
  let linear = true;
  if (line.rms < 0.25 || pts.length < 12) {
    map = (t) => line.a * t + line.b;
  } else {
    // テンポが揺れている：対応点を時間でならして（前後 2秒）曲げる
    linear = false;
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const smooth: [number, number][] = [];
    for (let k = 0; k < xs.length; k++) {
      let s = 0;
      let c = 0;
      for (let q = k; q >= 0 && xs[k] - xs[q] <= 2; q--) {
        s += ys[q] - line.a * xs[q];
        c++;
      }
      for (let q = k + 1; q < xs.length && xs[q] - xs[k] <= 2; q++) {
        s += ys[q] - line.a * xs[q];
        c++;
      }
      smooth.push([xs[k], line.a * xs[k] + s / c]);
    }
    // 単調にする
    for (let k = 1; k < smooth.length; k++) if (smooth[k][1] < smooth[k - 1][1]) smooth[k][1] = smooth[k - 1][1];
    map = (t) => {
      if (t <= smooth[0][0]) return smooth[0][1] + line.a * (t - smooth[0][0]);
      const last = smooth[smooth.length - 1];
      if (t >= last[0]) return last[1] + line.a * (t - last[0]);
      let lo = 0;
      let hi = smooth.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (smooth[mid][0] <= t) lo = mid;
        else hi = mid;
      }
      const [x0, y0] = smooth[lo];
      const [x1, y1] = smooth[hi];
      return x1 > x0 ? y0 + ((t - x0) / (x1 - x0)) * (y1 - y0) : y0;
    };
  }
  // 細かいずれ：音の出だしの強さと、TAB譜の音の出だしがいちばん重なるずれを探す
  //（直線のときは全体で1つ、曲げたときは2秒ごとに探して、なめらかにつなぐ）
  const { env, hop: oh } = onsetEnvelope(samples, sr);
  const bestShift = (ns: AlignNote[], range: number) => {
    let bestD = 0;
    let bestS = -1;
    for (let d = -range; d <= range + 1e-9; d += 0.01) {
      let sc = 0;
      for (const n of ns) {
        const k = Math.round((map(n.start) + d) / oh);
        if (k >= 1 && k < env.length - 1) sc += Math.max(env[k - 1], env[k], env[k + 1]);
      }
      if (sc > bestS + 1e-9) {
        bestS = sc;
        bestD = d;
      }
    }
    return bestD;
  };
  const base = map;
  let fine: (t: number) => number;
  let scale = line.a;
  if (linear) {
    // テンポの比とずれを、音の出だしで細かく合わせ直す（比 ±3%、ずれ ±0.15秒）
    const t0 = Math.min(...notes.map((n) => n.start));
    const y0 = base(t0);
    const starts = [...new Set(notes.map((n) => n.start))];
    let best = { e: 0, d: 0, s: -1 };
    for (let e = -0.03; e <= 0.03 + 1e-9; e += 0.0015) {
      const a = line.a * (1 + e);
      for (let d = -0.15; d <= 0.15 + 1e-9; d += 0.01) {
        let sc = 0;
        for (const t of starts) {
          const k = Math.round((y0 + a * (t - t0) + d) / oh);
          if (k >= 1 && k < env.length - 1) sc += Math.max(env[k - 1], env[k], env[k + 1]);
        }
        // 同じくらいなら、元の見積もりに近い方
        sc -= Math.abs(e) * 0.5 + Math.abs(d) * 0.1;
        if (sc > best.s) best = { e, d, s: sc };
      }
    }
    scale = line.a * (1 + best.e);
    fine = (t) => y0 + scale * (t - t0) + best.d;
  } else {
    // 揺れがあるとき：音ごとに、近く（±0.15秒）でいちばん強い出だしを探し、
    // そのずれを前後の音（9個）の中央値でならす（1つだけ外れた出だしに引っぱられないように）
    const sorted = notes.slice().sort((a, b) => a.start - b.start);
    const starts: number[] = [];
    const devs: number[] = [];
    for (const n of sorted) {
      if (starts.length && Math.abs(n.start - starts[starts.length - 1]) < 1e-6) continue;
      const t = base(n.start);
      let best = 0;
      let bv = -1;
      for (let d = -0.15; d <= 0.15 + 1e-9; d += 0.01) {
        const k = Math.round((t + d) / oh);
        const v = k >= 0 && k < env.length ? env[k] : 0;
        if (v > bv) {
          bv = v;
          best = d;
        }
      }
      starts.push(n.start);
      devs.push(best);
    }
    const med = devs.map((_, k) => {
      const w = devs.slice(Math.max(0, k - 4), k + 5).sort((a, b) => a - b);
      return w[w.length >> 1];
    });
    const dAt = (t: number) => {
      if (!starts.length) return 0;
      if (t <= starts[0]) return med[0];
      if (t >= starts[starts.length - 1]) return med[med.length - 1];
      let lo = 0;
      let hi = starts.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= t) lo = mid;
        else hi = mid;
      }
      const a = starts[lo];
      const b = starts[hi];
      return b > a ? med[lo] + ((t - a) / (b - a)) * (med[hi] - med[lo]) : med[lo];
    };
    fine = (t) => base(t) + dAt(t);
  }
  return { map: fine, scale, shift: fine(0), linear, score };
}

export { estimateBeatGrid };
