// 写真・PDFのTAB譜を読む。
// 1. ページを画像にして、段の切れ目で何切れかに分ける（Claude に送る画像は縮められるので、細かい所がつぶれないように）
// 2. 1切れずつ Claude に見せて、小節ごとに「左から順に、音符の種類（4分・8分・付点…）と弦・フレット」を JSON で答えてもらう
// 3. 音符の種類を足し算して位置と長さを決める（1小節の合計が拍子と合わない小節は「要確認」）
// claude.ai の中で開いたときだけ使える（Claude を呼ぶのは見ている人自身のアカウント。最初に許可を聞かれる）。
import { notationToScore, type NjPage } from '../core/import/notationJson';
import { planCuts, stripCount } from '../core/import/strips';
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

/** 一度に読む切れの数の上限（時間と利用量を抑える） */
const MAX_STRIPS = 12;

/** この画面で写真・PDFの読み取りが使えるか（画像を送れるか） */
export async function photoImportAvailable(): Promise<{ ok: boolean; maxImages: number }> {
  const s = await getSample();
  if (!s) return { ok: false, maxImages: 0 };
  const lim = await s.limits().catch(() => null);
  return lim?.images ? { ok: true, maxImages: MAX_STRIPS } : { ok: false, maxImages: 0 };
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

/** 画像（HEICなども）をキャンバスに描く。長い辺を maxSide までに縮める */
async function imageToCanvas(blob: Blob, maxSide = 2600): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const { c, ctx } = whiteCanvas(img.naturalWidth * k, img.naturalHeight * k);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** PDF の各ページをキャンバスにする */
async function pdfToCanvases(file: Blob, maxPages: number, onProgress?: (msg: string) => void): Promise<{ pages: HTMLCanvasElement[]; total: number }> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const n = Math.min(doc.numPages, maxPages);
  const pages: HTMLCanvasElement[] = [];
  for (let i = 1; i <= n; i++) {
    onProgress?.(`PDFを画像にしています（${i}/${n}ページ）…`);
    const page = await doc.getPage(i);
    const vp0 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(4, 2600 / Math.max(vp0.width, vp0.height)) });
    const { c, ctx } = whiteCanvas(vp.width, vp.height);
    await page.render({ canvasContext: ctx, viewport: vp, canvas: c } as never).promise;
    pages.push(c);
  }
  return { pages, total: doc.numPages };
}

/** 1ページを段の切れ目で切って、JPEG の切れにする */
async function pageToStrips(page: HTMLCanvasElement): Promise<Blob[]> {
  const w = page.width;
  const h = page.height;
  // 行ごとのインクの量（速くするため、幅を縮めて数える）
  const sw = Math.min(600, w);
  const { c: small, ctx: sctx } = whiteCanvas(sw, h);
  sctx.drawImage(page, 0, 0, sw, h);
  const data = sctx.getImageData(0, 0, sw, h).data;
  const ink = new Float32Array(h);
  for (let y = 0; y < h; y++) {
    let k = 0;
    for (let x = 0; x < sw; x++) {
      const i = (y * sw + x) * 4;
      if (data[i] + data[i + 1] + data[i + 2] < 3 * 150) k++;
    }
    ink[y] = k / sw;
  }
  small.width = small.height = 0;
  const cuts = planCuts(ink, stripCount(w, h));
  const edges = [0, ...cuts, h];
  const out: Blob[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i];
    const b = edges[i + 1];
    const { c, ctx } = whiteCanvas(w, b - a);
    ctx.drawImage(page, 0, a, w, b - a, 0, 0, w, b - a);
    out.push(await new Promise<Blob>((res, rej) => c.toBlob((bl) => (bl ? res(bl) : rej(new Error('画像を作れませんでした'))), 'image/jpeg', 0.92)));
    c.width = c.height = 0;
  }
  return out;
}

export function ocrPrompt(part: number, total: number) {
  return `The image is part ${part} of ${total} of guitar or bass sheet music with TAB (cut horizontally between systems; parts are in reading order). Transcribe it so a program can rebuild the exact rhythm.

Reply with ONLY one JSON object:
{"bpm": number|null, "capo": number|null, "strings": number|null, "tuning": [string]|null, "timeSig": [n, d]|null,
 "bars": [ {"timeSig": [n, d] (only where it changes), "events": [ {"d": 1|2|4|8|16|32, "dot": 0|1|2, "tup": 0|3|5|6, "rest": true?, "grace": true?, "notes": [ {"s": string, "f": fret, "tie": true?} ]} ]} ]}

How to read:
- "bars": every bar in this image, left to right, system by system (top to bottom). Do not skip bars; repeat signs are not expanded.
- "events": everything in the bar from left to right. Notes played at the same time (a chord) are ONE event with several "notes". A rest is {"d": ..., "rest": true}.
- "d" is the note value: 1 whole, 2 half, 4 quarter, 8 eighth, 16 sixteenth, 32 thirty-second. "dot": number of dots. "tup": 3 for a triplet note (each note of the triplet gets "tup": 3), 0 otherwise.
- Read the note values from the standard notation staff if there is one, otherwise from the rhythm stems/flags/beams drawn above or below the TAB: 1 beam/flag = eighth, 2 = sixteenth, 3 = 32nd; stem with no beam = quarter; half-note stem (hollow or with a short stem only) = half; no stem = whole. Check that each bar adds up to the time signature.
- "s": string number, 1 = the TOP line of the TAB staff. "f": the fret number written on that line. "tie": true when the note is tied from the previous note on the same string (often shown in parentheses in TAB, or not written in the TAB at all — then read the tie from the notation staff and give the same "s" and "f" as the note it is tied from). Ignore technique marks (h, p, b, /, ~, vibrato); write them as normal notes. Grace notes: "grace": true.
- "strings": number of TAB lines. "tuning": open-string names from top line to bottom if printed (e.g. ["E","B","G","D","A","D"]), else null. "bpm", "capo", "timeSig": as printed in this image, else null.
- If something is unclear, give your best guess rather than leaving it out.`;
}

export interface PhotoImportResult {
  score: ImportedScore;
  stripsUsed: number;
  pagesTotal: number;
}

export async function importTabFromImages(
  files: File[],
  opts: { signal?: AbortSignal; onProgress?: (msg: string) => void } = {},
): Promise<PhotoImportResult> {
  const sample = await getSample();
  if (!sample) throw new Error('写真・PDFの読み取りは、claude.ai の中で開いたときだけ使えます');
  if (!(await sample.limits().catch(() => null))?.images) throw new Error('この画面では画像を読み取れません');
  const warnings: string[] = [];

  // 1. ページ → 切れ
  const strips: Blob[] = [];
  let pagesTotal = 0;
  for (const f of files) {
    if (strips.length >= MAX_STRIPS) break;
    let pages: HTMLCanvasElement[];
    if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
      const r = await pdfToCanvases(f, 8, opts.onProgress);
      pages = r.pages;
      pagesTotal += r.total;
      if (r.total > r.pages.length) warnings.push(`PDFは最初の ${r.pages.length} ページだけ読みました（全 ${r.total} ページ）`);
    } else {
      opts.onProgress?.('画像を準備しています…');
      pages = [await imageToCanvas(f)];
      pagesTotal += 1;
    }
    for (const p of pages) {
      strips.push(...(await pageToStrips(p)));
      p.width = p.height = 0;
    }
  }
  if (!strips.length) throw new Error('画像が見つかりませんでした');
  if (strips.length > MAX_STRIPS) {
    warnings.push(`長いので最初の ${MAX_STRIPS} 切れぶんだけ読みました。続きはページを分けて読み込んでください`);
    strips.length = MAX_STRIPS;
  }

  // 2. 1切れずつ Claude に読んでもらう（2つずつ並べて）
  const answers: (NjPage | null)[] = new Array(strips.length).fill(null);
  let done = 0;
  let failed = 0;
  let fatal: unknown = null;
  const report = () => opts.onProgress?.(`Claude が楽譜を読んでいます（${done}/${strips.length}）…1切れ30秒〜1分ほど`);
  report();
  let next = 0;
  const worker = async () => {
    while (next < strips.length && !fatal) {
      const i = next++;
      try {
        const v = await sample.json<NjPage>(ocrPrompt(i + 1, strips.length), { images: [strips[i]], signal: opts.signal, modelTier: 'complex' });
        if (v && Array.isArray(v.bars)) answers[i] = v;
        else failed++;
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code === 'invalid_json' || code === 'upstream_error' || code === 'empty_completion') failed++;
        else fatal = e;
      }
      done++;
      report();
    }
  };
  await Promise.all([worker(), worker()]);
  if (fatal) {
    const code = (fatal as { code?: string })?.code;
    const msg: Record<string, string> = {
      not_granted: 'Claude の利用が許可されませんでした',
      rate_limited: 'いまは混み合っているか、使える量の上限です。少し時間をおいてください',
      image_rejected: 'この画像は読めませんでした（別の画像で試してください）',
      cancelled: '読み取りを中止しました',
      refused: 'この画像は読み取れませんでした',
      sampling_disabled: 'このアカウントでは Claude を呼べません',
    };
    throw new Error(msg[code ?? ''] ?? '読み取りに失敗しました。もう一度試してください');
  }
  if (failed) warnings.push(`${failed} 切れぶん読み取れませんでした（その部分の小節が抜けています）`);

  // 3. 音符にする
  const score = notationToScore(answers.filter((a): a is NjPage => !!a));
  score.warnings.unshift(...warnings);
  return { score, stripsUsed: strips.length, pagesTotal };
}
