// TAB譜を鳴らすときの「弦をはじいた音」を作る。
//
// 前は雑音をくり返して弦の音にする方法（カープラス・ストロング法）だったが、
// 低い音（ベース）ほど雑音の「シャー」が長く残ってしまうので、
// 倍音（基音の2倍・3倍…の音）を重ねて作る方法にした。雑音を使わないのでザラザラしない。
// 高い倍音ほど早く消える・はじいた瞬間だけ明るい、という弦の性質をまねている。

export interface PluckOptions {
  /** 長さ（秒） */
  seconds?: number;
  /** 雑音の種（テスト用。省くと毎回ちがう） */
  seed?: number;
}

/** TABを鳴らす音色：bright＝前のジャキジャキした音、soft＝やわらかい音 */
export type PluckTone = 'bright' | 'soft';

/**
 * 前の「ジャキジャキ」した音（カープラス・ストロング法）。
 * 雑音を弦1往復ぶんのループに入れて、ならしながら繰り返す。
 * ギターの高さ（C3以上）は前とまったく同じ作り方。
 * ベースの低い音だけ「シャー」が残るので、はじく雑音を丸め、高すぎる成分を早めに消す。
 */
export function synthPluckBright(sr: number, pitch: number, opts: PluckOptions = {}): Float32Array {
  const len = Math.floor(sr * (opts.seconds ?? 2.4));
  const out = new Float32Array(len);
  const f = 440 * Math.pow(2, (pitch - 69) / 12);
  const period = sr / f;
  const N = Math.max(2, Math.floor(period));
  const frac = period - N;
  const ring = new Float32Array(N);
  let seed = opts.seed ?? Math.floor(Math.random() * 2147483646) + 1;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  };
  const low = pitch < 48;
  let prev = 0;
  for (let i = 0; i < N; i++) {
    prev = prev * 0.5 + rand() * 0.5;
    ring[i] = prev;
  }
  if (low) {
    // はじく雑音をもう少し丸める（ループを何周かなめらかにするのと同じ）
    for (let pass = 0; pass < 3; pass++) {
      let p0 = ring[N - 1];
      for (let i = 0; i < N; i++) {
        p0 = p0 * 0.55 + ring[i] * 0.45;
        ring[i] = p0;
      }
    }
    let m = 0;
    for (let i = 0; i < N; i++) m += ring[i];
    m /= N;
    let pk = 0;
    for (let i = 0; i < N; i++) {
      ring[i] -= m; // 直流をぬく
      pk = Math.max(pk, Math.abs(ring[i]));
    }
    if (pk > 0) for (let i = 0; i < N; i++) ring[i] /= pk;
  }
  const decay = 0.996 + Math.min(0.0035, (60 - Math.min(pitch, 60)) * 0.00015);
  let idx = 0;
  let last = 0;
  for (let i = 0; i < len; i++) {
    const a = ring[idx];
    const b = ring[(idx + 1) % N];
    const v = decay * (0.5 * (a + b));
    ring[idx] = v * (1 - frac) + last * frac;
    last = v;
    out[i] = a;
    idx = (idx + 1) % N;
  }
  if (low) {
    // 低い音は、基音の30倍くらいより上（ほぼ雑音）を2段の低域フィルタで落とす。ベースの弦の明るさは残す
    const fc = Math.min(3200, Math.max(1400, f * 30));
    const k = 1 - Math.exp((-2 * Math.PI * fc) / sr);
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < len; i++) {
      y1 += k * (out[i] - y1);
      y2 += k * (y1 - y2);
      out[i] = y2;
    }
  }
  // 最後はなめらかに 0 へ
  const rel = Math.floor(sr * 0.05);
  for (let i = 0; i < rel && i < len; i++) out[len - 1 - i] *= i / rel;
  let peak = 0;
  for (let i = 0; i < Math.min(len, sr / 10); i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) for (let i = 0; i < len; i++) out[i] /= peak;
  return out;
}

/** やわらかい音：1音ぶんの波形（音量は最大1にそろえる） */
export function synthPluck(sr: number, pitch: number, opts: PluckOptions = {}): Float32Array {
  const len = Math.floor(sr * (opts.seconds ?? 2.4));
  const out = new Float32Array(len);
  const f0 = 440 * Math.pow(2, (pitch - 69) / 12);
  const bass = pitch < 48; // C3 より低い音はベースらしく（丸く・長く）
  const nyq = sr / 2;
  const maxH = bass ? 10 : 14;
  // 弦の倍音は少しずつ高めにずれる（ピアノほどではない）
  const B = bass ? 0.00012 : 0.00006;
  // 低い音ほどゆっくり消える
  const baseDecay = bass ? 1.6 : Math.max(0.6, 1.6 - (pitch - 48) * 0.025);
  // はじく位置（弦の端から 1/5 くらい）：この倍数の倍音は弱くなる
  const pluckPos = bass ? 0.22 : 0.17;
  for (let h = 1; h <= maxH; h++) {
    const fh = f0 * h * Math.sqrt(1 + B * h * h);
    if (fh > nyq * 0.9 || fh > (bass ? 2500 : 7000)) break;
    // 倍音の強さ：はじく位置のせいの山谷 × 高いほど弱く
    const amp = (Math.abs(Math.sin(Math.PI * h * pluckPos)) / Math.pow(h, bass ? 1.25 : 1.05)) * (h === 1 ? 1 : 0.9);
    if (amp < 0.004) continue;
    // 高い倍音ほど早く消える
    const tau = baseDecay / (1 + (h - 1) * (bass ? 0.55 : 0.35));
    const w = (2 * Math.PI * fh) / sr;
    // 位相を少しずつずらして、全部が同時にとがらないように
    const ph = h * 0.7;
    const k = Math.exp(-1 / (tau * sr));
    // sin を毎回計算せず、回転でまわす（速い）。減衰もいっしょにかける
    const cw = Math.cos(w) * k;
    const sw = Math.sin(w) * k;
    let re = Math.cos(ph) * amp;
    let im = Math.sin(ph) * amp;
    const stop = amp * 1e-4;
    for (let i = 0; i < len; i++) {
      out[i] += im;
      const nr = re * cw - im * sw;
      im = re * sw + im * cw;
      re = nr;
      if ((i & 1023) === 0 && Math.abs(re) + Math.abs(im) < stop) break;
    }
  }
  // はじいた瞬間：一瞬だけ立ち上がりをなめらかに（プツッという音を消す）
  const atk = Math.floor(sr * 0.004);
  for (let i = 0; i < atk && i < len; i++) out[i] *= i / atk;
  // 最後はなめらかに 0 へ
  const rel = Math.floor(sr * 0.05);
  for (let i = 0; i < rel; i++) out[len - 1 - i] *= i / rel;
  let peak = 0;
  for (let i = 0; i < Math.min(len, sr / 5); i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) for (let i = 0; i < len; i++) out[i] /= peak;
  return out;
}

/** 雑音っぽさ（スペクトルの平らさ 0〜1。きれいな音ほど 0 に近い）。テスト用 */
export function spectralFlatness(x: Float32Array, sr: number, from = 0.05, n = 4096): number {
  const s = Math.floor(from * sr);
  const seg = x.subarray(s, s + n);
  // 素朴なDFT（テスト用なので遅くてよい）を 30Hz〜8kHz の間だけ
  const mags: number[] = [];
  for (let k = Math.ceil((30 * n) / sr); k < Math.min(n / 2, (8000 * n) / sr); k++) {
    let re = 0;
    let im = 0;
    for (let i = 0; i < seg.length; i++) {
      const a = (2 * Math.PI * k * i) / n;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
      re += seg[i] * w * Math.cos(a);
      im -= seg[i] * w * Math.sin(a);
    }
    mags.push(Math.hypot(re, im) + 1e-9);
  }
  const g = Math.exp(mags.reduce((a, m) => a + Math.log(m), 0) / mags.length);
  const ar = mags.reduce((a, m) => a + m, 0) / mags.length;
  return g / ar;
}
