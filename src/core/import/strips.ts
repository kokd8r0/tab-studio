// 写真・PDFの楽譜を、Claude に送る画像に分ける。
// Claude に送る画像は約120万画素に縮められるので、1ページを丸ごと送ると細い旗や連桁がつぶれる。
// そこで、段（システム）のかたまり（帯）を見つけて、何も書いていない所でだけ切り、
// 120万画素に収まるぶんだけ帯を縦に詰めて1枚にする（ページをまたいでもよい）。
// こうすると、まばらな楽譜でも送る枚数が少なく、細かさも保てる。

export interface Band {
  a: number;
  b: number;
}

/**
 * 各行の「インクの量」（0〜1）から、段のかたまり（帯）を見つける。
 * 段と段のあいだの太い空白でだけ区切る（五線とTABのあいだ、TABとリズムの棒のあいだなどの細い空白では区切らない）。
 */
export function findBands(rowInk: ArrayLike<number>): Band[] {
  const h = rowInk.length;
  const blank = (y: number) => rowInk[y] < 0.004;
  let top = 0;
  while (top < h && blank(top)) top++;
  let bottom = h - 1;
  while (bottom > top && blank(bottom)) bottom--;
  if (top >= bottom) return [];
  const runs: Band[] = [];
  for (let y = top; y <= bottom; ) {
    if (blank(y)) {
      const a = y;
      while (y <= bottom && blank(y)) y++;
      runs.push({ a, b: y });
    } else y++;
  }
  const maxLen = runs.length ? Math.max(...runs.map((r) => r.b - r.a)) : 0;
  const thr = Math.max(6, maxLen * 0.5);
  const gaps = runs.filter((r) => r.b - r.a >= thr);
  const bands: Band[] = [];
  let a = top;
  for (const g of gaps) {
    bands.push({ a, b: g.a });
    a = g.b;
  }
  bands.push({ a, b: bottom + 1 });
  // とても低い帯（段の下のリズムの棒だけ、など）は、前の帯にくっつける
  const hs = bands.map((x) => x.b - x.a).sort((x, y) => x - y);
  const med = hs[Math.floor(hs.length / 2)] ?? 0;
  for (let i = bands.length - 1; i >= 0 && bands.length > 1; i--) {
    if (bands[i].b - bands[i].a >= med * 0.35) continue;
    if (i > 0) {
      bands[i - 1].b = bands[i].b;
      bands.splice(i, 1);
    } else {
      bands[1].a = bands[0].a;
      bands.splice(0, 1);
    }
  }
  // 上下に少し余白をつける（切り口に線がかからないように）
  return bands.map((bd, i) => {
    const prevGap = i === 0 ? bd.a : bd.a - bands[i - 1].b;
    const nextGap = i === bands.length - 1 ? h - bd.b : bands[i + 1].a - bd.b;
    return { a: Math.max(0, bd.a - Math.min(12, Math.floor(prevGap / 2))), b: Math.min(h, bd.b + Math.min(12, Math.floor(nextGap / 2))) };
  });
}

/**
 * 帯の高さの並びを、合計の高さが maxH 以下になるように順番どおりにまとめる。
 * 1つで maxH を超える帯は、それだけで1枚（送る側で縮められる）。
 */
export function packBands(heights: number[], maxH: number, spacer = 16): number[][] {
  const groups: number[][] = [];
  let cur: number[] = [];
  let curH = 0;
  heights.forEach((h, i) => {
    const add = (cur.length ? spacer : 0) + h;
    if (cur.length && curH + add > maxH) {
      groups.push(cur);
      cur = [];
      curH = 0;
    }
    curH += (cur.length ? spacer : 0) + h;
    cur.push(i);
  });
  if (cur.length) groups.push(cur);
  return groups;
}

/** 送る画像の大きさ（この画素数に収める） */
export const IMAGE_BUDGET = 1.15e6;
