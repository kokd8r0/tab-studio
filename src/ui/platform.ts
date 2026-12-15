import { synthPluck, synthPluckBright, type PluckTone } from '../core/audio/pluckSynth';
// ファイルの保存（ダウンロード）と、TAB譜の音を鳴らす簡単なシンセ。

type Downloads = { save: (a: { filename: string; data: Blob | string }) => Promise<unknown> };
type ClaudeRuntime = { use: (name: string) => Promise<unknown> };

let downloadsPromise: Promise<Downloads | null> | null = null;

/** claude.ai のアーティファクト上では downloads 機能、それ以外では普通のダウンロード */
export function getDownloads(): Promise<Downloads | null> {
  if (!downloadsPromise) {
    const c = (window as unknown as { claude?: ClaudeRuntime }).claude;
    downloadsPromise = c?.use
      ? c.use('downloads').then((d) => (d as Downloads) ?? null).catch(() => null)
      : Promise.resolve(null);
  }
  return downloadsPromise;
}

export function inArtifact(): boolean {
  return !!(window as unknown as { claude?: ClaudeRuntime }).claude;
}

/** claude.ai の中でそのまま保存できるファイルの種類（ほかは ZIP に包む） */
const ALLOWED = new Set(['gif', 'png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm', 'mov', 'txt', 'json', 'md', 'docx', 'pptx', 'epub', 'csv', 'ttf', 'html', 'svg', 'pdf', 'xlsx', 'zip', 'fig']);

export type SaveResult = { status: 'saved' | 'zipped' | 'declined' | 'unavailable' | 'error'; filename: string; message?: string };

/**
 * ファイルを保存する。claude.ai の中では「保存できる種類」が決まっているので、
 * WAV・MIDI・MusicXML などは同じ名前の ZIP に包んで保存する（iPhone のファイルアプリで ZIP をタップすると中身が出る）。
 * extra を渡すと、いっしょに ZIP に入れる（パートをまとめて保存するときなど）。
 */
export async function saveFile(filename: string, data: Blob | string, extra: { name: string; data: Blob | string }[] = [], zipName?: string): Promise<SaveResult> {
  const d = await getDownloads();
  const ext = (filename.split('.').pop() || '').toLowerCase();
  let name = filename;
  let payload: Blob | string = data;
  let zipped = false;
  if (extra.length || ((d || inArtifact()) && !ALLOWED.has(ext))) {
    const { makeStoredZip } = await import('../core/stems/zipWrite');
    payload = await makeStoredZip([{ name: filename, data }, ...extra]);
    name = zipName ?? filename.replace(/\.[^.]+$/, '') + '.zip';
    zipped = true;
  }
  if (d) {
    try {
      await d.save({ filename: name, data: payload });
      return { status: zipped ? 'zipped' : 'saved', filename: name };
    } catch (e) {
      const code = (e as { code?: string })?.code ?? '';
      if (code === 'declined') return { status: 'declined', filename: name };
      if (code === 'rate_limited') return { status: 'error', filename: name, message: '保存の確認がまだ開いています。少し待ってからもう一度押してください' };
      if (code === 'too_large') return { status: 'error', filename: name, message: 'ファイルが大きすぎて保存できませんでした' };
      if (code === 'host_unavailable') return { status: 'error', filename: name, message: 'このアプリの中では保存できません。ブラウザかパソコンで開いて保存してください' };
      return { status: 'error', filename: name, message: `保存できませんでした（${code || (e instanceof Error ? e.message : '不明なエラー')}）` };
    }
  }
  if (inArtifact()) return { status: 'unavailable', filename: name };
  const blob = typeof payload === 'string' ? new Blob([payload], { type: 'text/plain' }) : payload;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { status: zipped ? 'zipped' : 'saved', filename: name };
}

/** 保存の結果を、画面に出す文にする */
export function saveMessage(r: SaveResult): string {
  if (r.status === 'saved') return `「${r.filename}」を保存しました`;
  if (r.status === 'zipped') return `「${r.filename}」を保存しました（この中では音声やMIDIをそのまま保存できないので、ZIPに入れています。ファイルアプリでタップすると中身が出ます）`;
  if (r.status === 'declined') return '保存がキャンセルされました';
  if (r.status === 'unavailable') return 'この画面では保存できません';
  return r.message ?? '保存できませんでした';
}

// ---- TAB譜を鳴らすシンセ（弦をはじいたような音を簡易的に作る） ----
let ctx: AudioContext | null = null;
export function audioCtx(): AudioContext {
  if (!ctx) {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new AC();
  }
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

// 弦をはじいた音。音色は2つ：bright＝前のジャキジャキした音、soft＝倍音を重ねたやわらかい音。
// 音の高さごとに1回だけ作って使い回す。
const TONE_KEY = 'tab-studio-tone';
let tone: PluckTone = (() => {
  try {
    return localStorage.getItem(TONE_KEY) === 'soft' ? 'soft' : 'bright';
  } catch {
    return 'bright';
  }
})();
export function getPluckTone(): PluckTone {
  return tone;
}
export function setPluckTone(t: PluckTone): void {
  if (t === tone) return;
  tone = t;
  ksCache.clear();
  try {
    localStorage.setItem(TONE_KEY, t);
  } catch {
    /* noop */
  }
}
const ksCache = new Map<number, AudioBuffer>();
function ksBuffer(c: AudioContext, pitch: number): AudioBuffer {
  const hit = ksCache.get(pitch);
  if (hit && hit.sampleRate === c.sampleRate) return hit;
  const data = tone === 'soft' ? synthPluck(c.sampleRate, pitch) : synthPluckBright(c.sampleRate, pitch);
  const buf = c.createBuffer(1, data.length, c.sampleRate);
  buf.getChannelData(0).set(data);
  ksCache.set(pitch, buf);
  return buf;
}

/** 使う音の高さぶんの音を、ひまなときに先に作っておく（再生を始めた瞬間に詰まらないように） */
export function prewarmPlucks(pitches: Iterable<number>): void {
  const todo = [...new Set(pitches)].filter((p) => !ksCache.has(p));
  if (!todo.length) return;
  const step = () => {
    const c = audioCtxIfAny();
    if (!c) return;
    const p = todo.shift();
    if (p === undefined) return;
    ksBuffer(c, p);
    setTimeout(step, 15);
  };
  setTimeout(step, 50);
}
function audioCtxIfAny(): AudioContext | null {
  return ctx;
}

// 全部の音をここに通す：重なっても割れないように、音量の上限をかける
let bus: { c: AudioContext; node: AudioNode } | null = null;
function outBus(c: AudioContext): AudioNode {
  if (bus && bus.c === c) return bus.node;
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -10;
  comp.knee.value = 6;
  comp.ratio.value = 8;
  comp.attack.value = 0.003;
  comp.release.value = 0.15;
  comp.connect(c.destination);
  bus = { c, node: comp };
  return comp;
}

/** 弦の音を鳴らす。when = 今から何秒後か、dur = 押さえている長さ（秒） */
export function pluck(pitch: number, when = 0, dur = 0.6, vel = 0.7): void {
  const c = audioCtx();
  pluckAt(c, pitch, c.currentTime + Math.max(0, when), dur, vel);
}

const voices = new Set<AudioBufferSourceNode>();

/** AudioContext の時計で決めた時刻 t に鳴らす（TAB再生で使う） */
export function pluckAt(c: AudioContext, pitch: number, t: number, dur: number, vel: number): void {
  const src = c.createBufferSource();
  src.buffer = ksBuffer(c, pitch);
  const g = c.createGain();
  const amp = 0.22 * (0.35 + 0.65 * Math.max(0, Math.min(1, vel)));
  const hold = Math.max(0.08, Math.min(2.2, dur));
  g.gain.setValueAtTime(amp, t);
  g.gain.setValueAtTime(amp, t + hold);
  g.gain.exponentialRampToValueAtTime(0.0001, t + hold + 0.12); // 指を離したら止まる
  src.connect(g).connect(outBus(c));
  src.start(t);
  src.stop(t + hold + 0.15);
  voices.add(src);
  src.onended = () => voices.delete(src);
}

/** 鳴っている音・予約した音を全部止める */
export function stopAllVoices(): void {
  for (const v of voices) {
    try {
      v.stop();
    } catch {
      /* noop */
    }
  }
  voices.clear();
}

// ---- メトロノームのクリック音 ----
const clicks = new Set<OscillatorNode>();
/** AudioContext の時刻 t に「カッ」と鳴らす。accent = 小節の1拍目（高く・大きく） */
export function clickAt(c: AudioContext, t: number, accent: boolean, volume = 1): void {
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = 'square';
  o.frequency.setValueAtTime(accent ? 2000 : 1400, t);
  const amp = (accent ? 0.16 : 0.1) * volume;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(amp, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
  o.connect(g).connect(outBus(c));
  o.start(t);
  o.stop(t + 0.06);
  clicks.add(o);
  o.onended = () => clicks.delete(o);
}
export function stopAllClicks(): void {
  for (const o of clicks) {
    try {
      o.stop();
    } catch {
      /* noop */
    }
  }
  clicks.clear();
}
