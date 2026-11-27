// 音声ファイル（MP3 / M4A / WAV など）を読み込んで、解析用の形に整えるモジュール。
//
// 流れ:
//   1. decodeFile(file)      … ファイルの中身（圧縮された音）を「波形の数字の並び」= AudioBuffer に戻す
//   2. toMono22050(buf, range) … 必要な範囲だけ切り出し → 左右を混ぜて1本（モノラル）に → 22050Hz に変換
//      （Basic Pitch というAIは「モノラル・22050Hz」の音しか受け付けないため）

/** Basic Pitch が受け付けるサンプリング周波数（1秒あたりの数字の数） */
export const TARGET_SAMPLE_RATE = 22050;

// ---------------------------------------------------------------------------
// AudioContext（ブラウザの音声エンジン）の用意
// ---------------------------------------------------------------------------

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;
type OfflineCtor = {
  new (numberOfChannels: number, length: number, sampleRate: number): OfflineAudioContext;
};

function getAudioContextCtor(): AudioContextCtor | undefined {
  const w = globalThis as any;
  // 古い iOS Safari は "webkit" という接頭辞つきの名前しか持っていない
  return w.AudioContext ?? w.webkitAudioContext;
}

function getOfflineCtor(): OfflineCtor | undefined {
  const w = globalThis as any;
  return w.OfflineAudioContext ?? w.webkitOfflineAudioContext;
}

let sharedCtx: AudioContext | null = null;

/**
 * アプリ全体で1つだけ使い回す AudioContext を返す。
 * iPhone は同時に作れる AudioContext の数に上限があるので、毎回 new しないこと。
 * （再生にも使ってよい。ただし iPhone では「タップした瞬間」に ctx.resume() を呼ばないと音が鳴らない）
 */
export function getSharedAudioContext(): AudioContext {
  if (sharedCtx && sharedCtx.state !== 'closed') return sharedCtx;
  const Ctor = getAudioContextCtor();
  if (!Ctor) throw new Error('このブラウザは Web Audio に対応していません');
  sharedCtx = new Ctor();
  return sharedCtx;
}

// ---------------------------------------------------------------------------
// 1. ファイル → AudioBuffer
// ---------------------------------------------------------------------------

/** Blob/File の中身を ArrayBuffer（ただのバイト列）として読む。古いSafari向けに FileReader も用意 */
function readArrayBuffer(file: Blob): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result as ArrayBuffer);
    fr.onerror = () => reject(fr.error ?? new Error('ファイルを読めませんでした'));
    fr.readAsArrayBuffer(file);
  });
}

/**
 * decodeAudioData を「Promise 形式」と「コールバック形式」の両方に対応させて呼ぶ。
 * 古い Safari は Promise を返さず、成功/失敗のコールバックしか呼ばないため。
 */
function decodeCompat(ctx: BaseAudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const ok = (b: AudioBuffer) => {
      if (settled) return;
      settled = true;
      resolve(b);
    };
    const ng = (e?: unknown) => {
      if (settled) return;
      settled = true;
      reject(
        e instanceof Error
          ? e
          : new Error('音声ファイルを読み込めませんでした（対応していない形式か、壊れている可能性があります）'),
      );
    };
    try {
      const ret = ctx.decodeAudioData(data, ok, ng) as unknown;
      if (ret && typeof (ret as Promise<AudioBuffer>).then === 'function') {
        (ret as Promise<AudioBuffer>).then(ok, ng);
      }
    } catch (e) {
      ng(e);
    }
  });
}

/**
 * 音声ファイルを AudioBuffer（波形データ）に変換する。
 * Safari が再生できる形式（MP3 / M4A(AAC) / WAV / AIFF など）なら読める。
 *
 * メモ: 4分の曲を 48kHz ステレオで展開すると約90MBになる。iPhoneでもたいてい大丈夫だが、
 * 解析は toMono22050 で範囲を絞ってから行うこと。
 */
export async function decodeFile(file: Blob): Promise<AudioBuffer> {
  const data = await readArrayBuffer(file);
  const ctx = getSharedAudioContext();
  // decodeAudioData は渡した ArrayBuffer を使えなくする（detach）ので、ここ以外では使い回さない
  return decodeCompat(ctx, data);
}

// ---------------------------------------------------------------------------
// 2. AudioBuffer → モノラル 22050Hz の Float32Array
// ---------------------------------------------------------------------------

/** AudioBuffer のうち、toMono22050 が実際に使う部分だけ（テストで偽物を渡せるように） */
export type AudioBufferLike = Pick<
  AudioBuffer,
  'numberOfChannels' | 'sampleRate' | 'length' | 'getChannelData'
>;

/**
 * 範囲を切り出して、全チャンネルを平均してモノラルにする（サンプリング周波数はそのまま）。
 * range は秒。範囲外は自動で切り詰める。
 */
export function sliceToMono(
  buf: AudioBufferLike,
  range?: { start: number; end: number },
): Float32Array {
  const sr = buf.sampleRate;
  let from = 0;
  let to = buf.length;
  if (range) {
    from = Math.max(0, Math.min(buf.length, Math.floor(range.start * sr)));
    to = Math.max(from, Math.min(buf.length, Math.ceil(range.end * sr)));
  }
  const n = to - from;
  const out = new Float32Array(n);
  const chs = buf.numberOfChannels;
  for (let c = 0; c < chs; c++) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += data[from + i];
  }
  if (chs > 1) {
    const k = 1 / chs;
    for (let i = 0; i < n; i++) out[i] *= k;
  }
  return out;
}

/**
 * 予備の変換方法（OfflineAudioContext が使えないとき用）。
 * 周波数を下げるとき（例 44100→22050）は、そのまま間引くと「折り返しノイズ」で
 * 無い音が聞こえてしまうので、近くのサンプルを平均（簡単なローパス）してから拾う。
 */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input.slice();
  const ratio = fromRate / toRate; // 出力1サンプルが入力の何サンプル分か
  const outLen = Math.max(0, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio <= 1) {
    // 周波数を上げる：前後2点を直線で結んで間を埋める（線形補間）
    for (let i = 0; i < outLen; i++) {
      const p = i * ratio;
      const i0 = Math.floor(p);
      const i1 = Math.min(i0 + 1, input.length - 1);
      const t = p - i0;
      out[i] = input[i0] * (1 - t) + input[i1] * t;
    }
    return out;
  }
  // 周波数を下げる：出力1点ぶんの区間 [p - ratio/2, p + ratio/2] を平均（累積和で高速に）
  const cum = new Float64Array(input.length + 1);
  for (let i = 0; i < input.length; i++) cum[i + 1] = cum[i] + input[i];
  const at = (x: number) => {
    // 累積和を小数位置で線形補間
    const xc = Math.max(0, Math.min(input.length, x));
    const i0 = Math.floor(xc);
    if (i0 >= input.length) return cum[input.length];
    return cum[i0] + (xc - i0) * input[i0];
  };
  const half = ratio / 2;
  for (let i = 0; i < outLen; i++) {
    const p = i * ratio;
    const a = p - half;
    const b = p + half;
    const lo = Math.max(0, a);
    const hi = Math.min(input.length, b);
    out[i] = hi > lo ? (at(hi) - at(lo)) / (hi - lo) : 0;
  }
  return out;
}

/** OfflineAudioContext（画面に出さず音声処理だけする仕組み）で高品質に 22050Hz へ変換 */
async function resampleOffline(mono: Float32Array, fromRate: number): Promise<Float32Array> {
  const Offline = getOfflineCtor();
  if (!Offline) throw new Error('OfflineAudioContext がありません');
  const outLen = Math.max(1, Math.round((mono.length * TARGET_SAMPLE_RATE) / fromRate));
  const ctx = new Offline(1, outLen, TARGET_SAMPLE_RATE);
  const src = ctx.createBuffer(1, mono.length, fromRate);
  // copyToChannel が無い古いSafari向けに getChannelData().set でコピー
  src.getChannelData(0).set(mono);
  const node = ctx.createBufferSource();
  node.buffer = src;
  node.connect(ctx.destination);
  node.start(0);
  const rendered = await new Promise<AudioBuffer>((resolve, reject) => {
    // 古いSafariは startRendering() が Promise を返さず oncomplete イベントで知らせる
    (ctx as any).oncomplete = (e: OfflineAudioCompletionEvent) => resolve(e.renderedBuffer);
    try {
      const p = ctx.startRendering() as unknown;
      if (p && typeof (p as Promise<AudioBuffer>).then === 'function') {
        (p as Promise<AudioBuffer>).then(resolve, reject);
      }
    } catch (e) {
      reject(e);
    }
  });
  return rendered.getChannelData(0).slice(0, outLen);
}

/**
 * 解析用の音を作る：範囲を切り出し → モノラル化 → 22050Hz に変換。
 * @param buf decodeFile で得た AudioBuffer
 * @param range 解析する範囲（秒）。省略すると全体。
 *   ※ 戻り値の0番目は range.start 秒の位置。transcribe には timeOffset: range.start を渡すこと。
 */
export async function toMono22050(
  buf: AudioBufferLike,
  range?: { start: number; end: number },
): Promise<Float32Array> {
  const mono = sliceToMono(buf, range);
  if (buf.sampleRate === TARGET_SAMPLE_RATE) return mono;
  if (mono.length === 0) return mono;
  try {
    return await resampleOffline(mono, buf.sampleRate);
  } catch {
    // OfflineAudioContext が無い/失敗した → 自前の簡易変換で代用（少し音質は落ちる）
    return resampleLinear(mono, buf.sampleRate, TARGET_SAMPLE_RATE);
  }
}
