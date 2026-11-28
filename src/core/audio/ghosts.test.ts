// ゴースト除去（ghosts.ts）のテスト。AIモデルは使わず、フレーム単位の音を手で作って確かめる。
// いちばん大事なのは「本物の弾き直し（同音連打・コードの連打）を消さない」こと。
import { describe, expect, it } from 'vitest';
import { removeGhostNotes } from './ghosts';
import type { FrameNote, RawOutput } from './postprocess';

/** フレーム単位の音を1つ作る */
function fn(pitchMidi: number, startFrame: number, durationFrames: number, amplitude: number, onsetPeak: number): FrameNote {
  return { pitchMidi, startFrame, durationFrames, amplitude, onsetPeak, source: 'onset' };
}

/** 音が鳴っている所だけ確率を amplitude にした表（「途切れずに鳴っていたか」の判定用） */
function rawFor(notes: FrameNote[], nFrames = 400): RawOutput {
  const frames = Array.from({ length: nFrames }, () => new Array(88).fill(0.02));
  for (const n of notes) {
    for (let f = n.startFrame; f < n.startFrame + n.durationFrames && f < nFrames; f++) {
      frames[f][n.pitchMidi - 21] = Math.max(frames[f][n.pitchMidi - 21], n.amplitude);
    }
  }
  return { frames, onsets: frames.map(() => new Array(88).fill(0)), contours: [] };
}

const run = (notes: FrameNote[]) => removeGhostNotes(notes, rawFor(notes), { frameThresh: 0.3 });
const sig = (ns: FrameNote[]) => ns.map((n) => `${n.pitchMidi}@${n.startFrame}`).sort();

describe('removeGhostNotes', () => {
  it('(a) 鳴り続けの弦に、別の音の出だしで出たニセの弾き直しは前の音にまとめる', () => {
    const notes = [
      fn(45, 10, 30, 0.78, 0.9), // A2 を弾く
      fn(57, 40, 26, 0.7, 0.97), // 別の弦で新しい音
      fn(45, 40, 40, 0.65, 0.6), // ← A2 の「ニセの弾き直し」（出だしが弱い。AIは前の音をここで切る）
    ];
    const out = run(notes);
    expect(sig(out)).toEqual(['45@10', '57@40']);
    const a = out.find((n) => n.pitchMidi === 45)!;
    expect(a.startFrame + a.durationFrames).toBe(80); // ゴーストの終わりまでのびる
  });

  it('同じ音を4回弾き直す（同音連打）は消さない', () => {
    const notes = [0, 26, 52, 78].map((s, i) => fn(40, s + 10, 26, 0.75, [0.87, 0.82, 0.85, 0.8][i]));
    expect(run(notes)).toHaveLength(4);
  });

  it('アクセントの後に弱く弾き直した連打も消さない（ほかの音が同時に鳴っていない）', () => {
    const notes = [fn(57, 10, 26, 0.65, 0.97), fn(57, 36, 26, 0.45, 0.6), fn(57, 62, 26, 0.45, 0.62), fn(57, 88, 26, 0.45, 0.6)];
    expect(run(notes)).toHaveLength(4);
  });

  it('同じコードを続けて弾く（全部の音が同時に弾き直される）は消さない', () => {
    const chord = (s: number, on: number[]) => [fn(40, s, 26, 0.65, on[0]), fn(47, s, 26, 0.68, on[1]), fn(52, s + 1, 26, 0.45, on[2])];
    const notes = [...chord(10, [0.87, 0.9, 0.85]), ...chord(36, [0.53, 0.76, 0.81]), ...chord(62, [0.75, 0.85, 0.87])];
    expect(run(notes)).toHaveLength(9);
  });

  it('新しい音と同時でも、出だしが強い弾き直しは本物として残す', () => {
    const notes = [fn(45, 10, 30, 0.78, 0.9), fn(57, 40, 26, 0.7, 0.97), fn(45, 40, 30, 0.75, 0.85)];
    expect(run(notes)).toHaveLength(3);
  });

  it('間があいた同じ音は弾き直し扱いしない', () => {
    const notes = [fn(45, 10, 20, 0.78, 0.9), fn(57, 40, 26, 0.7, 0.97), fn(45, 40, 30, 0.6, 0.55)];
    // 45 は 30 フレームで終わっていて、40 の直前は鳴っていない
    expect(run(notes)).toHaveLength(3);
  });

  it('(b) 単音のオクターブ上の弱いゴーストは消す', () => {
    const notes = [fn(47, 10, 30, 0.7, 0.9), fn(59, 10, 20, 0.35, 0.9)];
    expect(sig(run(notes))).toEqual(['47@10']);
  });

  it('(b) +19（3倍音）は厳しめ：強さの比が 0.5 を超えれば残す', () => {
    expect(run([fn(40, 10, 60, 0.64, 0.9), fn(59, 10, 20, 0.37, 0.86)])).toHaveLength(2); // 0.58 倍 → 残す
    expect(run([fn(40, 10, 60, 0.7, 0.9), fn(59, 10, 20, 0.3, 0.86)])).toHaveLength(1); // 0.43 倍 → 消す
  });

  it('(b) コードの中のオクターブ（ほかに独立した音がある）は消さない', () => {
    const notes = [fn(48, 10, 60, 0.75, 0.9), fn(52, 11, 60, 0.7, 0.9), fn(55, 12, 60, 0.6, 0.85), fn(60, 10, 40, 0.35, 0.8)];
    expect(run(notes)).toHaveLength(4);
  });

  it('(b) 強い音・時間がずれた音は倍音でも消さない', () => {
    expect(run([fn(47, 10, 30, 0.7, 0.9), fn(59, 10, 20, 0.5, 0.9)])).toHaveLength(2); // 強さ 0.5 > 上限 0.45
    expect(run([fn(47, 10, 60, 0.9, 0.9), fn(59, 20, 20, 0.35, 0.9)])).toHaveLength(2); // 10 フレーム後に弾いた
  });

  it('(c) とても短くて弱い音は消す', () => {
    const notes = [fn(60, 10, 30, 0.8, 0.9), fn(66, 50, 6, 0.25, 0.4)];
    expect(sig(run(notes))).toEqual(['60@10']);
  });

  it('入力を書き換えない', () => {
    const notes = [fn(45, 10, 30, 0.78, 0.9), fn(57, 40, 26, 0.7, 0.97), fn(45, 40, 40, 0.65, 0.6)];
    const copy = JSON.stringify(notes);
    run(notes);
    expect(JSON.stringify(notes)).toBe(copy);
  });
});
