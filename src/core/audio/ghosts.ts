// ゴースト（ニセの音）を取り除くフィルタ。
//
// Basic Pitch はよく次の2種類のニセの音を出す:
//  (a) 鳴り続けの「弾き直し」… 弦が鳴っている間に、別の弦を弾いた瞬間の衝撃で
//      同じ高さの音がもう一度「出だし」として検出される。前の音はそこで切れてしまう。
//      → 本物の弾き直しより「出だしの強さ（onsetPeak）」が弱いので、前の音にくっつけ直す（長さをのばす）。
//  (b) 倍音のゴースト … 低い音の倍音（+12 = 1オクターブ上、+19 = オクターブ+5度、+24、+28）が
//      同時に「別の音」として出る。もとの音よりずっと弱い。
//  (c) とても短くて弱い音（雑音など）。
//
// 本物の音を消さないことを最優先にして、どれも「はっきりゴーストと言える時だけ」消す。
// 迷うものは消さずに残し、confidence.ts の「確からしさ」を低くして画面で「要確認」にする。
//
// ※ 同じ音を4回続けて弾き直す（同音連打）・同じコードを続けて弾くのは本物。
//   (a) は「同じ瞬間に、鳴っていなかった新しい音が強く始まった（＝その衝撃が原因）」ときだけ働くので、
//   単音の連打や、コードの弾き直し（全部の音が同時に弾き直される）は消さない。
import type { FrameNote, RawOutput } from './postprocess';
import { MIDI_OFFSET } from './postprocess';

export interface GhostOptions {
  /** 音が続いている判定のしきい値（TranscribeOptions.frameThreshold と同じ値を渡す） */
  frameThresh: number;
  /** 消した/まとめた音を知らせる（評価・デバッグ用） */
  onRemove?: (n: FrameNote, reason: 'retrigger' | 'harmonic' | 'weak', by?: FrameNote) => void;
}

/** 倍音とみなす音程（半音）: 2倍音=+12, 3倍音=+19, 4倍音=+24, 5倍音=+28 */
export const HARMONIC_INTERVALS = [12, 19, 24, 28];

/** 各判定のしきい値（変えるときは scripts/eval-transcribe.ts で同音連打クリップの再現率100%を確認すること） */
export const GHOST_PARAMS = {
  /** (a) 「同時」とみなすずれ（フレーム、1フレーム≒11.6ms） */
  triggerFrames: 2,
  /** (a) 弾き直しの出だしの強さが、もとの音の何倍未満ならゴースト候補か */
  retriggerOnsetRatio: 0.85,
  /** (a) これ以上の出だしの強さがあれば本物の弾き直しとみなす（絶対値） */
  retriggerOnsetMax: 0.8,
  /** (a) 原因になった新しい音は、ゴースト候補よりこれだけ出だしが強いこと */
  triggerMargin: 0.1,
  /**
   * (a) 原因の音が「同じ高さの弾き直し」の場合は、出だしがこれ以上強く、もとの強さのこの倍率以上のときだけ原因と認める
   * （同じコードを続けて弾いたとき、弱めに弾き直した低音を消さないため）
   */
  strongRepickOnset: 0.9,
  strongRepickRatio: 0.9,
  /** (a) 原因の音が「鳴っている音の倍音で、強さがこの倍率以下」なら、それ自体ゴーストかもしれないので原因と認めない */
  triggerHarmonicRatio: 0.6,
  /** (a) 原因の音が見当たらないときは、出だしがもとの音のこの倍率未満のときだけゴースト */
  lonelyOnsetRatio: 0.5,
  /** (b) 倍音ゴーストの「同時」（フレーム） */
  harmonicFrames: 1,
  /** (b) 1オクターブ上（+12）: 強さ（velocity）がもとの音の何倍以下なら倍音ゴーストか（2倍音はいちばん強く出やすい） */
  harmonicAmpRatio: 0.6,
  /** (b) +19/+24/+28: 同じく何倍以下か（低音＋12度上のメロディなど本物もあるので厳しめ） */
  harmonicAmpRatioOther: 0.5,
  /** (b) 強さの上限（これより強い音は消さない） */
  harmonicAmpMax: 0.45,
  /** (c) 短い（フレーム数以下）・弱い・出だしも弱い音を消す */
  weakMaxFrames: 8,
  weakMaxAmp: 0.33,
  weakMaxOnset: 0.6,
};

const endOf = (n: FrameNote) => n.startFrame + n.durationFrames;

/**
 * ゴーストを取り除いた新しい配列を返す（入力は書き換えない）。
 * @param notes extractNoteFrames の結果
 * @param raw  AIの生の出力（音が途切れずに続いていたかを確かめるのに使う）
 */
export function removeGhostNotes(notes: FrameNote[], raw: RawOutput, o: GhostOptions): FrameNote[] {
  const P = GHOST_PARAMS;
  const list = notes.map((n) => ({ ...n })).sort((a, b) => a.startFrame - b.startFrame || a.pitchMidi - b.pitchMidi);

  // --- 同じ高さの「直前の音」がまだ鳴っていたか（＝弾き直し候補か）を調べる ---
  const parentOf = new Map<FrameNote, FrameNote>();
  {
    const last = new Map<number, FrameNote>();
    for (const n of list) {
      const a = last.get(n.pitchMidi);
      if (a && a.startFrame < n.startFrame && endOf(a) >= n.startFrame - 1) parentOf.set(n, a);
      last.set(n.pitchMidi, n);
    }
  }
  /** 直前まで途切れずに鳴っていたか（出だし直前の3フレームの確率がしきい値以上） */
  const continuous = (n: FrameNote) => {
    const c = n.pitchMidi - MIDI_OFFSET;
    for (let f = n.startFrame - 3; f < n.startFrame; f++) {
      if (f < 0 || (raw.frames[f]?.[c] ?? 0) < o.frameThresh) return false;
    }
    return true;
  };
  /** 鳴っている別の音の「弱い倍音」か（それ自体がゴーストかもしれない音） */
  const weakHarmonic = (n: FrameNote) =>
    list.some(
      (m) =>
        m !== n &&
        HARMONIC_INTERVALS.includes(n.pitchMidi - m.pitchMidi) &&
        m.startFrame <= n.startFrame + P.triggerFrames &&
        endOf(m) > n.startFrame &&
        n.amplitude <= P.triggerHarmonicRatio * m.amplitude,
    );
  /** 「新しく始まった本物らしい音」= 同じ高さの音が鳴っていなかった音で、弱い倍音でもない */
  const fresh = (n: FrameNote) => !parentOf.has(n) && !weakHarmonic(n);

  // --- (a) 鳴り続けのニセの弾き直し → 前の音にまとめる ---
  const removed = new Set<FrameNote>();
  const mergedInto = new Map<FrameNote, FrameNote>(); // まとめた先（連続してまとめるとき用）
  const root = (n: FrameNote): FrameNote => {
    let r = n;
    while (mergedInto.has(r)) r = mergedInto.get(r)!;
    return r;
  };
  // 「途切れずに鳴り続けている同じ高さの音の並び」の中で、いちばん強い出だし（＝もとの弾いた強さ）
  const attackRef = new Map<FrameNote, number>();
  for (const n of list) {
    const a = parentOf.get(n);
    attackRef.set(n, a ? Math.max(attackRef.get(a) ?? 0, a.onsetPeak) : n.onsetPeak);
  }
  /** はっきりした弾き直し（出だしが強く、もとの強さと同じくらい）か */
  const strongRepick = (t: FrameNote) =>
    parentOf.has(t) &&
    !weakHarmonic(t) &&
    t.onsetPeak >= P.strongRepickOnset && t.onsetPeak >= P.strongRepickRatio * (attackRef.get(t) ?? 0);
  for (const r of list) {
    const a0 = parentOf.get(r);
    if (!a0) continue;
    const a = root(a0);
    if (!continuous(r)) continue;
    const ratio = r.onsetPeak / Math.max(1e-6, attackRef.get(r) ?? a.onsetPeak);
    // 原因になった「別の音のはっきりした出だし」が同時にあるか
    const trigger = list.find(
      (t) =>
        t !== r &&
        t.pitchMidi !== r.pitchMidi &&
        !removed.has(t) &&
        Math.abs(t.startFrame - r.startFrame) <= P.triggerFrames &&
        (fresh(t) || strongRepick(t)) &&
        t.onsetPeak >= r.onsetPeak + P.triggerMargin,
    );
    const ghost = trigger
      ? ratio < P.retriggerOnsetRatio && r.onsetPeak < P.retriggerOnsetMax
      : ratio < P.lonelyOnsetRatio;
    if (!ghost) continue;
    // 前の音をのばして、ゴーストの終わりまで続いていたことにする。強さは長さで重みづけした平均
    const newEnd = Math.max(endOf(a), endOf(r));
    const newDur = newEnd - a.startFrame;
    const overlap = Math.max(0, endOf(a) - r.startFrame);
    const addLen = Math.max(0, endOf(r) - r.startFrame - overlap);
    a.amplitude = (a.amplitude * a.durationFrames + r.amplitude * addLen) / Math.max(1, a.durationFrames + addLen);
    a.durationFrames = newDur;
    removed.add(r);
    mergedInto.set(r, a);
    o.onRemove?.(r, 'retrigger', trigger ?? a);
  }
  let kept = list.filter((n) => !removed.has(n));

  // --- (b) 倍音のゴースト ---
  const H = HARMONIC_INTERVALS;
  const near = (a: FrameNote, b: FrameNote, fr: number) => Math.abs(a.startFrame - b.startFrame) <= fr;
  const harmonicRemoved = new Set<FrameNote>();
  for (const g of kept) {
    if (g.amplitude > P.harmonicAmpMax) continue;
    const parent = kept.find(
      (p) =>
        p !== g &&
        H.includes(g.pitchMidi - p.pitchMidi) &&
        near(p, g, P.harmonicFrames) &&
        g.amplitude <= (g.pitchMidi - p.pitchMidi === 12 ? P.harmonicAmpRatio : P.harmonicAmpRatioOther) * p.amplitude &&
        endOf(g) <= endOf(p) + 3,
    );
    if (!parent) continue;
    // 同時に「倍音では説明できない別の音」（＝コードの一部）があるならコードとみなし、消さない
    const cluster = kept.filter((n) => near(n, parent, 3));
    const explained = (n: FrameNote) =>
      cluster.some((m) => m !== n && H.includes(n.pitchMidi - m.pitchMidi) && m.amplitude > n.amplitude);
    const chord = cluster.some((n) => n !== g && n !== parent && !explained(n));
    if (chord) continue;
    harmonicRemoved.add(g);
    o.onRemove?.(g, 'harmonic', parent);
  }
  kept = kept.filter((n) => !harmonicRemoved.has(n));

  // --- (c) とても短くて弱い音 ---
  kept = kept.filter((n) => {
    const weak = n.durationFrames <= P.weakMaxFrames && n.amplitude < P.weakMaxAmp && n.onsetPeak < P.weakMaxOnset;
    if (weak) o.onRemove?.(n, 'weak');
    return !weak;
  });
  return kept;
}
