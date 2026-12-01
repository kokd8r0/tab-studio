// 写真・PDFのTAB譜を読む。
// 1. ページを同じ幅の画像にし、段（システム）ごとの帯を見つける
// 2. 帯を、Claude に送れる大きさ（約120万画素）に収まるぶんだけ縦に詰めて1枚にする（ページをまたいでよい）
// 3. 1枚ずつ Claude に見せて、小節ごとに「左から順に、音符の種類と弦・フレット」を JSON で答えてもらう
// 4. 音符の種類を足し算して位置と長さを決める（小節番号が読めればそれで位置を合わせる。拍子と合わない小節は「要確認」）
// 読めなかった枚だけ、あとから読み直せる。途中で止めても、そこまでの分は使える。
// claude.ai の中で開いたときだけ使える（Claude を呼ぶのは見ている人自身のアカウント。最初に許可を聞かれる）。
import { notationToScore, type NjPage } from '../core/import/notationJson';
import { findBands, packBands, IMAGE_BUDGET } from '../core/import/strips';
import type { ImportedScore } from '../core/import/types';

interface SampleOpts {
  images?: Blob[];
  signal?: AbortSignal;
  modelTier?: string;
  cache?: boolean;
}
interface SampleFn {
  (input: string, opts?: SampleOpts): Promise<{ text: string; truncated: boolean }>;
  json<T>(input: string, opts?: SampleOpts): Promise<T>;
  limits(): Promise<{ images?: { maxCount: number; maxInputBytes: number; mediaTypes: string[] } }>;
}
type Runtime = { use(name: string): Promise<unknown> };

let samplePromise: Promise<SampleFn | null> | null = null;
function getSample(): Promise<SampleFn | null> {
  if (!samplePromise) {
    const c = (window as unknown as { claude?: Runtime }).claude;
    samplePromise = c?.use ? c.use('sample').then((s) => (s as SampleFn) ?? null).catch(() => null) : Promise.resolve(null);
  }
  return samplePromise;
}

/** 読むページ・送る枚数の上限（時間と利用量を抑える） */
const MAX_PAGES = 60;
const MAX_IMAGES = 40;
/** ページをこの幅にそろえる（数字が十分読める細かさ） */
const PDF_WIDTH = 900;
const PHOTO_WIDTH = 1100;

/** この画面で写真・PDFの読み取りが使えるか（画像を送れるか） */
export async function photoImportAvailable(): Promise<{ ok: boolean }> {
  const s = await getSample();
  if (!s) return { ok: false };
  const lim = await s.limits().catch(() => null);
  return { ok: !!lim?.images };
}

function whiteCanvas(w: number, h: number) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  return { c, ctx };
}

/** 画像（HEICなども）を幅 W のキャンバスにする */
async function imageToCanvas(blob: Blob, W: number): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, W / img.naturalWidth);
    const { c, ctx } = whiteCanvas(img.naturalWidth * k, img.naturalHeight * k);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 1ページの帯（段のかたまり）を切り出す */
function pageBands(page: HTMLCanvasElement): HTMLCanvasElement[] {
  const w = page.width;
  const h = page.height;
  const data = page.getContext('2d')!.getImageData(0, 0, w, h).data;
  const ink = new Float32Array(h);
  const step = w > 600 ? 2 : 1;
  for (let y = 0; y < h; y++) {
    let k = 0;
    let n = 0;
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      // 薄いグレーの線（TABの線・小節番号）もインクとして数える
      if (data[i] + data[i + 1] + data[i + 2] < 3 * 215) k++;
      n++;
    }
    ink[y] = k / n;
  }
  return findBands(ink).map(({ a, b }) => {
    const { c, ctx } = whiteCanvas(w, b - a);
    ctx.drawImage(page, 0, a, w, b - a, 0, 0, w, b - a);
    return c;
  });
}

export interface OcrJob {
  /** Claude に送る画像（順番どおり） */
  images: Blob[];
  /** 画像ごとの答え（まだ・失敗は null） */
  answers: (NjPage | null)[];
  /** 読み取りに失敗した（またはまだ読んでいない）画像の番号 */
  failed: number[];
  pagesRead: number;
  pagesTotal: number;
  warnings: string[];
  cancelled?: boolean;
}

/** ファイル（PDF・写真）から、Claude に送る画像を作る */
export async function prepareOcr(files: File[], onProgress?: (msg: string) => void): Promise<OcrJob> {
  const warnings: string[] = [];
  const bands: { c: HTMLCanvasElement; w: number }[] = [];
  let pagesRead = 0;
  let pagesTotal = 0;
  for (const f of files) {
    if (pagesRead >= MAX_PAGES) break;
    if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
      const doc = await pdfjs.getDocument({ data: new Uint8Array(await f.arrayBuffer()) }).promise;
      pagesTotal += doc.numPages;
      const n = Math.min(doc.numPages, MAX_PAGES - pagesRead);
      if (n < doc.numPages) warnings.push(`PDFは最初の ${n} ページだけ読みました（全 ${doc.numPages} ページ）`);
      for (let i = 1; i <= n; i++) {
        onProgress?.(`ページを画像にしています（${i}/${n}）…`);
        const page = await doc.getPage(i);
        const vp0 = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: PDF_WIDTH / vp0.width });
        const { c, ctx } = whiteCanvas(vp.width, vp.height);
        await page.render({ canvasContext: ctx, viewport: vp, canvas: c } as never).promise;
        for (const b of pageBands(c)) bands.push({ c: b, w: c.width });
        c.width = c.height = 0;
        pagesRead++;
      }
    } else {
      onProgress?.('画像を準備しています…');
      const c = await imageToCanvas(f, PHOTO_WIDTH);
      for (const b of pageBands(c)) bands.push({ c: b, w: c.width });
      c.width = c.height = 0;
      pagesRead++;
      pagesTotal++;
    }
  }
  if (!bands.length) throw new Error('楽譜が見つかりませんでした');
  // 帯を、送れる大きさに収まるぶんだけ縦に詰める（幅がちがうもの同士は詰めない）
  const images: Blob[] = [];
  let i = 0;
  while (i < bands.length) {
    const W = bands[i].w;
    let j = i;
    while (j < bands.length && bands[j].w === W) j++;
    const run = bands.slice(i, j);
    const groups = packBands(
      run.map((b) => b.c.height),
      Math.floor(IMAGE_BUDGET / W),
    );
    for (const g of groups) {
      const H = g.reduce((s, k, n) => s + run[k].c.height + (n ? 16 : 0), 0);
      const { c, ctx } = whiteCanvas(W, H);
      let y = 0;
      for (const k of g) {
        ctx.drawImage(run[k].c, 0, y);
        y += run[k].c.height + 16;
      }
      images.push(await new Promise<Blob>((res, rej) => c.toBlob((bl) => (bl ? res(bl) : rej(new Error('画像を作れませんでした'))), 'image/jpeg', 0.92)));
      c.width = c.height = 0;
    }
    i = j;
  }
  for (const b of bands) b.c.width = b.c.height = 0;
  if (images.length > MAX_IMAGES) {
    warnings.push(`長いので、最初の ${MAX_IMAGES} 枚ぶんだけ読みます。続きはページを分けて読み込んでください`);
    images.length = MAX_IMAGES;
  }
  return { images, answers: new Array(images.length).fill(null), failed: images.map((_, k) => k), pagesRead, pagesTotal, warnings };
}

export function ocrPrompt(part: number, total: number) {
  return `The image is part ${part} of ${total} of guitar or bass sheet music with TAB (whole systems stacked vertically; parts are in reading order). Transcribe it so a program can rebuild the exact rhythm.

Reply with ONLY one JSON object:
{"bpm": number|null, "capo": number|null, "strings": number|null, "tuning": [string]|null, "timeSig": [n, d]|null,
 "bars": [ {"n": printed bar number|null, "timeSig": [n, d] (only where it changes), "events": [ {"d": 1|2|4|8|16|32, "dot": 0|1|2, "tup": 0|3|5|6, "rest": true?, "grace": true?, "notes": [ {"s": string, "f": fret, "tie": true?} ]} ]} ]}

How to read:
- "bars": every bar in this image, left to right, system by system (top to bottom). Do not skip bars; repeat signs are not expanded. "n": the bar number printed near the start of the bar or system, if any (else null).
- "events": everything in the bar from left to right. Notes played at the same time (a chord) are ONE event with several "notes". A rest is {"d": ..., "rest": true}.
- "d" is the note value: 1 whole, 2 half, 4 quarter, 8 eighth, 16 sixteenth, 32 thirty-second. "dot": number of dots. "tup": 3 for a triplet note (each note of the triplet gets "tup": 3), 0 otherwise.
- Read the note values from the standard notation staff if there is one, otherwise from the rhythm stems/flags/beams drawn above or below the TAB: 1 beam/flag = eighth, 2 = sixteenth, 3 = 32nd; a stem with no beam or flag = quarter; a half-note stem (often a short stem, or hollow) = half; no stem = whole. A small dot next to a stem or note = dotted. Rest symbols drawn on or near the TAB count too. Check that each bar adds up to the time signature.
- "s": string number, 1 = the TOP line of the TAB staff. "f": the fret number written on that line. "tie": true when the note is tied from the previous note on the same string (often shown in parentheses in TAB, or not written in the TAB at all — then read the tie from the notation staff and give the same "s" and "f" as the note it is tied from). Ignore technique marks (h, p, b, /, ~, vibrato); write them as normal notes. Grace notes: "grace": true.
- Ignore colored highlights, cursors, logos and page decorations.
- "strings": number of TAB lines. "tuning": open-string names from top line to bottom if printed (e.g. ["G","D","A","E"]), else null. "bpm", "capo", "timeSig": as printed in this image, else null.
- If something is unclear, give your best guess rather than leaving it out.`;
}

const FATAL_MSG: Record<string, string> = {
  not_granted: 'Claude の利用が許可されませんでした',
  rate_limited: 'いまは混み合っているか、使える量の上限です。少し時間をおいて「読めなかった所を読み直す」を押してください',
  sampling_disabled: 'このアカウントでは Claude を呼べません',
  session_expired: 'claude.ai にもう一度ログインしてください',
  not_declared: '写真の読み取りがこの画面では使えません',
  images_unavailable: '写真の読み取りがこの画面では使えません',
};

/**
 * 画像を Claude に読ませる（indices の画像だけ。2枚ずつ並べて）。
 * 止めたとき・続けられないエラーのときは、そこまでの答えを job に残して終わる。
 * 戻り値：続けられないエラーの説明（なければ null）
 */
export async function runOcr(
  job: OcrJob,
  indices: number[],
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {},
): Promise<string | null> {
  const sample = await getSample();
  if (!sample) return '写真・PDFの読み取りは、claude.ai の中で開いたときだけ使えます';
  const queue = indices.slice();
  const total = queue.length;
  let done = 0;
  let fatal: string | null = null;
  opts.onProgress?.(0, total);
  const worker = async () => {
    while (queue.length && !fatal && !opts.signal?.aborted) {
      const i = queue.shift()!;
      try {
        const v = await sample.json<NjPage>(ocrPrompt(i + 1, job.images.length), { images: [job.images[i]], signal: opts.signal, modelTier: 'complex' });
        if (v && Array.isArray(v.bars)) job.answers[i] = v;
      } catch (e) {
        const code = (e as { code?: string })?.code ?? '';
        if (code === 'cancelled') break;
        if (FATAL_MSG[code]) fatal = FATAL_MSG[code];
      }
      done++;
      opts.onProgress?.(done, total);
    }
  };
  await Promise.all([worker(), worker()]);
  job.failed = job.answers.map((a, k) => (a ? -1 : k)).filter((k) => k >= 0);
  job.cancelled = !!opts.signal?.aborted;
  return fatal;
}

/** ここまでの答えから楽譜を作る */
export function finishOcr(job: OcrJob): ImportedScore {
  const score = notationToScore(job.answers.filter((a): a is NjPage => !!a));
  const w = [...job.warnings];
  if (job.failed.length) w.push(`${job.images.length} 枚中 ${job.failed.length} 枚が読めていません`);
  score.warnings.unshift(...w);
  return score;
}
