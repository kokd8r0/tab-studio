// 曲全体の解析（区切って解析 → つなぎ合わせ）のテスト。
// ・planChunks / stitchChunkNotes は AI を使わないのですぐ終わる
// ・最後のテストだけ Basic Pitch を Node（CPU）で実際に動かす（重い）。SKIP_SLOW=1 で飛ばせる:
//     SKIP_SLOW=1 npx vitest run src/core/audio
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { NoteEvent } from '../types';
import {
  analyzeWhole,
  estimateWholeMemoryMB,
  MODEL_WINDOW_HOP_SEC,
  notesFromChunks,
  planChunks,
  stitchChunkNotes,
  type ChunkNotes,
  type ChunkPlan,
} from './whole';
import { notesFromRaw, transcribe } from './transcribe';
import { resampleLinear } from './decode';
import type { RawOutput } from './postprocess';

// ---------------------------------------------------------------------------
// planChunks
// ---------------------------------------------------------------------------

/** 区切りの基本ルールを確かめる */
function checkPlan(p: ChunkPlan[], rs: number, re: number) {
  expect(p.length).toBeGreaterThan(0);
  // 全体をおおう
  expect(p[0].start).toBeCloseTo(rs, 9);
  expect(p[p.length - 1].end).toBeCloseTo(re, 9);
  // keep は隙間も重なりもなく並ぶ（ぴったり同じ数）
  expect(p[0].keepStart).toBe(rs);
  expect(p[p.length - 1].keepEnd).toBe(re);
  for (let k = 0; k < p.length; k++) {
    const c = p[k];
    expect(c.keepStart).toBeLessThan(c.keepEnd);
    expect(c.keepStart).toBeGreaterThanOrEqual(c.start);
    expect(c.keepEnd).toBeLessThanOrEqual(c.end);
    expect(c.end - c.start).toBeLessThanOrEqual(90 + 1e-9);
    if (k > 0) {
      expect(c.keepStart).toBe(p[k - 1].keepEnd);
      // となりと重なっている
      expect(c.start).toBeLessThan(p[k - 1].end);
    }
  }
}

describe('planChunks', () => {
  it('5分の曲: 約60秒ずつ・約3秒重ね、keep がぴったり並ぶ', () => {
    const p = planChunks(300);
    checkPlan(p, 0, 300);
    expect(p.length).toBe(5);
    const H = MODEL_WINDOW_HOP_SEC;
    for (let k = 1; k < p.length; k++) {
      const overlap = p[k - 1].end - p[k].start;
      expect(overlap).toBeCloseTo(3, 6);
      // つなぎ目は「次の区切りの最初の窓」のすぐ後（＝前の区切りの、後ろが無音で埋まらない最後の窓の終わり）
      expect(p[k].keepStart - p[k].start).toBeCloseTo(H, 9);
      expect(p[k - 1].end - p[k - 1].keepEnd).toBeGreaterThan(1.3);
    }
    // 開始もつなぎ目も AI の窓のずらし幅の倍数
    for (const c of p) {
      for (const t of [c.start, c.keepStart]) {
        const r = t / H;
        expect(Math.abs(r - Math.round(r))).toBeLessThan(1e-9);
      }
    }
  });

  it('短い曲は1つだけ（区切らない）', () => {
    expect(planChunks(30)).toEqual([{ start: 0, end: 30, keepStart: 0, keepEnd: 30 }]);
    expect(planChunks(75)).toHaveLength(1);
    expect(planChunks(76).length).toBe(2);
    expect(planChunks(0)).toEqual([]);
  });

  it('いろいろな長さで全体をおおい、最後の区切りが短すぎない', () => {
    for (let d = 40; d <= 420; d += 7.3) {
      const p = planChunks(d);
      checkPlan(p, 0, d);
      if (p.length > 1) expect(p[p.length - 1].end - p[p.length - 1].start).toBeGreaterThan(3 + 10);
    }
  });

  it('range を指定すると、その範囲だけ（はみ出しは切り詰める）', () => {
    const p = planChunks(300, { start: 40.25, end: 250 });
    checkPlan(p, 40.25, 250);
    for (const c of p) {
      const r = (c.start - 40.25) / MODEL_WINDOW_HOP_SEC;
      expect(Math.abs(r - Math.round(r))).toBeLessThan(1e-9);
    }
    checkPlan(planChunks(100, { start: 20, end: 500 }), 20, 100);
    expect(planChunks(100, { start: 120, end: 130 })).toEqual([]);
  });

  it('短い区切り（8秒・2秒重ね）と、そろえない設定・重なりが短すぎる設定', () => {
    const p = planChunks(20, undefined, { chunkSec: 8, overlapSec: 2 });
    checkPlan(p, 0, 20);
    expect(p).toHaveLength(3);
    // 重なり 4秒 → 正確な所が 1.64秒 の幅で取れるので、その中の窓の境目
    const r = planChunks(300, undefined, { overlapSec: 4 });
    checkPlan(r, 0, 300);
    for (let k = 1; k < r.length; k++) expect(r[k].keepStart - r[k].start).toBeGreaterThanOrEqual(MODEL_WINDOW_HOP_SEC - 1e-9);
    const q = planChunks(100, undefined, { chunkSec: 10, overlapSec: 2, alignSec: 0 });
    checkPlan(q, 0, 100);
    expect(q[1].start).toBeCloseTo(8, 9);
    // 重なり 1秒（短すぎる）→ 重なりの真ん中で切り替える
    const t = planChunks(100, undefined, { chunkSec: 10, overlapSec: 1, alignSec: 0 });
    checkPlan(t, 0, 100);
    expect(t[1].keepStart).toBeCloseTo((t[1].start + t[0].end) / 2, 9);
  });

  it('メモリの目安', () => {
    const m = estimateWholeMemoryMB(300);
    expect(m.chunks).toBe(5);
    expect(m.samplesMB).toBeCloseTo((300 * 22050 * 4) / 1e6, 6); // 波形は共有するので曲の長さぶんだけ
    expect(m.totalMB).toBeLessThan(80);
    expect(estimateWholeMemoryMB(300, { keepContours: true }).totalMB).toBeGreaterThan(m.totalMB * 1.5);
  });
});

// ---------------------------------------------------------------------------
// stitchChunkNotes（つなぎ目の処理）
// ---------------------------------------------------------------------------

let idc = 0;
const mk = (pitch: number, start: number, duration: number, id?: string): NoteEvent => ({
  id: id ?? `t${++idc}`,
  pitch,
  start,
  duration,
  velocity: 0.6,
});

// A = [0, 10) keep [0, 9)、B = [8, 20) keep [9, 20)
const part = (notes: NoteEvent[], start: number, end: number, keepStart: number, keepEnd: number): ChunkNotes => ({
  notes,
  start,
  end,
  keepStart,
  keepEnd,
});

/** 同じ高さで出だしが 40ミリ秒以内の音のペアがあるか */
function hasDup(ns: NoteEvent[]): boolean {
  for (let i = 0; i < ns.length; i++)
    for (let j = i + 1; j < ns.length; j++)
      if (ns[i].pitch === ns[j].pitch && Math.abs(ns[i].start - ns[j].start) <= 0.04) return true;
  return false;
}

describe('stitchChunkNotes', () => {
  it('重なりで両方に出た同じ音は1つになる（担当の区切りの音を使う）', () => {
    const a = [mk(50, 1, 0.5), mk(60, 8.5, 0.3, 'A85'), mk(62, 8.99, 0.3, 'A899'), mk(64, 9.5, 0.3, 'A95')];
    const b = [mk(60, 8.505, 0.3, 'B85'), mk(62, 9.01, 0.3, 'B901'), mk(64, 9.502, 0.3, 'B95'), mk(67, 15, 1)];
    const out = stitchChunkNotes([part(a, 0, 10, 0, 9), part(b, 8, 20, 9, 20)]);
    expect(hasDup(out)).toBe(false);
    expect(out.map((n) => n.pitch)).toEqual([50, 60, 62, 64, 67]);
    expect(out.find((n) => n.pitch === 60)!.id).toBe('A85'); // 9秒より前 → A の担当
    expect(out.find((n) => n.pitch === 64)!.id).toBe('B95'); // 9秒より後 → B の担当
    // 並び順と ID
    for (let i = 1; i < out.length; i++) expect(out[i].start).toBeGreaterThanOrEqual(out[i - 1].start);
    expect(new Set(out.map((n) => n.id)).size).toBe(out.length);
  });

  it('つなぎ目をまたぐ長い音は、切れずに本来の長さになる', () => {
    // E2 を 7秒から6秒間（13秒まで）鳴らしっぱなし。
    // A は 10秒で終わるので途中で切れる。B は出だしが見えないので、8秒すぐに「続き」として出る
    const a = [mk(40, 7.0, 3.0, 'E2')];
    const b = [mk(40, 8.05, 4.95, 'cont')];
    // A3 は 8.6秒から3秒。A では切れて、B では最初から最後まで見えている
    a.push(mk(45, 8.6, 1.4, 'A3a'));
    b.push(mk(45, 8.603, 3.0, 'A3b'));
    const out = stitchChunkNotes([part(a, 0, 10, 0, 9), part(b, 8, 20, 9, 20)]);
    expect(out).toHaveLength(2);
    const e2 = out.find((n) => n.pitch === 40)!;
    expect(e2.id).toBe('E2');
    expect(e2.start).toBe(7.0);
    expect(e2.duration).toBeCloseTo(6.0, 9);
    const a3 = out.find((n) => n.pitch === 45)!;
    expect(a3.id).toBe('A3a');
    expect(a3.start).toBe(8.6);
    expect(a3.duration).toBeCloseTo(8.603 + 3.0 - 8.6, 9);
  });

  it('3つの区切りにまたがるとても長い音もつながる', () => {
    const a = [mk(40, 2, 8)]; // 10秒で切れる
    const b = [mk(40, 8.02, 11.98)]; // 20秒で切れる（続き）
    const c = [mk(40, 18.01, 6.99)]; // 25秒まで
    const out = stitchChunkNotes([part(a, 0, 10, 0, 9), part(b, 8, 20, 9, 19), part(c, 18, 30, 19, 30)]);
    expect(out).toHaveLength(1);
    expect(out[0].start).toBe(2);
    expect(out[0].duration).toBeCloseTo(23, 9);
  });

  it('つなぎ目をまたぐ音の終わりは、次の区切りの結果を使う（短くなる場合も）', () => {
    const a = [mk(48, 8.8, 1.2)]; // A では 10秒（A の終わり）まで鳴っているように見える
    const b = [mk(48, 8.8, 0.5)]; // B では 9.3秒で終わる（つなぎ目 9秒 より後なので B を信じる）
    const out = stitchChunkNotes([part(a, 0, 10, 0, 9), part(b, 8, 20, 9, 20)]);
    expect(out).toHaveLength(1);
    expect(out[0].duration).toBeCloseTo(0.5, 9);
    // B ではつなぎ目より前に終わっている → A のまま
    const out2 = stitchChunkNotes([part([mk(48, 8.8, 0.4)], 0, 10, 0, 9), part([mk(48, 8.8, 0.1)], 8, 20, 9, 20)]);
    expect(out2[0].duration).toBeCloseTo(0.4, 9);
  });

  it('切れていない音は伸ばさない／同じ高さの別の音を「続き」にしない', () => {
    const a = [mk(52, 6, 1.0)]; // 7秒で終わる（区切りの終わりから遠い）
    const b = [mk(52, 8.1, 0.5), mk(52, 12, 1)];
    const out = stitchChunkNotes([part(a, 0, 10, 0, 9), part(b, 8, 20, 9, 20)]);
    expect(out.find((n) => n.start === 6)!.duration).toBe(1.0);
    expect(out.some((n) => n.start === 8.1)).toBe(false); // B の端の近く（担当外）なので使わない
    expect(out.some((n) => n.start === 12)).toBe(true);
  });

  it('境目ちょうど・境目のすぐ外の音も落とさない', () => {
    const a = [
      mk(55, 0, 0.5), // 最初の区切りの始まりちょうど
      mk(57, 8.999, 0.2), // 境目のすぐ手前（A の担当）
      mk(59, 9.02, 0.2), // 境目のすぐ後ろ。B は見落とした → A のものを使う
      mk(61, 9.3, 0.2), // B の担当で、B にも無い → 使わない（B の結果を信じる）
    ];
    const b = [
      mk(64, 9.0, 0.2), // 境目ちょうど（B の担当）
      mk(66, 8.97, 0.2), // 境目のすぐ手前。A は見落とした → B のものを使う
      mk(69, 19.99, 0.01), // 最後の区切りの終わりぎりぎり
    ];
    const out = stitchChunkNotes([part(a, 0, 10, 0, 9), part(b, 8, 20, 9, 20)]);
    expect(out.map((n) => n.pitch).sort((x, y) => x - y)).toEqual([55, 57, 59, 64, 66, 69]);
  });

  it('ID が重なっていたら付け直す', () => {
    const a = [mk(50, 1, 0.5, 'same'), mk(52, 2, 0.5, 'same')];
    const out = stitchChunkNotes([part(a, 0, 10, 0, 10)]);
    expect(out).toHaveLength(2);
    expect(new Set(out.map((n) => n.id)).size).toBe(2);
    expect(stitchChunkNotes([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// notesFromChunks（確率の表から。AI は使わない）
// ---------------------------------------------------------------------------

/** 1つの音が鳴っている確率の表（フレーム from〜to、MIDI pitch） */
function fakeRaw(nFrames: number, notes: { pitch: number; from: number; to: number }[]): RawOutput {
  const frames = Array.from({ length: nFrames }, () => new Array(88).fill(0));
  const onsets = Array.from({ length: nFrames }, () => new Array(88).fill(0));
  for (const n of notes) {
    const c = n.pitch - 21;
    for (let f = n.from; f < n.to; f++) frames[f][c] = 0.8;
    onsets[n.from][c] = 0.9;
  }
  return { frames, onsets, contours: [] };
}

describe('notesFromChunks', () => {
  it('区切りがそろっていないときは、音符でつなぐ方法に切り替わる（重ならない）', () => {
    // A = 0〜10秒、B = 8〜20秒（窓の幅の倍数ではない）。8.5秒の音が両方に出る
    const fps = 22050 / 256;
    const fA = (t: number) => Math.round(t * fps);
    const rawA = fakeRaw(Math.round(10 * fps), [{ pitch: 57, from: fA(1), to: fA(1.5) }, { pitch: 60, from: fA(8.5), to: fA(8.9) }]);
    const rawB = fakeRaw(Math.round(12 * fps), [{ pitch: 60, from: fA(0.5), to: fA(0.9) }, { pitch: 64, from: fA(5), to: fA(5.5) }]);
    const s = new Float32Array(0);
    const out = notesFromChunks(
      [
        { raw: rawA, samples: s, start: 0, end: 10, keepStart: 0, keepEnd: 9 },
        { raw: rawB, samples: s, start: 8, end: 20, keepStart: 9, keepEnd: 20 },
      ],
      { refineTiming: false },
    );
    expect(out.map((n) => n.pitch)).toEqual([57, 60, 64]);
    expect(hasDup(out)).toBe(false);
  });

  it('1つだけなら notesFromRaw と同じ音（confidence つき）', () => {
    const raw = fakeRaw(400, [
      { pitch: 57, from: 20, to: 80 },
      { pitch: 64, from: 150, to: 300 },
    ]);
    const dur = (400 * 256) / 22050;
    const out = notesFromChunks([{ raw, samples: new Float32Array(0), start: 5, end: 5 + dur, keepStart: 5, keepEnd: 5 + dur }], {
      refineTiming: false,
    });
    const ref = notesFromRaw(raw, { refineTiming: false }, 5);
    const strip = (ns: NoteEvent[]) => ns.map((n) => [n.pitch, n.start, n.duration, n.velocity]);
    expect(strip(out)).toEqual(strip(ref));
    expect(out).toHaveLength(2);
    for (const n of out) {
      expect(n.confidence).toBeGreaterThanOrEqual(0);
      expect(n.confidence).toBeLessThanOrEqual(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 本物の AI で：区切って解析した結果が、1回で解析した結果とほぼ同じか
// ---------------------------------------------------------------------------

const SR = 22050;
const slow = process.env.SKIP_SLOW ? it.skip : it;

/** 16bit PCM の WAV を読む（モノラルにして Float32 に） */
function readWav(path: string): { data: Float32Array; sr: number } {
  const b = readFileSync(path);
  let p = 12;
  let sr = 44100;
  let ch = 1;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    if (id === 'fmt ') {
      ch = b.readUInt16LE(p + 10);
      sr = b.readUInt32LE(p + 12);
    } else if (id === 'data') {
      const n = Math.floor(size / 2 / ch);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < ch; c++) s += b.readInt16LE(p + 8 + (i * ch + c) * 2);
        out[i] = s / ch / 32768;
      }
      return { data: out, sr };
    }
    p += 8 + size + (size % 2);
  }
  throw new Error('WAV の data が見つかりません');
}

const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);
/** はじいた弦のような音を足し込む（transcribe.test.ts と同じ） */
function pluck(buf: Float32Array, midi: number, startSec: number, durSec: number, gain = 0.3) {
  const f0 = midiToHz(midi);
  const s0 = Math.floor(startSec * SR);
  const n = Math.min(buf.length - s0, Math.floor(durSec * SR));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let v = 0;
    for (let k = 1; k <= 8; k++) {
      if (f0 * k > SR / 2) break;
      v += (1 / k) * Math.exp(-t * (1.5 + 0.7 * k)) * Math.sin(2 * Math.PI * f0 * k * t);
    }
    buf[s0 + i] += gain * Math.min(1, t / 0.003) * Math.min(1, (n - i) / (0.02 * SR)) * v;
  }
}

/** 約20秒のテスト音：作業フォルダのギター音（単音メロディ＋同音連打）をつなげる。無ければ合成する */
function testAudio(): { audio: Float32Array<ArrayBuffer>; source: string } {
  const A = '/home/claude/work/clip_mono.wav';
  const B = '/home/claude/work/clip_repeat.wav';
  if (existsSync(A) && existsSync(B)) {
    const a = readWav(A);
    const b = readWav(B);
    const ra = resampleLinear(a.data, a.sr, SR);
    const rb = resampleLinear(b.data, b.sr, SR).subarray(0, Math.round(8 * SR));
    const out = new Float32Array(ra.length + rb.length);
    out.set(ra, 0);
    out.set(rb, ra.length);
    return { audio: out, source: 'clip_mono.wav + clip_repeat.wav(先頭8秒)' };
  }
  const out = new Float32Array(20 * SR);
  const mel = [57, 60, 64, 62, 59, 55, 52, 57];
  for (let i = 0; i < 48; i++) pluck(out, mel[i % mel.length], 0.2 + i * 0.4, 0.38, 0.25);
  pluck(out, 40, 6.0, 4.0, 0.3); // つなぎ目をまたぐ長い音
  pluck(out, 45, 13.5, 3.0, 0.3);
  return { audio: out, source: '合成音' };
}

describe('analyzeWhole (Basic Pitch, Node CPU)', () => {
  slow(
    '8秒区切り・2秒重ねで解析しても、1回で解析した結果とほぼ同じ（つなぎ目で重ならない）',
    async () => {
      const { audio, source } = testAudio();
      const buf = { numberOfChannels: 1, sampleRate: SR, length: audio.length, getChannelData: () => audio };
      const opts = { backend: 'cpu' as const };

      let t0 = Date.now();
      const single = await transcribe(audio, opts);
      const singleMs = Date.now() - t0;
      const tf = await import('@tensorflow/tfjs');
      const tensorsBefore = tf.memory().numTensors;

      const progress: { r: number; label: string }[] = [];
      t0 = Date.now();
      const res = await analyzeWhole(buf, { ...opts, chunkSec: 8, overlapSec: 2 }, (r, label) => progress.push({ r, label }));
      const wholeMs = Date.now() - t0;
      const whole = res.notes;

      // AI の計算用テンソルが残っていない（区切りごとに解放されている）
      expect(tf.memory().numTensors).toBe(tensorsBefore);

      // 1回で解析した音が、区切って解析した結果にもあるか（高さが同じ・出だし ±30ミリ秒）
      const match = (n: NoteEvent, list: NoteEvent[]) =>
        list.find((m) => m.pitch === n.pitch && Math.abs(m.start - n.start) <= 0.03);
      const found = single.filter((n) => match(n, whole));
      const recall = found.length / Math.max(1, single.length);
      const extra = whole.filter((n) => !match(n, single));
      let maxDurDiff = 0;
      for (const n of single) {
        const m = match(n, whole);
        if (m) maxDurDiff = Math.max(maxDurDiff, Math.abs(m.duration - n.duration));
      }
      const seams = res.chunks.slice(1).map((c) => c.keepStart);
      const nearSeam = single.filter((n) => seams.some((s) => n.start < s && n.start + n.duration > s));
      console.log(
        `[whole] 音源: ${source}（${(audio.length / SR).toFixed(1)}秒）\n` +
          `  1回で解析: ${single.length} 音, ${singleMs} ms（モデル読み込み込み）\n` +
          `  区切って解析: ${whole.length} 音, ${wholeMs} ms, 区切り ${res.chunks
            .map((c) => `${c.start.toFixed(2)}-${c.end.toFixed(2)}`)
            .join(' / ')}\n` +
          `  再現率 ${(recall * 100).toFixed(1)}%（${found.length}/${single.length}）、余分 ${extra.length} 音 ${extra
            .map((n) => `${n.pitch}@${n.start.toFixed(3)}`)
            .join(' ')}\n` +
          `  長さの差 最大 ${(maxDurDiff * 1000).toFixed(1)} ms、つなぎ目をまたぐ音 ${nearSeam.length} 個: ` +
          nearSeam
            .map((n) => {
              const m = match(n, whole);
              return `${n.pitch}@${n.start.toFixed(2)} 長さ ${n.duration.toFixed(3)}→${m ? m.duration.toFixed(3) : '×'}`;
            })
            .join(', '),
      );
      expect(res.chunks).toHaveLength(3);
      expect(recall).toBeGreaterThanOrEqual(0.97);
      expect(extra.length).toBeLessThanOrEqual(Math.ceil(single.length * 0.03));
      expect(hasDup(whole)).toBe(false);
      expect(new Set(whole.map((n) => n.id)).size).toBe(whole.length);
      for (const n of whole) {
        expect(n.confidence).toBeGreaterThanOrEqual(0);
        expect(n.confidence).toBeLessThanOrEqual(1);
      }
      // つなぎ目をまたぐ音も、切れずに（1回で解析したときとほぼ同じ長さで）残る
      for (const n of nearSeam) {
        const m = match(n, whole);
        expect(m).toBeTruthy();
        expect(Math.abs(m!.duration - n.duration)).toBeLessThan(0.05);
      }
      // 進み具合: 0〜1 で戻らない、最後は 1、説明文に「2/3」などが出る
      for (let i = 1; i < progress.length; i++) expect(progress[i].r).toBeGreaterThanOrEqual(progress[i - 1].r - 1e-9);
      expect(progress[progress.length - 1].r).toBe(1);
      expect(progress.some((p) => p.label.startsWith('全体を解析中… 2/3（0:06〜0:15）'))).toBe(true);

      // 1回で解析した結果と「完全に同じ」音の数（1回で解析すると最後の約0.15秒の表が欠けるので、そこで切れた音は除く）
      const singleEnd = Math.max(...single.map((n) => n.start + n.duration));
      const same = (a: NoteEvent, b: NoteEvent) =>
        a.pitch === b.pitch && a.start === b.start && a.duration === b.duration && a.velocity === b.velocity;
      const comparable = single.filter((n) => n.start + n.duration < singleEnd - 0.05);
      const exact = comparable.filter((n) => whole.some((m) => same(n, m))).length;
      console.log(`[whole] 1回で解析した結果と完全に同じ音: ${exact}/${comparable.length}（最後で切れた音を除く）`);
      expect(exact).toBe(comparable.length);

      // 予備の方法（区切りごとに音符にしてからつなぐ）でも、重ならず、ほとんど同じになる
      const byNotes = notesFromChunks(res.chunks, {}, 'notes');
      const recallNotes = single.filter((n) => match(n, byNotes)).length / single.length;
      console.log(
        `[whole] 予備の方法（音符でつなぐ）: ${byNotes.length} 音, 再現率 ${(recallNotes * 100).toFixed(1)}%, 見落とし ${single
          .filter((n) => !match(n, byNotes))
          .map((n) => `${n.pitch}@${n.start.toFixed(3)}`)
          .join(' ')}`,
      );
      expect(recallNotes).toBeGreaterThanOrEqual(0.9);
      expect(hasDup(byNotes)).toBe(false);

      // スライダーを動かしたとき：AI を回さずに作り直せる（しきい値を上げると音は減る）
      t0 = Date.now();
      const strict = notesFromChunks(res.chunks, { onsetThreshold: 0.7 });
      console.log(`[whole] 作り直し（notesFromChunks）: ${Date.now() - t0} ms, ${strict.length} 音`);
      expect(strict.length).toBeLessThanOrEqual(whole.length);
      expect(hasDup(strict)).toBe(false);

      // 2つ目の区切りの途中で中止 → AbortError
      const ac = new AbortController();
      await expect(
        analyzeWhole(buf, { ...opts, chunkSec: 8, overlapSec: 2 }, (r, label) => {
          if (label.includes('2/3') && r > 0.45) ac.abort();
        }, ac.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(tf.memory().numTensors).toBe(tensorsBefore);
    },
    600_000,
  );
});
