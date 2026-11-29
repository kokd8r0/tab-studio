// テンポ（BPM）と「1小節目の1拍目」の時刻（offset）を、検出した音から推定する
//
// 考え方（初心者向け）
// - 音の「鳴り始め（発音）」の時刻だけを使う。同時に弾いた音（ストローク）は1つの発音にまとめ、
//   強い音・和音・低い音（ベース）ほど「重み」を大きくする。
// - あるテンポ T を仮定すると、1拍の長さは P = 60 / T 秒。各発音の時刻を P で割った余り（拍の中の位置）
//   を集計すると、テンポが合っていれば発音は拍の頭・8分・16分の位置に集まる。
//   この「集まり具合」を点数にして、60〜200 BPM の中でいちばん点の高いテンポを選ぶ。
//   （オンセット強度の信号を作って拍の周期で折りたたむのと同じこと。ずれの許容幅はガウス分布でぼかす）
// - 倍・半分のテンポ（100 と 200、90 と 180 など）はどちらも「合って」しまうので、
//   ・拍の頭 > 8分 > 16分 の順に点を高くする（多くの音が拍か8分に乗るテンポを選びやすくする）
//   ・拍の頭の音が強い（アクセント）テンポを少し優先
//   ・拍の頭に音がない（すかすか）テンポは減点
//   ・100〜120 付近をゆるく優先（事前の好み）
//   で決める。3連符の関係（90 と 120 など）は、音が 8分・16分 の位置に乗らないので点が低くなる。
// - テンポは前半から少しずつ範囲を広げながら、発音時刻に直線を当てはめて（最小二乗法）細かく合わせる。
// - 1拍目がどれか（4拍子なら4通り）は、和音・ベース・長い音・コードの変わり目が多い拍を1拍目とする。
// - offset は「0秒以上でいちばん早い1拍目」。曲が弱起（アウフタクト：1拍目の前に少し音がある）で
//   始まり、その前に1小節ぶんの余裕がないときは、弱起の音は offset より前（マイナスの拍）になる。
//   （export/rhythm.ts の leadInMeasures() が、その音のために小節を前に足してくれる）
// - 前提：曲の途中でテンポがほとんど変わらないこと（このアプリは BPM が1つだけなので）。

import type { NoteEvent } from '../types';
import { chordTimeline } from './chords';

export interface TempoOptions {
  /** 探すテンポの下限（既定 60） */
  minBpm?: number;
  /** 探すテンポの上限（既定 200） */
  maxBpm?: number;
  /** 1小節の拍数（4/4 なら 4、3/4 なら 3。既定 4） */
  beatsPerBar?: number;
}

export interface TempoResult {
  /** 四分音符/分（小数第2位まで） */
  bpm: number;
  /** 1小節目の1拍目の時刻（秒、0以上） */
  offset: number;
  /** 自信 0〜1（0.4未満は信用しない、0.4〜0.7は耳で確認、0.7以上はだいたい大丈夫） */
  confidence: number;
  /**
   * 迷った別のテンポ（倍・半分・3/2・2/3 のうち、点数が最高の 75% 以上あったもの）。なければ undefined。
   * UI で「テンポが倍/半分かも？」と切り替えボタンを出すのに使える。
   */
  altBpm?: number;
}

/** 1つの発音（同時に弾いた音はまとめて1つ） */
interface Onset {
  t: number;
  /** 重み（強さの合計。ベースは1.5倍） */
  w: number;
  chord: boolean;
  bass: boolean;
  maxVel: number;
  maxDur: number;
}

/** ストロークとみなす発音時刻のずれ（秒） */
const STRUM_SEC = 0.05;
/** これより低い音（E3 = 52 未満、6弦・5弦の低いところ）をベースとみなす */
const BASS_PITCH = 52;
/** 発音時刻のずれの許容幅（ガウス分布の標準偏差、秒） */
const TOL_SEC = 0.025;
/** 1拍を何マスに分けて集計するか（48 なら 16分音符 = 12マス） */
const NB = 48;

function makeOnsets(notes: NoteEvent[]): Onset[] {
  const ns = notes.filter((n) => Number.isFinite(n.start)).slice().sort((a, b) => a.start - b.start);
  const out: Onset[] = [];
  let g: NoteEvent[] = [];
  const flush = () => {
    if (!g.length) return;
    let w = 0;
    let tw = 0;
    let ts = 0;
    for (const n of g) {
      const v = n.velocity > 0 ? n.velocity : 0.5;
      const wi = v * (n.pitch < BASS_PITCH ? 1.5 : 1);
      w += wi;
      tw += v;
      ts += v * n.start;
    }
    out.push({
      t: ts / tw, // 強さで重みをつけた平均の時刻
      w,
      chord: new Set(g.map((n) => Math.round(n.pitch))).size >= 3,
      bass: Math.min(...g.map((n) => n.pitch)) < BASS_PITCH,
      maxVel: Math.max(...g.map((n) => n.velocity)),
      maxDur: Math.max(...g.map((n) => n.duration)),
    });
    g = [];
  };
  for (const n of ns) {
    if (g.length && n.start - g[0].start > STRUM_SEC) flush();
    g.push(n);
  }
  flush();
  return out;
}

/** 100〜120 付近をゆるく優先する「事前の好み」（範囲内 95〜125 は 1、離れるほど小さく） */
function tempoPrior(bpm: number): number {
  const lo = 95;
  const hi = 125;
  const d = bpm < lo ? Math.log2(lo / bpm) : bpm > hi ? Math.log2(bpm / hi) : 0;
  return Math.exp(-0.5 * (d / 0.7) ** 2);
}

interface FoldResult {
  /** 総合点（テンポ選びに使う） */
  score: number;
  /** 拍の頭の位置（0〜NB-1 マス。時刻 = マス/NB × P + 整数×P） */
  phaseBin: number;
  /** 音が 拍・8分・16分 に乗っている割合（ずれた音は減点）。自信の計算に使う */
  align: number;
}

/**
 * 発音 onsets[i0..i1) を拍の長さ P 秒で折りたたみ、拍の頭の位置ごとに点数をつけて最高のものを返す。
 * span = この範囲の長さ（秒）。拍の頭がどのくらい埋まっているかの計算に使う。
 */
function fold(onsets: Onset[], i0: number, i1: number, P: number, span: number): FoldResult {
  const H = new Float64Array(NB); // 重みの合計
  const C = new Float64Array(NB); // 発音の数
  let W = 0;
  let N = 0;
  for (let i = i0; i < i1; i++) {
    const o = onsets[i];
    let u = (o.t / P) % 1;
    if (u < 0) u += 1;
    u *= NB;
    const b0 = Math.floor(u) % NB;
    const fr = u - Math.floor(u);
    const b1 = (b0 + 1) % NB;
    H[b0] += o.w * (1 - fr);
    H[b1] += o.w * fr;
    C[b0] += 1 - fr;
    C[b1] += fr;
    W += o.w;
    N++;
  }
  if (N === 0 || W <= 0) return { score: 0, phaseBin: 0, align: 0 };

  // ぼかし（ずれの許容）。山の高さ 1 のガウス関数で、近くの音の重みを足し合わせる
  const sig = Math.max(0.5, (TOL_SEC / P) * NB);
  const r = Math.min(Math.ceil(3 * sig), NB / 2 - 1);
  const k = new Float64Array(2 * r + 1);
  for (let d = -r; d <= r; d++) k[d + r] = Math.exp(-(d * d) / (2 * sig * sig));
  const Hs = new Float64Array(NB);
  const Cs = new Float64Array(NB);
  for (let j = 0; j < NB; j++) {
    let h = 0;
    let c = 0;
    for (let d = -r; d <= r; d++) {
      const idx = (j + d + NB) % NB;
      h += H[idx] * k[d + r];
      c += C[idx] * k[d + r];
    }
    Hs[j] = h;
    Cs[j] = c;
  }

  const nBeats = Math.max(1, span / P);
  const meanAll = W / N;
  let best: FoldResult = { score: -Infinity, phaseBin: 0, align: 0 };
  for (let p = 0; p < NB; p++) {
    const eb = Hs[p]; // 拍の頭
    const e8 = Hs[(p + NB / 2) % NB]; // 裏拍（8分）
    const e16 = Hs[(p + NB / 4) % NB] + Hs[(p + (3 * NB) / 4) % NB]; // 16分
    const on = Math.min(W, eb + e8 + e16);
    const off = W - on;
    const align = (eb + 0.9 * e8 + 0.7 * e16 - 0.5 * off) / W;
    // 拍の頭の音が平均より強いか（アクセント）
    const meanBeat = Cs[p] > 0.5 ? eb / Cs[p] : meanAll;
    const acc = Math.pow(Math.min(2, Math.max(0.5, meanBeat / meanAll)), 0.35);
    // 拍の頭がどのくらい埋まっているか
    const fill = Math.min(1, Cs[p] / nBeats);
    const score = align * acc * (0.4 + 0.6 * fill);
    if (score > best.score) best = { score, phaseBin: p, align: (on - 0.5 * off) / W };
  }
  return best;
}

/** 時刻 t 以上の最初の発音の番号 */
function lowerBound(onsets: Onset[], t: number): number {
  let lo = 0;
  let hi = onsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (onsets[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 検出した音からテンポと1小節目の頭の時刻を推定する。
 * 音が少なすぎる（発音が4つ未満）ときは { bpm: 120, offset: 最初の音, confidence: 0 }。
 */
export function estimateTempoAndOffset(notes: NoteEvent[], opts: TempoOptions = {}): TempoResult {
  const minBpm = opts.minBpm ?? 60;
  const maxBpm = opts.maxBpm ?? 200;
  const B = Math.max(1, Math.round(opts.beatsPerBar ?? 4));
  const onsets = makeOnsets(notes);
  if (onsets.length < 4) {
    return { bpm: 120, offset: Math.max(0, onsets[0]?.t ?? 0), confidence: 0 };
  }
  const first = onsets[0].t;
  const last = onsets[onsets.length - 1].t;

  // ── 1. おおまかなテンポ：8秒ずつの窓に分けて、窓ごとの点数を合計する（途中の少しのゆれに強くなる）
  const WL = 8;
  const HOP = 4;
  let wins: { i0: number; i1: number; span: number; W: number }[] = [];
  for (let s = first; ; s += HOP) {
    const e = s + WL;
    const i0 = lowerBound(onsets, s - 1e-9);
    const i1 = lowerBound(onsets, e);
    if (i1 - i0 >= 3) {
      let W = 0;
      for (let i = i0; i < i1; i++) W += onsets[i].w;
      const span = Math.min(e, last) - Math.max(s, first) + 0.1;
      wins.push({ i0, i1, span: Math.max(span, 0.5), W });
    }
    if (e >= last) break;
  }
  if (wins.length > 16) {
    // 長い曲は窓を間引く（計算時間を抑える）
    const step = wins.length / 16;
    wins = Array.from({ length: 16 }, (_, i) => wins[Math.floor(i * step)]);
  }
  const Wsum = wins.reduce((a, w) => a + w.W, 0);

  const cands: { bpm: number; s: number }[] = [];
  for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += 0.25) {
    const P = 60 / bpm;
    let acc = 0;
    for (const w of wins) acc += w.W * fold(onsets, w.i0, w.i1, P, w.span).score;
    cands.push({ bpm, s: (acc / Wsum) * tempoPrior(bpm) });
  }
  let bestC = cands[0];
  for (const c of cands) if (c.s > bestC.s) bestC = c;
  // 2番目の候補（いちばん良い候補から4%以上離れたもの）。倍・半分テンポとの迷い具合を見る
  let second = 0;
  for (const c of cands) if (Math.abs(c.bpm / bestC.bpm - 1) > 0.04) second = Math.max(second, c.s);
  const margin = bestC.s > 0 ? Math.max(0, 1 - second / bestC.s) : 0;
  // 倍・半分などの関係にあるテンポで、点数が近いもの
  let alt: { ratio: number; s: number } | null = null;
  for (const ratio of [2, 0.5, 1.5, 2 / 3]) {
    const target = bestC.bpm * ratio;
    if (target < minBpm - 1 || target > maxBpm + 1) continue;
    let s = 0;
    for (const c of cands) if (Math.abs(c.bpm / target - 1) <= 0.02) s = Math.max(s, c.s);
    if (s >= 0.75 * bestC.s && (!alt || s > alt.s)) alt = { ratio, s };
  }

  // ── 2. 細かく合わせる：前半から範囲を広げながら、16分の目盛りに直線を当てはめる
  let P = 60 / bestC.bpm;
  const early = lowerBound(onsets, first + 16);
  let a = (fold(onsets, 0, Math.max(early, Math.min(onsets.length, 4)), P, Math.min(16, last - first + 0.1)).phaseBin / NB) * P;
  for (const horizon of [10, 20, 40, 80, 160, Infinity]) {
    const iEnd = lowerBound(onsets, first + horizon + 1e-9);
    const q = P / 4;
    const tol = Math.min(0.04, q * 0.35);
    let sw = 0, sm = 0, st = 0, smm = 0, smt = 0;
    let mMin = Infinity, mMax = -Infinity;
    for (let i = 0; i < iEnd; i++) {
      const o = onsets[i];
      const m = Math.round((o.t - a) / q);
      const res = o.t - a - m * q;
      if (Math.abs(res) > tol) continue;
      const w = o.w;
      sw += w; sm += w * m; st += w * o.t; smm += w * m * m; smt += w * m * o.t;
      mMin = Math.min(mMin, m); mMax = Math.max(mMax, m);
    }
    const den = sw * smm - sm * sm;
    if (sw > 0 && mMax - mMin >= 8 && Math.abs(den) > 1e-12) {
      const b = (sw * smt - sm * st) / den;
      const a2 = (st - b * sm) / sw;
      if (Math.abs((4 * b) / P - 1) < 0.03) {
        P = 4 * b;
        a = a2;
      }
    }
    if (iEnd >= onsets.length) break;
  }

  // 拍の頭を16分ずらした位置と間違えていないか、前半30秒で確かめ直す
  const i30 = Math.max(4, lowerBound(onsets, first + 30));
  const span30 = Math.min(30, last - first) + 0.1;
  const fe = fold(onsets, 0, Math.min(i30, onsets.length), P, span30);
  const phaseE = (fe.phaseBin / NB) * P;
  let bestShift = 0;
  let bestDist = Infinity;
  for (let j = 0; j < 4; j++) {
    const cand = a + (j * P) / 4;
    let d = Math.abs(((cand - phaseE) % P + P) % P);
    d = Math.min(d, P - d);
    if (d < bestDist) { bestDist = d; bestShift = j; }
  }
  a += (bestShift * P) / 4;

  // ── 3. 1拍目を決める：和音・ベース・長い音・コードの変わり目が多い拍
  const chordStarts = chordTimeline(notes).map((c) => c.start);
  const tolB = Math.min(0.05, 0.15 * P);
  const kStart = Math.floor((first - a) / P) - 1;
  const kEnd = Math.min(Math.ceil((last - a) / P) + 1, kStart + 600);
  const sumB = new Float64Array(B);
  const cntB = new Float64Array(B);
  let ci = 0;
  for (let k = kStart; k <= kEnd; k++) {
    const tau = a + k * P;
    let accent = 0;
    for (let i = lowerBound(onsets, tau - tolB); i < onsets.length && onsets[i].t <= tau + tolB; i++) {
      const o = onsets[i];
      const v = o.maxVel + (o.chord ? 0.6 : 0) + (o.bass ? 0.8 : 0) + (o.maxDur >= 1.5 * P ? 0.4 : 0);
      accent = Math.max(accent, v);
    }
    while (ci < chordStarts.length && chordStarts[ci] < tau - tolB) ci++;
    if (ci < chordStarts.length && chordStarts[ci] <= tau + tolB) accent += 1.2;
    const b = ((k % B) + B) % B;
    sumB[b] += accent;
    cntB[b] += 1;
  }
  let db = 0;
  const avg = Array.from(sumB, (s, i) => (cntB[i] ? s / cntB[i] : 0));
  for (let i = 1; i < B; i++) if (avg[i] > avg[db]) db = i;
  const sortedAvg = avg.slice().sort((x, y) => y - x);
  const dm = B > 1 && sortedAvg[0] > 0 ? (sortedAvg[0] - sortedAvg[1]) / sortedAvg[0] : 1;

  // 0秒以上でいちばん早い1拍目（ほんの少しマイナスなら 0 にする）
  const bar = B * P;
  let off = a + db * P;
  off -= Math.floor((off + 0.03) / bar) * bar;
  off = Math.max(0, off);

  // ── 4. 自信
  const fg = fold(onsets, 0, onsets.length, P, last - first + 0.1);
  // 拍に乗っている割合。でたらめな音でも偶然 0.3 くらいにはなるので、1.5乗して低い値をより低くする
  const align = Math.pow(Math.max(0, Math.min(1, fg.align)), 1.5);
  const countF = Math.min(1, onsets.length / 12);
  const octF = 0.6 + 0.4 * Math.min(1, 4 * margin);
  const dbF = B > 1 ? 0.7 + 0.3 * Math.min(1, 3 * dm) : 1;
  const confidence = Math.max(0, Math.min(1, align * countF * octF * dbF));

  const bpm = Math.round((60 / P) * 100) / 100;
  const result: TempoResult = {
    bpm,
    offset: Math.round(off * 1000) / 1000,
    confidence: Math.round(confidence * 100) / 100,
  };
  if (alt) result.altBpm = Math.round(bpm * alt.ratio * 100) / 100;
  return result;
}
