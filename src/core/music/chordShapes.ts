// コードの押さえ方（ダイアグラム）を決める。
// ギター：よく使うオープンコードがあればそれ、なければセーハ（6弦ルートのEの形・5弦ルートのAの形の低い方）。
// ベース：ルート・5度・オクターブの形（4弦か3弦にルート）。
// カポがあるときは、カポから数えた形（「カポ2：Gの形」）にする。
import type { ChordSym } from './chordRec';

export interface Shape {
  /** 太い弦から細い弦への順（ギターは6弦→1弦）。-1 = 弾かない、0 = 開放、それ以外はフレット（カポからの数） */
  frets: number[];
  /** ポジションマーク（指で押さえる所の目安の、いちばん上のフレット） */
  baseFret: number;
  /** セーハ（人差し指で全部押さえる）フレットと弦の範囲（frets の添字） */
  barre?: { fret: number; from: number; to: number };
  /** ルートの弦（frets の添字） */
  rootIdx: number;
}

type Q = string;
// 開放弦を使う形（6弦→1弦）
const OPEN: Record<string, number[]> = {
  'C:': [-1, 3, 2, 0, 1, 0],
  'C:7': [-1, 3, 2, 3, 1, 0],
  'C:maj7': [-1, 3, 2, 0, 0, 0],
  'D:': [-1, -1, 0, 2, 3, 2],
  'D:m': [-1, -1, 0, 2, 3, 1],
  'D:7': [-1, -1, 0, 2, 1, 2],
  'D:m7': [-1, -1, 0, 2, 1, 1],
  'D:maj7': [-1, -1, 0, 2, 2, 2],
  'D:sus4': [-1, -1, 0, 2, 3, 3],
  'E:': [0, 2, 2, 1, 0, 0],
  'E:m': [0, 2, 2, 0, 0, 0],
  'E:7': [0, 2, 0, 1, 0, 0],
  'E:m7': [0, 2, 0, 0, 0, 0],
  'E:maj7': [0, 2, 1, 1, 0, 0],
  'E:sus4': [0, 2, 2, 2, 0, 0],
  'G:': [3, 2, 0, 0, 0, 3],
  'G:7': [3, 2, 0, 0, 0, 1],
  'G:maj7': [3, 2, 0, 0, 0, 2],
  'A:': [-1, 0, 2, 2, 2, 0],
  'A:m': [-1, 0, 2, 2, 1, 0],
  'A:7': [-1, 0, 2, 0, 2, 0],
  'A:m7': [-1, 0, 2, 0, 1, 0],
  'A:maj7': [-1, 0, 2, 1, 2, 0],
  'A:sus4': [-1, 0, 2, 2, 3, 0],
  'B:7': [-1, 2, 1, 2, 0, 2],
};
const OPEN_PC: Record<string, number> = { C: 0, D: 2, E: 4, G: 7, A: 9, B: 11 };

// セーハの形（ルートのフレット r からの差）。null = 弾かない
const E_SHAPE: Record<Q, (number | null)[]> = {
  '': [0, 2, 2, 1, 0, 0],
  m: [0, 2, 2, 0, 0, 0],
  '7': [0, 2, 0, 1, 0, 0],
  m7: [0, 2, 0, 0, 0, 0],
  maj7: [0, null, 1, 1, 0, null],
  sus4: [0, 2, 2, 2, 0, 0],
  dim: [0, null, 2, 0, -1, null],
};
const A_SHAPE: Record<Q, (number | null)[]> = {
  '': [null, 0, 2, 2, 2, 0],
  m: [null, 0, 2, 2, 1, 0],
  '7': [null, 0, 2, 0, 2, 0],
  m7: [null, 0, 2, 0, 1, 0],
  maj7: [null, 0, 2, 1, 2, 0],
  sus4: [null, 0, 2, 2, 3, 0],
  dim: [null, 0, 1, 2, 1, null],
};

function fromRel(rel: (number | null)[], r: number, rootIdx: number): Shape {
  const frets = rel.map((x) => (x === null ? -1 : r + x));
  const played = frets.map((f, i) => ({ f, i })).filter((x) => x.f >= 0);
  const minF = Math.min(...played.map((x) => x.f));
  // r のフレットを2本以上で押さえるならセーハ
  const atR = played.filter((x) => x.f === r);
  // いちばん細い（弾く）弦も r のときだけセーハ
  const last = played[played.length - 1];
  const barre = r > 0 && atR.length >= 2 && last.f === r ? { fret: r, from: atR[0].i, to: last.i } : undefined;
  return { frets, baseFret: Math.max(1, minF), barre, rootIdx };
}

/** ギター（標準チューニング）の押さえ方。capo があればカポから数えた形 */
export function guitarShape(c: ChordSym, capo = 0): Shape {
  const pc = (((c.root - capo) % 12) + 12) % 12;
  const q = QUALITY_FALLBACK[c.q] ?? c.q;
  for (const [k, frets] of Object.entries(OPEN)) {
    const [l, qq] = k.split(':');
    if (OPEN_PC[l] === pc && qq === q) {
      const rootIdx = frets.findIndex((f, i) => f >= 0 && (([40, 45, 50, 55, 59, 64][i] + f) % 12) === pc);
      return { frets: frets.slice(), baseFret: 1, rootIdx: Math.max(0, rootIdx) };
    }
  }
  const r6 = (pc - 4 + 12) % 12 || 12;
  const r5 = (pc - 9 + 12) % 12 || 12;
  const useE = r6 <= r5 ? r6 <= 9 : r5 > 9;
  return useE ? fromRel(E_SHAPE[q] ?? E_SHAPE[''], r6, 0) : fromRel(A_SHAPE[q] ?? A_SHAPE[''], r5, 1);
}

const QUALITY_FALLBACK: Record<string, string> = {};

/** ベース（4弦 E A D G、または5弦 B E A D G）：ルート・5度・オクターブ */
export function bassShape(c: ChordSym, strings = 4, capo = 0): Shape {
  const pc = (((c.root - capo) % 12) + 12) % 12;
  // 太い弦から：5弦は B(11) E(4) A(9) D(2) G(7)、4弦は E A D G
  const open = strings >= 5 ? [11, 4, 9, 2, 7] : [4, 9, 2, 7];
  const n = open.length;
  // ルートを低い2本（5弦ベースは E と A）のどちらかに、低いフレットで
  const base = strings >= 5 ? 1 : 0;
  const cand = [base, base + 1].map((i) => ({ i, f: (pc - open[i] + 12) % 12 }));
  const { i, f } = cand.sort((a, b) => a.f - b.f)[0];
  const frets = new Array(n).fill(-1);
  frets[i] = f;
  if (i + 1 < n) frets[i + 1] = f + (c.q === 'dim' ? 1 : 2); // 5度（dim は減5度）
  if (i + 2 < n) frets[i + 2] = f + 2; // オクターブ
  return { frets, baseFret: Math.max(1, Math.min(...frets.filter((x) => x > 0), 99)), rootIdx: i };
}

/** 形の中の、いちばん大きいフレット（図を何フレットぶん描くかの目安） */
export function shapeSpan(s: Shape): { lo: number; hi: number } {
  const ps = s.frets.filter((f) => f > 0);
  if (!ps.length) return { lo: 1, hi: 4 };
  const lo = Math.min(...ps);
  const hi = Math.max(...ps);
  return lo <= 3 && hi <= 4 ? { lo: 1, hi: 4 } : { lo, hi: Math.max(hi, lo + 3) };
}
