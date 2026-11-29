// チューナー用の音の高さ（周波数）の検出。マイクの取り扱いはここではしない（純粋な計算だけ）。
//
// 方法：McLeod Pitch Method（MPM）
// - 音の波形を少しずつずらして元の波形と重ね、どれだけ似ているか（NSDF、-1〜1）を計算する。
//   波形は1周期ずらすとほぼ元と重なるので、NSDF が 1 に近くなる「ずらし幅」が周期。
// - 2周期・3周期ずらしても似ているので、「いちばん高い山の 90% 以上ある最初の山」を周期とする。
//   こうすると低いE（82.4Hz）で2倍音（164.8Hz）が強くても、半周期の山（≒0.6）は選ばれず、
//   オクターブ上と間違えにくい。
// - 山の頂上は、となりの3点を通る放物線で細かく求める（1セント = 0.06% の精度を出すため）。
// - 重ね合わせの計算は FFT（高速フーリエ変換）で行うので、4096サンプルでも 1ms 程度。

import { freqToMidi, PC_NAMES } from './noteNames';

export interface PitchResult {
  /** 周波数（Hz） */
  freq: number;
  /** はっきり度 0〜1（1に近いほどきれいな音。0.9以上ならチューニングに使ってよい） */
  clarity: number;
}

export interface DetectPitchOptions {
  /** これより小さい音（RMS）は無音とみなす。既定 0.005（約 -46 dBFS） */
  minRms?: number;
  /** はっきり度がこれ未満なら null。既定 0.8 */
  minClarity?: number;
  /** 探す周波数の下限（Hz）。既定 60（ドロップC の C2 = 65.4Hz まで入る） */
  minFreq?: number;
  /** 探す周波数の上限（Hz）。既定 1100 */
  maxFreq?: number;
}

/** MPM の「いちばん高い山の何割以上か」 */
const MPM_K = 0.9;

// ───────────────────────── FFT（作業用） ─────────────────────────

const fftCache = new Map<number, { cos: Float64Array; sin: Float64Array; rev: Uint32Array }>();

function fftTables(n: number) {
  let t = fftCache.get(n);
  if (t) return t;
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  t = { cos, sin, rev };
  fftCache.set(n, t);
  return t;
}

/** その場で FFT（inverse = true で逆変換。逆変換の 1/n はしない） */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  const { cos, sin, rev } = fftTables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = inverse ? -sin[k * step] : sin[k * step];
        const a = start + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

// ───────────────────────── 音の高さの検出 ─────────────────────────

/**
 * 波形（-1〜1）から音の高さを求める。無音・はっきりしない音なら null。
 * 2048〜4096 サンプル（44.1k / 48kHz）を想定。単音（1本の弦）用。
 */
export function detectPitch(buf: Float32Array, sampleRate: number, opts: DetectPitchOptions = {}): PitchResult | null {
  const minRms = opts.minRms ?? 0.005;
  const minClarity = opts.minClarity ?? 0.8;
  const minFreq = opts.minFreq ?? 60;
  const maxFreq = opts.maxFreq ?? 1100;
  const n = buf.length;
  if (n < 64 || !(sampleRate > 0)) return null;

  // 直流成分（波形の中心のずれ）を取り除き、音の大きさ（RMS）を調べる
  let mean = 0;
  for (let i = 0; i < n; i++) mean += buf[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    const v = buf[i] - mean;
    ss += v * v;
  }
  if (!Number.isFinite(ss) || Math.sqrt(ss / n) < minRms) return null;

  const maxLag = Math.min(Math.floor(sampleRate / minFreq) + 2, Math.floor(n / 2));
  const minLag = Math.max(2, Math.floor(sampleRate / maxFreq));
  if (maxLag <= minLag + 2) return null;

  // 自己相関 r(τ) = Σ x[j]·x[j+τ] を FFT で計算（0 を詰めて長さ 2n 以上にする）
  let size = 1;
  while (size < 2 * n) size <<= 1;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < n; i++) re[i] = buf[i] - mean;
  fft(re, im, false);
  for (let i = 0; i < size; i++) {
    re[i] = re[i] * re[i] + im[i] * im[i];
    im[i] = 0;
  }
  fft(re, im, true);
  // re[τ] / size = r(τ)

  // m(τ) = Σ (x[j]² + x[j+τ]²)（j = 0〜n-1-τ）を順に引き算で求め、NSDF = 2r / m
  const nsdf = new Float64Array(maxLag + 2);
  let m = 2 * ss;
  for (let tau = 0; tau <= maxLag + 1; tau++) {
    if (tau > 0) {
      const a = buf[tau - 1] - mean;
      const b = buf[n - tau] - mean;
      m -= a * a + b * b;
    }
    nsdf[tau] = m > 1e-12 ? (2 * (re[tau] / size)) / m : 0;
  }

  // 山（いったん 0 を下回った後の、正の区間ごとの最大）を集める
  const peaks: number[] = [];
  let tau = 1;
  while (tau <= maxLag && nsdf[tau] > 0) tau++; // ずらし幅 0 の山はとばす
  let inLobe = false;
  let bestTau = -1;
  for (; tau <= maxLag; tau++) {
    const v = nsdf[tau];
    if (v > 0) {
      if (!inLobe) { inLobe = true; bestTau = tau; }
      else if (v > nsdf[bestTau]) bestTau = tau;
    } else if (inLobe) {
      inLobe = false;
      peaks.push(bestTau);
    }
  }
  if (inLobe && bestTau < maxLag) peaks.push(bestTau); // 最後の山（端で切れていないもの）
  const usable = peaks.filter((p) => p >= minLag);
  if (usable.length === 0) return null;
  let highest = 0;
  for (const p of usable) highest = Math.max(highest, nsdf[p]);
  const pick = usable.find((p) => nsdf[p] >= MPM_K * highest)!;

  // 放物線で頂上を細かく求める
  const y0 = nsdf[pick - 1];
  const y1 = nsdf[pick];
  const y2 = nsdf[pick + 1];
  const den = y0 - 2 * y1 + y2;
  let delta = 0;
  let peak = y1;
  if (Math.abs(den) > 1e-12) {
    delta = (0.5 * (y0 - y2)) / den;
    if (Math.abs(delta) > 1) delta = 0;
    peak = y1 - 0.25 * (y0 - y2) * delta;
  }
  const period = pick + delta;
  const freq = sampleRate / period;
  const clarity = Math.max(0, Math.min(1, peak));
  if (clarity < minClarity) return null;
  if (freq < minFreq * 0.97 || freq > maxFreq) return null;
  return { freq, clarity };
}

// ───────────────────────── 弦・音名 ─────────────────────────

export interface StringMatch {
  /** 弦番号 1〜6（1 = 1弦 = いちばん細い弦。tuning の index + 1） */
  string: number;
  /** その弦の開放弦の音（MIDI） */
  targetMidi: number;
  /** 合わせたい音からのずれ（セント。+ は高すぎ、- は低すぎ。100セント = 半音） */
  cents: number;
}

/** 周波数にいちばん近い開放弦を探す（tuning は MIDI、index 0 = 1弦） */
export function nearestString(freq: number, tuning: number[]): StringMatch {
  const midi = freqToMidi(freq);
  let best = 0;
  for (let i = 1; i < tuning.length; i++) {
    if (Math.abs(midi - tuning[i]) < Math.abs(midi - tuning[best])) best = i;
  }
  return { string: best + 1, targetMidi: tuning[best], cents: (midi - tuning[best]) * 100 };
}

export interface NoteNameResult {
  /** 音名（"E", "F#", "Bb" など。noteNames.ts の書き方） */
  name: string;
  /** オクターブ番号（MIDI 60 = C4 の書き方。低いE = E2） */
  octave: number;
  /** いちばん近い音からのずれ（セント、-50〜+50） */
  cents: number;
}

/** 周波数 → いちばん近い音名とずれ（82.41Hz → { name: "E", octave: 2, cents: 0 }） */
export function noteNameOf(freq: number): NoteNameResult {
  const midi = freqToMidi(freq);
  const r = Math.round(midi);
  return { name: PC_NAMES[((r % 12) + 12) % 12], octave: Math.floor(r / 12) - 1, cents: (midi - r) * 100 };
}
