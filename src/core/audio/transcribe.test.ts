// Basic Pitch を Node（CPU）で実際に動かすテスト。
// ギターっぽい「はじいた音」（倍音 + だんだん小さくなる）を合成して、正しい高さが検出されるか確かめる。
//
// 重いテストなので、環境変数 SKIP_SLOW=1 を付けると飛ばせる:
//   SKIP_SLOW=1 npx vitest run src/core/audio
import { describe, expect, it } from 'vitest';
import { analyzeRaw, notesFromRaw, transcribe } from './transcribe';
import { noteConfidence } from './confidence';

const SR = 22050;

/** MIDI番号 → 周波数（Hz）。A4(69) = 440Hz */
const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

/** 指定した時刻に、はじいた弦のような音を足し込む */
function pluck(buf: Float32Array, midi: number, startSec: number, durSec: number, gain = 0.3) {
  const f0 = midiToHz(midi);
  const s0 = Math.floor(startSec * SR);
  const n = Math.min(buf.length - s0, Math.floor(durSec * SR));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let v = 0;
    for (let k = 1; k <= 8; k++) {
      if (f0 * k > SR / 2) break;
      // 高い倍音ほど小さく、早く消える（弦の音の特徴）
      v += (1 / k) * Math.exp(-t * (1.5 + 0.7 * k)) * Math.sin(2 * Math.PI * f0 * k * t);
    }
    const attack = Math.min(1, t / 0.003); // 3ミリ秒で立ち上がる
    const release = Math.min(1, (n - i) / (0.02 * SR)); // 最後の20ミリ秒で消す
    buf[s0 + i] += gain * attack * release * v;
  }
}

const slow = process.env.SKIP_SLOW ? it.skip : it;

describe('transcribe (Basic Pitch, Node CPU)', () => {
  slow(
    'A3 → E4 → Cメジャー三和音 を検出できる',
    async () => {
      const audio = new Float32Array(Math.floor(SR * 5));
      pluck(audio, 57, 0.2, 1.0); // A3
      pluck(audio, 64, 1.4, 1.0); // E4
      pluck(audio, 60, 2.6, 1.6, 0.2); // C4 ┐
      pluck(audio, 64, 2.6, 1.6, 0.2); // E4 ├ Cメジャー
      pluck(audio, 67, 2.6, 1.6, 0.2); // G4 ┘

      const progress: number[] = [];
      const t0 = Date.now();
      const notes = await transcribe(
        audio,
        { backend: 'cpu' },
        (r) => progress.push(r),
        undefined,
        10, // timeOffset（5番目の引数）
      );
      const ms = Date.now() - t0;
      // 結果をログに出す（何秒かかったか・何が見つかったか）
      console.log(
        `[transcribe] ${ms} ms, ${notes.length} notes:\n` +
          notes
            .map((n) => `  pitch=${n.pitch} start=${n.start.toFixed(3)} dur=${n.duration.toFixed(3)} vel=${n.velocity.toFixed(2)}`)
            .join('\n'),
      );

      // timeOffset（10秒）が足されている
      const rel = notes.map((n) => ({ ...n, start: n.start - 10 }));
      const pitchesIn = (a: number, b: number) =>
        new Set(rel.filter((n) => n.start >= a && n.start < b).map((n) => n.pitch));

      expect(pitchesIn(0.1, 0.4).has(57)).toBe(true); // A3
      expect(pitchesIn(1.3, 1.6).has(64)).toBe(true); // E4
      const chord = pitchesIn(2.5, 2.8);
      expect(chord.has(60) && chord.has(64) && chord.has(67)).toBe(true); // C E G

      // すべてギターの音域、ID は重複なし、強さは 0〜1
      for (const n of notes) {
        expect(n.pitch).toBeGreaterThanOrEqual(40);
        expect(n.pitch).toBeLessThanOrEqual(86);
        expect(n.velocity).toBeGreaterThanOrEqual(0);
        expect(n.velocity).toBeLessThanOrEqual(1);
      }
      expect(new Set(notes.map((n) => n.id)).size).toBe(notes.length);
      // 進み具合は 0〜1 で、最後は 1
      expect(progress[progress.length - 1]).toBe(1);
      expect(progress.every((p) => p >= 0 && p <= 1)).toBe(true);
    },
    180_000,
  );

  slow(
    '中止（AbortSignal）すると AbortError になる',
    async () => {
      const ac = new AbortController();
      ac.abort();
      await expect(transcribe(new Float32Array(SR), { backend: 'cpu' }, undefined, ac.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });
      // 途中で中止
      const ac2 = new AbortController();
      const p = transcribe(new Float32Array(SR * 6), { backend: 'cpu' }, (r) => {
        if (r > 0.2) ac2.abort();
      }, ac2.signal);
      await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    },
    120_000,
  );

  slow(
    'opts.timeOffset でも時刻がずれる',
    async () => {
      const audio = new Float32Array(SR * 2);
      pluck(audio, 57, 0.3, 1.0);
      const notes = await transcribe(audio, { backend: 'cpu', timeOffset: 100 });
      expect(notes.some((n) => n.pitch === 57 && n.start > 100.2 && n.start < 100.4)).toBe(true);
    },
    120_000,
  );

  slow(
    '同じ音を4回弾き直しても既定設定で4つとも残る／analyzeRaw → notesFromRaw（波形つき）は transcribe と同じ',
    async () => {
      const audio = new Float32Array(Math.floor(SR * 3.2));
      // A3 を 0.3 秒おきに4回（同じ弦で弾き直す＝前の音はそこで止まる）、そのあと E2 + A3 を同時に
      for (let i = 0; i < 4; i++) pluck(audio, 57, 0.2 + i * 0.3, 0.3, i === 0 ? 0.3 : 0.2);
      pluck(audio, 40, 1.8, 1.2, 0.3);
      pluck(audio, 57, 1.8, 1.2, 0.2);

      const raw = await analyzeRaw(audio, { backend: 'cpu' });
      expect(raw.frames.length).toBe(Math.floor(audio.length / 256));
      expect(raw.frames[0]).toHaveLength(88);
      const notes = notesFromRaw(raw, {}, 0, audio);
      console.log(
        '[repeat] ' + notes.map((n) => `${n.pitch}@${n.start.toFixed(2)} v=${n.velocity.toFixed(2)} c=${noteConfidence(n).toFixed(2)}`).join(', '),
      );
      for (let i = 0; i < 4; i++) {
        const t = 0.2 + i * 0.3;
        expect(notes.some((n) => n.pitch === 57 && Math.abs(n.start - t) < 0.05)).toBe(true);
      }
      expect(notes.some((n) => n.pitch === 40 && Math.abs(n.start - 1.8) < 0.05)).toBe(true);
      expect(notes.some((n) => n.pitch === 57 && Math.abs(n.start - 1.8) < 0.05)).toBe(true);
      for (const n of notes) {
        const c = noteConfidence(n);
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }

      // 出だしの合わせ直しで、本当の出だしに近づく（波形を渡さない＝AIのフレーム刻みのまま と比べる）
      const plain = notesFromRaw(raw, {}, 0);
      const err = (ns: typeof notes) => {
        let s = 0;
        for (let i = 0; i < 4; i++) {
          const t = 0.2 + i * 0.3;
          const n = ns.find((m) => m.pitch === 57 && Math.abs(m.start - t) < 0.05)!;
          s += Math.abs(n.start - t);
        }
        return s / 4;
      };
      console.log(`[repeat] 出だしのずれ（平均）: 合わせ直しなし ${(err(plain) * 1000).toFixed(1)}ms → あり ${(err(notes) * 1000).toFixed(1)}ms`);
      expect(err(notes)).toBeLessThan(err(plain) + 0.001);
      expect(err(notes)).toBeLessThan(0.006);

      // transcribe（AIをもう1回回す）と同じ結果（ID 以外）
      const again = await transcribe(audio, { backend: 'cpu' });
      const strip = (ns: typeof notes) => ns.map(({ id: _id, ...rest }) => rest);
      expect(strip(again)).toEqual(strip(notes));
    },
    180_000,
  );

  it('空の音なら空の結果（モデルを読まない）', async () => {
    expect(await transcribe(new Float32Array(0), { backend: 'cpu' })).toEqual([]);
    expect(await analyzeRaw(new Float32Array(0), { backend: 'cpu' })).toEqual({ frames: [], onsets: [], contours: [] });
  });
});
