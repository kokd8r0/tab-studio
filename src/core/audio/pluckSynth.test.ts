import { describe, expect, it } from 'vitest';
import { synthPluck, synthPluckBright, spectralFlatness } from './pluckSynth';

const SR = 48000;
/** 前の作り方（カープラス・ストロング法）を再現して比べる */
function oldKs(pitch: number): Float32Array {
  const f = 440 * Math.pow(2, (pitch - 69) / 12);
  const len = Math.floor(SR * 0.5);
  const out = new Float32Array(len);
  const period = SR / f;
  const N = Math.max(2, Math.floor(period));
  const frac = period - N;
  const ring = new Float32Array(N);
  let seed = 7;
  let prev = 0;
  for (let i = 0; i < N; i++) {
    seed = (seed * 16807) % 2147483647;
    prev = prev * 0.5 + ((seed / 2147483647) * 2 - 1) * 0.5;
    ring[i] = prev;
  }
  const decay = 0.996 + Math.min(0.0035, (60 - Math.min(pitch, 60)) * 0.00015);
  let idx = 0;
  let last = 0;
  for (let i = 0; i < len; i++) {
    const a = ring[idx];
    const b = ring[(idx + 1) % N];
    const v = decay * (0.5 * (a + b));
    ring[idx] = v * (1 - frac) + last * frac;
    last = v;
    out[i] = a;
    idx = (idx + 1) % N;
  }
  return out;
}

describe('synthPluck', () => {
  it('ベースの低い音で、前の作り方よりずっと雑音が少ない', () => {
    for (const p of [28, 33, 38, 43]) {
      const nu = spectralFlatness(synthPluck(SR, p, { seconds: 0.5 }), SR);
      const ol = spectralFlatness(oldKs(p), SR);
      console.log(p, 'new', nu.toFixed(4), 'old', ol.toFixed(4));
      expect(nu).toBeLessThan(ol * 0.5);
    }
  });
  it('音の高さが合っている（いちばん強い周期）', () => {
    for (const p of [33, 45, 64]) {
      const x = synthPluck(SR, p, { seconds: 0.6 });
      const f0 = 440 * Math.pow(2, (p - 69) / 12);
      // 自己相関で周期を調べる
      const seg = x.subarray(SR * 0.1, SR * 0.1 + 8192);
      let best = 0;
      let bestLag = 0;
      for (let lag = Math.floor(SR / (f0 * 1.2)); lag < SR / (f0 * 0.8); lag++) {
        let s = 0;
        for (let i = 0; i + lag < seg.length; i++) s += seg[i] * seg[i + lag];
        if (s > best) {
          best = s;
          bestLag = lag;
        }
      }
      expect(Math.abs(SR / bestLag - f0) / f0).toBeLessThan(0.02);
    }
  });
  it('最大1にそろい、はじめと終わりがなめらか', () => {
    const x = synthPluck(SR, 40);
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThanOrEqual(1.0001);
    expect(Math.abs(x[0])).toBeLessThan(0.01);
    expect(Math.abs(x[x.length - 1])).toBeLessThan(0.01);
  });
});

describe('synthPluckBright（前のジャキジャキした音）', () => {
  it('ギターの高さは前の作り方と同じ波形', () => {
    for (const p of [52, 64, 76]) {
      const a = oldKs(p);
      const b = synthPluckBright(SR, p, { seconds: 0.5, seed: 7 });
      let pk = 0;
      for (let i = 0; i < SR / 10; i++) pk = Math.max(pk, Math.abs(a[i]));
      let err = 0;
      for (let i = 0; i < SR * 0.4; i++) err = Math.max(err, Math.abs(a[i] / pk - b[i]));
      expect(err).toBeLessThan(1e-4);
    }
  });
  it('ベースの低い音は前より雑音が少ないが、やわらかい音よりは明るい', () => {
    for (const p of [28, 33, 38, 43]) {
      const br = synthPluckBright(SR, p, { seconds: 0.5, seed: 7 });
      const ol = spectralFlatness(oldKs(p), SR);
      const fl = spectralFlatness(br, SR);
      const bright = (x: Float32Array) => {
        // 1kHz より上の成分の割合（明るさの目安）
        let hi = 0;
        let all = 0;
        let prev = 0;
        for (let i = Math.floor(SR * 0.02); i < SR * 0.12; i++) {
          const d = x[i] - prev;
          prev = x[i];
          hi += d * d;
          all += x[i] * x[i];
        }
        return hi / all;
      };
      const soft = synthPluck(SR, p, { seconds: 0.5 });
      console.log(p, 'flat old', ol.toFixed(3), 'bright', fl.toFixed(3), '| brightness bright', bright(br).toFixed(4), 'soft', bright(soft).toFixed(4));
      expect(fl).toBeLessThan(ol * 0.6);
      expect(bright(br)).toBeGreaterThan(bright(soft));
    }
  });
  it('音の高さが合っている', () => {
    for (const p of [33, 45, 64]) {
      const x = synthPluckBright(SR, p, { seconds: 0.6, seed: 3 });
      const f0 = 440 * Math.pow(2, (p - 69) / 12);
      const seg = x.subarray(SR * 0.1, SR * 0.1 + 8192);
      let best = 0;
      let bestLag = 0;
      for (let lag = Math.floor(SR / (f0 * 1.2)); lag < SR / (f0 * 0.8); lag++) {
        let s = 0;
        for (let i = 0; i + lag < seg.length; i++) s += seg[i] * seg[i + lag];
        if (s > best) {
          best = s;
          bestLag = lag;
        }
      }
      expect(Math.abs(SR / bestLag - f0) / f0).toBeLessThan(0.02);
    }
  });
});
