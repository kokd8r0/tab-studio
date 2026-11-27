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

export async function saveFile(filename: string, data: Blob | string): Promise<'saved' | 'unavailable' | 'declined'> {
  const d = await getDownloads();
  if (d) {
    try {
      await d.save({ filename, data });
      return 'saved';
    } catch {
      return 'declined';
    }
  }
  if (inArtifact()) return 'unavailable';
  const blob = typeof data === 'string' ? new Blob([data], { type: 'text/plain' }) : data;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return 'saved';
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

export function pluck(pitch: number, when = 0, dur = 0.6, vel = 0.7): void {
  const c = audioCtx();
  const t = c.currentTime + Math.max(0, when);
  const f = 440 * Math.pow(2, (pitch - 69) / 12);
  const g = c.createGain();
  const lp = c.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(Math.min(9000, f * 8), t);
  lp.frequency.exponentialRampToValueAtTime(Math.max(200, f * 1.5), t + Math.min(1.2, dur + 0.3));
  const amp = 0.18 * (0.4 + 0.6 * vel);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(amp, t + 0.005);
  g.gain.exponentialRampToValueAtTime(0.0001, t + Math.min(2.5, dur + 0.5));
  for (const [mult, type, lvl] of [
    [1, 'triangle', 1],
    [2, 'sine', 0.35],
    [3, 'sine', 0.12],
  ] as const) {
    const o = c.createOscillator();
    const og = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f * mult, t);
    og.gain.value = lvl;
    o.connect(og).connect(lp);
    o.start(t);
    o.stop(t + Math.min(2.6, dur + 0.6));
  }
  lp.connect(g).connect(c.destination);
}
