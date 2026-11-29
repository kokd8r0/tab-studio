// 写真・PDFの1ページを、段（システム）の切れ目で何切れかに分ける。
// Claude に送る画像は約120万画素に縮められるので、1ページを丸ごと送ると細い旗や連桁がつぶれる。
// 段と段のあいだの「何も書いていない帯」でだけ切るので、小節が途中で切れることはない。

/** 各行の「インクの量」（0〜1）から、切る位置（y）を決める。k = 目標の切れ数 */
export function planCuts(rowInk: ArrayLike<number>, k: number): number[] {
  const h = rowInk.length;
  if (k <= 1 || h < 50) return [];
  const blank = (y: number) => rowInk[y] < 0.004;
  // 何も書いていない帯を集める（上下の余白は除く）
  const runs: { a: number; b: number }[] = [];
  let y = 0;
  while (y < h && blank(y)) y++;
  const top = y;
  let bottom = h - 1;
  while (bottom > top && blank(bottom)) bottom--;
  for (y = top; y <= bottom; ) {
    if (blank(y)) {
      const a = y;
      while (y <= bottom && blank(y)) y++;
      runs.push({ a, b: y });
    } else y++;
  }
  if (!runs.length) return [];
  const maxLen = Math.max(...runs.map((r) => r.b - r.a));
  // 段の切れ目らしい、ある程度太い帯だけを候補にする
  const cands = runs.filter((r) => r.b - r.a >= Math.max(4, maxLen * 0.5)).map((r) => Math.round((r.a + r.b) / 2));
  if (!cands.length) return [];
  const target = (bottom - top) / k;
  const cuts: number[] = [];
  let from = top;
  for (let i = 0; i < k - 1; i++) {
    const want = from + target;
    // 目標の高さにいちばん近い候補（前の切れ目より下）
    let best: number | null = null;
    for (const c of cands) {
      if (c <= from + target * 0.35) continue;
      if (best === null || Math.abs(c - want) < Math.abs(best - want)) best = c;
    }
    if (best === null || best >= bottom - target * 0.35) break;
    cuts.push(best);
    from = best;
  }
  return cuts;
}

/** 何切れにするか：縮められても今の細かさを保てるくらい（最大4） */
export function stripCount(width: number, height: number, budget = 1.2e6): number {
  return Math.max(1, Math.min(4, Math.round((width * height) / budget)));
}
