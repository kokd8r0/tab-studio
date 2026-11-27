// MIDI取り込みのテスト：@tonejs/midi でMIDIを作って書き出し → importMidi で読み戻して同じか確かめる
import { describe, expect, it } from 'vitest';
import { Midi } from '@tonejs/midi';
import { importMidi } from './midi';

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

describe('importMidi', () => {
  it('テンポ・拍子・音・ドラム判定を読み戻せる', () => {
    const m = new Midi();
    m.header.setTempo(96);
    m.header.timeSignatures.push({ ticks: 0, timeSignature: [3, 4] });
    m.header.update();

    const g = m.addTrack();
    g.name = 'Guitar';
    // わざと順番をばらばらに入れる（読み込み側で並べ替えられるか）
    g.addNote({ midi: 64, time: 1.0, duration: 0.5, velocity: 0.8 });
    g.addNote({ midi: 57, time: 0.0, duration: 0.25, velocity: 0.5 });
    g.addNote({ midi: 60, time: 1.0, duration: 0.5, velocity: 1 });

    const d = m.addTrack();
    d.name = 'Drums';
    d.channel = 9;
    d.addNote({ midi: 36, time: 0, duration: 0.1, velocity: 0.9 });

    m.addTrack(); // 空のトラック → 取り込まれないはず

    const res = importMidi(toArrayBuffer(m.toArray()));
    expect(res.bpm).toBeCloseTo(96, 1);
    expect(res.timeSig).toEqual([3, 4]);
    expect(res.tracks).toHaveLength(2);

    const [gt, dt] = res.tracks;
    expect(gt.name).toBe('Guitar');
    expect(gt.isDrum).toBe(false);
    expect(gt.notes.map((n) => n.pitch)).toEqual([57, 60, 64]);
    expect(gt.notes[0].start).toBeCloseTo(0, 3);
    expect(gt.notes[0].duration).toBeCloseTo(0.25, 2);
    expect(gt.notes[2].start).toBeCloseTo(1.0, 2);
    expect(gt.notes[2].velocity).toBeCloseTo(0.8, 1);
    expect(new Set(gt.notes.map((n) => n.id)).size).toBe(3);

    expect(dt.name).toBe('Drums');
    expect(dt.isDrum).toBe(true);
  });

  it('テンポ・拍子が無いMIDIは 120 / 4/4 になる', () => {
    const m = new Midi();
    m.addTrack().addNote({ midi: 40, time: 0, duration: 1 });
    const res = importMidi(toArrayBuffer(m.toArray()));
    expect(res.bpm).toBe(120);
    expect(res.timeSig).toEqual([4, 4]);
    expect(res.tracks[0].name).toBeTruthy();
  });

  it('MIDIでないデータはエラー', () => {
    expect(() => importMidi(new Uint8Array([1, 2, 3, 4]).buffer)).toThrow();
  });
});
