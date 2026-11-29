// Guitar Pro（.gp3 .gp4 .gp5 .gpx .gp）と MusicXML を読む。
// 中身を読むのは alphaTab（楽譜ソフトのオープンソース部品）。大きいので、使うときだけ読み込む。
//
// alphaTab の決まり：弦の番号は「1 = いちばん低い弦」、チューニングの配列は「0 = いちばん高い弦」。
// このアプリは「1弦 = いちばん細い（高い）弦」なので、弦の番号だけひっくり返す。
// 時間は「拍の位置（tick、4分音符 = 960）」をテンポ変化をたどって秒に直す。
// ※ リピート記号は展開しない（楽譜に書いてある順に1回ずつ並べる）。
import { newNoteId } from '../audio/ids';
import { assignTab } from '../tab';
import type { NoteEvent, TabNote } from '../types';
import { STANDARD_TUNING } from '../types';
import type { ImportedScore, ImportedTrack } from './types';

const TICKS_PER_QUARTER = 960;

/** 拡張子から、このファイルで読めそうか */
export function isScoreFileName(name: string): boolean {
  return /\.(gp|gp3|gp4|gp5|gpx|musicxml|mxl|xml)$/i.test(name);
}

type AT = typeof import('@coderline/alphatab');

let atPromise: Promise<AT> | null = null;
function loadAlphaTab(): Promise<AT> {
  atPromise ??= import('@coderline/alphatab/core') as unknown as Promise<AT>;
  return atPromise;
}

interface TempoPoint {
  tick: number;
  bpm: number;
}

/** tick → 秒（テンポが途中で変わっても正しく） */
function makeTickToSec(points: TempoPoint[]) {
  const pts = points.slice().sort((a, b) => a.tick - b.tick);
  // 各区間の始まりの秒を先に計算しておく
  const secAt: number[] = [];
  let sec = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) sec += ((pts[i].tick - pts[i - 1].tick) / TICKS_PER_QUARTER) * (60 / pts[i - 1].bpm);
    secAt.push(sec);
  }
  return (tick: number) => {
    let i = pts.length - 1;
    while (i > 0 && pts[i].tick > tick) i--;
    return secAt[i] + ((tick - pts[i].tick) / TICKS_PER_QUARTER) * (60 / pts[i].bpm);
  };
}

export async function parseScoreFile(data: ArrayBuffer | Uint8Array): Promise<ImportedScore> {
  const at = await loadAlphaTab();
  const settings = new at.Settings();
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let score: InstanceType<AT['model']['Score']>;
  try {
    score = at.importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
  } catch (e) {
    throw new Error('このファイルは読めませんでした（Guitar Pro か MusicXML の形式か確かめてください）' + (e instanceof Error && e.message ? `：${e.message}` : ''));
  }
  const warnings: string[] = [];

  // テンポの変化
  const points: TempoPoint[] = [{ tick: 0, bpm: score.tempo || 120 }];
  let hasRepeat = false;
  for (const mb of score.masterBars) {
    const len = mb.calculateDuration();
    for (const a of mb.tempoAutomations ?? []) points.push({ tick: mb.start + a.ratioPosition * len, bpm: a.value });
    if (mb.isRepeatStart || mb.repeatCount > 0) hasRepeat = true;
  }
  if (hasRepeat) warnings.push('くり返し記号は展開せず、書いてある順に1回ずつ並べました');
  const toSec = makeTickToSec(points);
  const first = score.masterBars[0];

  const tracks: ImportedTrack[] = [];
  for (const tr of score.tracks) {
    const st = tr.staves[0];
    if (!st) continue;
    const name = tr.name || tr.shortName || `トラック${tracks.length + 1}`;
    if (st.isPercussion) {
      tracks.push({ name, instrument: 'guitar', tuning: STANDARD_TUNING.slice(), capo: 0, notes: [], isDrum: true });
      continue;
    }
    const tuning: number[] = (st.tuning ?? []).slice();
    const hasTab = tuning.length >= 4;
    const nStr = tuning.length;
    const capo = hasTab ? st.capo || 0 : 0;
    const instrument = hasTab && nStr <= 5 ? 'bass' : 'guitar';
    const raw: (NoteEvent & { s?: number; f?: number })[] = [];
    // 前の音とタイでつながっている音は、前の音をのばす
    const lastByPitch = new Map<number, NoteEvent>();
    for (const staff of tr.staves.slice(0, 1)) {
      for (const bar of staff.bars) {
        for (const voice of bar.voices) {
          for (const b of voice.beats) {
            if (b.isRest) continue;
            const t0 = toSec(b.absolutePlaybackStart);
            const t1 = toSec(b.absolutePlaybackStart + Math.max(1, b.playbackDuration));
            for (const n of b.notes) {
              if (n.isDead) continue;
              const pitch = n.realValue;
              if (n.isTieDestination) {
                const prev = lastByPitch.get(pitch);
                if (prev) {
                  prev.duration = Math.max(prev.duration, t1 - prev.start);
                  continue;
                }
              }
              const ev = {
                id: newNoteId('g'),
                pitch,
                start: t0,
                duration: Math.max(0.03, t1 - t0),
                velocity: 0.8,
                s: hasTab && n.string > 0 ? nStr - n.string + 1 : undefined,
                f: hasTab ? n.fret : undefined,
              };
              raw.push(ev);
              lastByPitch.set(pitch, ev);
            }
          }
        }
      }
    }
    let notes: TabNote[];
    if (hasTab) {
      notes = raw.map(({ s, f, ...n }) => ({ ...n, string: s ?? 1, fret: f ?? 0 }));
    } else {
      // 五線譜だけのパート（ピアノや歌など）は、ギターで弾ける場所を自動で決める
      notes = assignTab(raw.map(({ s: _s, f: _f, ...n }) => n), { tuning: STANDARD_TUNING, capo: 0 });
    }
    notes.sort((a, b) => a.start - b.start || a.string - b.string);
    tracks.push({ name, instrument, tuning: hasTab ? tuning : STANDARD_TUNING.slice(), capo, notes });
  }
  if (!tracks.some((t) => !t.isDrum && t.notes.length)) warnings.push('音の入ったパートが見つかりませんでした');
  return {
    title: score.title || undefined,
    artist: score.artist || undefined,
    bpm: Math.round(score.tempo || 120),
    timeSig: [first?.timeSignatureNumerator ?? 4, first?.timeSignatureDenominator ?? 4],
    tracks,
    warnings,
  };
}
