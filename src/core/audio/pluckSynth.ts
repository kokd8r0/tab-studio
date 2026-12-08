// TAB譜を鳴らすときの「弦をはじいた音」を作る。
//
// 前は雑音をくり返して弦の音にする方法（カープラス・ストロング法）だったが、
// 低い音（ベース）ほど雑音の「シャー」が長く残ってしまうので、
// 倍音（基音の2倍・3倍…の音）を重ねて作る方法にした。雑音を使わないのでザラザラしない。
// 高い倍音ほど早く消える・はじいた瞬間だけ明るい、という弦の性質をまねている。

export interface PluckOptions {
  /** 長さ（秒） */
  seconds?: number;
}

/** 1音ぶんの波形（音量は最大1にそろえる） */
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
