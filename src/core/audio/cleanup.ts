// 解析結果のおそうじ。
// 弦が鳴り続けていると、AIが「同じ音をもう一度弾いた」と勘違いすることがある（ゴースト）。
// 「同じ高さの音が終わった直後に、前より弱い同じ音が始まる」ものは、弾き直しではなく
// 鳴り続けとみなして、前の音にくっつける（長さをのばす）。
// ※ 解析そのもの（notesFromRaw の removeGhosts、既定 ON）で、AIの「出だしの強さ」も見て
//   もっと安全に同じことをするようになった。こちらは強さだけで判断するので、本物の連打も消すことがある。
import type { NoteEvent } from '../types';

export interface MergeOptions {
  /** 前の音の終わりと次の音の始まりがこの秒数以内なら「続いている」とみなす（既定 0.05） */
  gapSec?: number;
  /** 次の音の強さが前の音の何倍未満なら鳴り続けとみなすか（既定 0.92） */
  ratio?: number;
}

export function mergeRetriggers(notes: NoteEvent[], opts: MergeOptions = {}): NoteEvent[] {
  const gap = opts.gapSec ?? 0.05;
  const ratio = opts.ratio ?? 0.92;
  const sorted = notes.slice().sort((a, b) => a.start - b.start);
  // 音の高さごとに「いま続いている音」とその最初の強さを覚えておく
  const active = new Map<number, { note: NoteEvent; vel: number }>();
  const out: NoteEvent[] = [];
  for (const n of sorted) {
    const a = active.get(n.pitch);
    if (a) {
      const end = a.note.start + a.note.duration;
      if (n.start >= end - gap && n.start <= end + gap && n.velocity < a.vel * ratio) {
        a.note.duration = Math.max(end, n.start + n.duration) - a.note.start;
        continue;
      }
    }
    const copy = { ...n };
    out.push(copy);
    active.set(n.pitch, { note: copy, vel: n.velocity });
  }
  return out;
}
