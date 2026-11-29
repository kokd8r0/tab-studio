// 単音モード：同時に鳴っている音を「いつでも1つだけ」にする。
// ベースやメロディのように、和音をほとんど弾かないパート向け。
//
// 1. ほぼ同時（既定 0.04 秒以内）に始まった音は、いちばん確からしい1音だけ残す。
//    ただし、残した音の 1オクターブ下（など倍音の関係にある下の音）もそこそこ鳴っていれば、
//    そちらを本物（基音）とみなす。ベースはAIが1オクターブ上と間違えやすいため。
// 2. 前の音が鳴っている途中で次の音が始まったら、前の音をそこで終わらせる（重ならないように）。
//    ただし、途中から始まった音がとても弱くて自信も低いときは、鳴り続けの雑音とみなして消す。
// 手で直した音（fixed）は消したり短くしたりしない。
import type { NoteEvent } from '../types';

export interface MonoOptions {
  /** この秒数以内に始まった音は「同時」とみなす（既定 0.04） */
  chordWindowSec?: number;
  /** 下の音（基音の候補）の強さが、選んだ音の何倍以上なら下の音にするか（既定 0.35） */
  fundamentalRatio?: number;
  /** 途中から始まった音がこれより弱い（前の音の強さに対する比）なら雑音とみなす（既定 0.4） */
  weakRatio?: number;
  /** 雑音とみなすときの「自信」の上限（既定 0.5） */
  weakConfidence?: number;
  /** 手で直した音など、動かさない音 */
  isFixed?: (n: NoteEvent) => boolean;
}

/** 倍音の関係（半音の差）：1オクターブ、1オクターブ+5度、2オクターブ */
const HARMONIC_GAPS = new Set([12, 19, 24]);

const score = (n: NoteEvent) => n.velocity * (n.confidence ?? 0.7);

export function enforceMonophonic<T extends NoteEvent>(notes: T[], opts: MonoOptions = {}): T[] {
  const win = opts.chordWindowSec ?? 0.04;
  const fundRatio = opts.fundamentalRatio ?? 0.35;
  const weakRatio = opts.weakRatio ?? 0.4;
  const weakConf = opts.weakConfidence ?? 0.5;
  const fixed = opts.isFixed ?? (() => false);

  const sorted = notes.slice().sort((a, b) => a.start - b.start || a.pitch - b.pitch);

  // 1. ほぼ同時に始まった音のかたまりから1音を選ぶ
  const picked: T[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i + 1;
    while (j < sorted.length && sorted[j].start - sorted[i].start <= win) j++;
    const group = sorted.slice(i, j);
    i = j;
    const fixedOnes = group.filter(fixed);
    if (fixedOnes.length) {
      picked.push(...fixedOnes); // 手で直した音はそのまま（和音でも残す）
      continue;
    }
    let best = group[0];
    for (const n of group) if (score(n) > score(best)) best = n;
    // 選んだ音の下に、倍音の関係にある音がそこそこ鳴っていれば、そちらが本物の音
    let lower = best;
    for (const n of group) {
      const gap = best.pitch - n.pitch;
      if (HARMONIC_GAPS.has(gap) && score(n) >= score(best) * fundRatio && n.pitch < lower.pitch) lower = n;
    }
    picked.push(lower);
  }

  // 2. 重なりをなくす
  const out: T[] = [];
  for (const n of picked) {
    const prev = out[out.length - 1];
    if (prev) {
      const prevEnd = prev.start + prev.duration;
      if (n.start < prevEnd - 1e-6) {
        const nFixed = fixed(n);
        const weak = !nFixed && n.velocity < prev.velocity * weakRatio && (n.confidence ?? 1) < weakConf;
        if (weak) continue; // 前の音の鳴り続けに混ざった雑音
        if (!fixed(prev)) {
          const d = n.start - prev.start;
          if (d > 0) out[out.length - 1] = { ...prev, duration: d };
        }
      }
    }
    out.push({ ...n });
  }
  return out;
}
