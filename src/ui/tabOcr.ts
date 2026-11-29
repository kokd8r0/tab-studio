// 写真・PDFのTAB譜を読む。
// 画像を Claude に見せて「テキストのTAB譜」に書き起こしてもらい、それをテキストTABとして読む。
// claude.ai の中で開いたときだけ使える（Claude を呼ぶのは見ている人自身のアカウント。最初に許可を聞かれる）。
import { parseAsciiTab } from '../core/import/asciiTab';
import type { ImportedScore } from '../core/import/types';

interface SampleFn {
  (input: string, opts?: { images?: Blob[]; signal?: AbortSignal; onText?: (u: { text: string }) => void; modelTier?: string }): Promise<{ text: string; truncated: boolean }>;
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

/** この画面で写真・PDFの読み取りが使えるか（画像を送れるか） */
export async function photoImportAvailable(): Promise<{ ok: boolean; maxImages: number }> {
  const s = await getSample();
  if (!s) return { ok: false, maxImages: 0 };
  const lim = await s.limits().catch(() => null);
  return lim?.images ? { ok: true, maxImages: lim.images.maxCount } : { ok: false, maxImages: 0 };
}

/** 画像（HEICなども）を JPEG にする。長い辺を maxSide までに縮める */
async function toJpeg(blob: Blob, maxSide = 2000): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('画像を変換できませんでした'))), 'image/jpeg', 0.9));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** PDF の各ページを画像にする（最大 maxPages ページ） */
async function pdfToImages(file: Blob, maxPages: number, onProgress?: (msg: string) => void): Promise<{ images: Blob[]; pages: number }> {
  const pdfjs = await import('pdfjs-dist');
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const n = Math.min(doc.numPages, maxPages);
  const images: Blob[] = [];
  for (let i = 1; i <= n; i++) {
    onProgress?.(`PDFを画像にしています（${i}/${n}ページ）…`);
    const page = await doc.getPage(i);
    const vp0 = page.getViewport({ scale: 1 });
    const scale = Math.min(2.5, 1800 / Math.max(vp0.width, vp0.height));
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp, canvas: c } as never).promise;
    images.push(await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PDFを画像にできませんでした'))), 'image/jpeg', 0.9)));
  }
  return { images, pages: doc.numPages };
}

const PROMPT = `These images are pages (or photos) of guitar or bass TAB sheet music. Transcribe the TAB into plain-text ASCII TAB so a program can parse it.

Rules:
- Output ONLY the TAB systems, top to bottom in reading order, plus at most these optional single lines before them: "BPM <number>" if a tempo is printed, "Capo <number>" if a capo is printed. No other words, no code fences.
- Each system: one line per string, highest-pitched string first, each line starting with the string name and "|" (for standard 6-string guitar: e| B| G| D| A| E| ; for 4-string bass: G| D| A| E|). Use the tuning printed on the sheet if any.
- Put "|" at every bar line. Every bar must have the same width: 2 characters per 16th note (so a 4/4 bar is exactly 32 characters between the bar lines; a 3/4 bar is 24).
- Place each fret number at the column of the 16th-note position where it is played (position 0 = first column after the bar line); fill everything else with "-". Notes played together go in the same column.
- Use the rhythm shown above or below the TAB (stems, flags, beams, rests) to decide the positions. If the rhythm is not shown, space the notes evenly in the bar.
- Ignore techniques (h, p, b, /, ~): write just the fret numbers. Write muted/dead notes (x) as "-".
- If a part is unreadable, still output the bar with "-" so the timing stays right.`;

export interface PhotoImportResult {
  score: ImportedScore;
  text: string;
  pagesUsed: number;
  pagesTotal: number;
}

export async function importTabFromImages(
  files: File[],
  opts: { signal?: AbortSignal; onProgress?: (msg: string) => void } = {},
): Promise<PhotoImportResult> {
  const sample = await getSample();
  if (!sample) throw new Error('写真・PDFの読み取りは、claude.ai の中で開いたときだけ使えます');
  const lim = (await sample.limits().catch(() => null))?.images;
  if (!lim) throw new Error('この画面では画像を読み取れません');
  const max = lim.maxCount;
  const images: Blob[] = [];
  let total = 0;
  for (const f of files) {
    if (images.length >= max) break;
    if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
      const r = await pdfToImages(f, max - images.length, opts.onProgress);
      images.push(...r.images);
      total += r.pages;
    } else {
      opts.onProgress?.('画像を準備しています…');
      images.push(await toJpeg(f));
      total += 1;
    }
  }
  if (!images.length) throw new Error('画像が見つかりませんでした');
  opts.onProgress?.('Claude がTAB譜を読んでいます…（1分ほどかかることがあります）');
  let res: { text: string; truncated: boolean };
  try {
    res = await sample(PROMPT, { images, signal: opts.signal, modelTier: 'default', onText: () => opts.onProgress?.('Claude が書き起こしています…') });
  } catch (e) {
    const code = (e as { code?: string })?.code;
    const msg: Record<string, string> = {
      not_granted: 'Claude の利用が許可されませんでした',
      rate_limited: 'いまは混み合っているか、使える量の上限です。少し時間をおいてください',
      image_rejected: 'この画像は読めませんでした（別の画像で試してください）',
      cancelled: '読み取りを中止しました',
      refused: 'この画像は読み取れませんでした',
    };
    throw new Error(msg[code ?? ''] ?? '読み取りに失敗しました。もう一度試してください');
  }
  const score = parseAsciiTab(res.text, { strictColumns: true });
  if (res.truncated) score.warnings.push('長すぎて途中までしか読めませんでした（ページを分けて読み込んでください）');
  if (total > images.length) score.warnings.push(`最初の ${images.length} ページだけ読みました（全 ${total} ページ）`);
  return { score, text: res.text, pagesUsed: images.length, pagesTotal: total };
}
