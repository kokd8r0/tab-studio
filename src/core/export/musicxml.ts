// MusicXML 4.0（partwise）書き出し。
// TAB 譜だけの1パート "Guitar"（ベースなら "Bass"）。音の高さは「実際に鳴る音（実音）」で書く。
// 線の数（staff-lines）と staff-tuning の数は、弦の数（チューニング配列の長さ）にそろえる。
// （ギターの五線譜はふつう1オクターブ上に書くが、ここでは五線譜を作らないので
//   <transpose> は付けない。staff-tuning も実音なので、全体がそろっている）

import { instrumentOf, type Project } from '../types';
import { buildMeasures, type MEvent } from './rhythm';

const GRID = 4; // 1拍 = 4ティック（16分音符まで）。divisions もこの値

/** XML の特殊文字をエスケープし、XML で使えない制御文字を取り除く */
export function escapeXml(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const STEPS: [string, number][] = [
  ['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0],
  ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0],
];

/** MIDI 番号 → MusicXML の音名（シャープで表す）。例: 64 → E4 */
export function midiToPitch(midi: number): { step: string; alter: number; octave: number } {
  const m = Math.round(midi);
  const [step, alter] = STEPS[((m % 12) + 12) % 12];
  return { step, alter, octave: Math.floor(m / 12) - 1 };
}

function pitchXml(tag: 'pitch' | 'tuning', midi: number): string {
  const p = midiToPitch(midi);
  const pre = tag === 'pitch' ? '' : 'tuning-';
  return (
    `<${pre}step>${p.step}</${pre}step>` +
    (p.alter ? `<${pre}alter>${p.alter}</${pre}alter>` : '') +
    `<${pre}octave>${p.octave}</${pre}octave>`
  );
}

function eventXml(ev: MEvent, project: Project, ind: string): string {
  const lines: string[] = [];
  const typeXml = ev.measureRest ? '' : `<type>${ev.type}</type>` + '<dot/>'.repeat(ev.dots);

  if (ev.kind === 'rest') {
    lines.push(
      `${ind}<note>` +
        (ev.measureRest ? '<rest measure="yes"/>' : '<rest/>') +
        `<duration>${ev.durTick}</duration><voice>1</voice>${typeXml}</note>`,
    );
    return lines.join('\n');
  }

  ev.notes.forEach((n, i) => {
    // 鳴る音 = 開放弦 + カポ + フレット
    const open = project.tuning[n.string - 1] ?? 64;
    const sounding = open + project.capo + n.fret;
    const ties =
      (ev.tieStop ? '<tie type="stop"/>' : '') + (ev.tieStart ? '<tie type="start"/>' : '');
    const tied =
      (ev.tieStop ? '<tied type="stop"/>' : '') + (ev.tieStart ? '<tied type="start"/>' : '');
    lines.push(
      `${ind}<note>` +
        (i > 0 ? '<chord/>' : '') +
        `<pitch>${pitchXml('pitch', sounding)}</pitch>` +
        `<duration>${ev.durTick}</duration>${ties}<voice>1</voice>${typeXml}` +
        `<notations>${tied}<technical><string>${n.string}</string><fret>${n.fret}</fret></technical></notations>` +
        `</note>`,
    );
  });
  return lines.join('\n');
}

/** プロジェクトを MusicXML 4.0（partwise）の文字列にする */
export function toMusicXML(project: Project): string {
  const measures = buildMeasures(project, GRID);
  const [beats, beatType] = project.timeSig;
  const bpm = Math.round(project.bpm * 100) / 100;
  const today = new Date().toISOString().slice(0, 10);
  const title = project.title?.trim() || 'Untitled';

  const nStrings = project.tuning.length;
  const isBass = instrumentOf(project) === 'bass';

  // staff-tuning：line 1 = いちばん低い弦（ギターは6弦、4弦ベースは4弦）
  const tuningXml: string[] = [];
  for (let line = 1; line <= nStrings; line++) {
    const stringNo = nStrings + 1 - line;
    const midi = project.tuning[stringNo - 1];
    tuningXml.push(`            <staff-tuning line="${line}">${pitchXml('tuning', midi)}</staff-tuning>`);
  }

  const out: string[] = [];
  out.push('<?xml version="1.0" encoding="UTF-8" standalone="no"?>');
  out.push(
    '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
  );
  out.push('<score-partwise version="4.0">');
  out.push(`  <work><work-title>${escapeXml(title)}</work-title></work>`);
  out.push('  <identification>');
  if (project.artist) out.push(`    <creator type="composer">${escapeXml(project.artist)}</creator>`);
  out.push(`    <encoding><software>TAB Studio</software><encoding-date>${today}</encoding-date></encoding>`);
  out.push('  </identification>');
  out.push('  <part-list>');
  out.push('    <score-part id="P1">');
  // midi-program は 1始まりの GM 番号（26 = アコギ（スチール弦）、34 = エレキベース（指弾き））
  out.push(`      <part-name>${isBass ? 'Bass' : 'Guitar'}</part-name>`);
  out.push(
    `      <score-instrument id="P1-I1"><instrument-name>${isBass ? 'Electric Bass (finger)' : 'Acoustic Guitar (steel)'}</instrument-name></score-instrument>`,
  );
  out.push(
    `      <midi-instrument id="P1-I1"><midi-channel>1</midi-channel><midi-program>${isBass ? 34 : 26}</midi-program></midi-instrument>`,
  );
  out.push('    </score-part>');
  out.push('  </part-list>');
  out.push('  <part id="P1">');

  measures.forEach((m, mi) => {
    out.push(`    <measure number="${m.number}">`);
    if (mi === 0) {
      out.push('      <attributes>');
      out.push(`        <divisions>${GRID}</divisions>`);
      out.push('        <key><fifths>0</fifths></key>');
      out.push(`        <time><beats>${beats}</beats><beat-type>${beatType}</beat-type></time>`);
      // TAB 記号の位置：上から2本目の線（6本線なら line 5、4本線なら line 3）
      out.push(`        <clef><sign>TAB</sign><line>${Math.max(1, nStrings - 1)}</line></clef>`);
      out.push('        <staff-details>');
      out.push(`          <staff-lines>${nStrings}</staff-lines>`);
      out.push(...tuningXml);
      if (project.capo > 0) out.push(`          <capo>${project.capo}</capo>`);
      out.push('        </staff-details>');
      out.push('      </attributes>');
      out.push('      <direction placement="above">');
      out.push(
        `        <direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${bpm}</per-minute></metronome></direction-type>`,
      );
      out.push(`        <sound tempo="${bpm}"/>`);
      out.push('      </direction>');
    }
    for (const ev of m.events) out.push(eventXml(ev, project, '      '));
    if (mi === measures.length - 1) {
      out.push('      <barline location="right"><bar-style>light-heavy</bar-style></barline>');
    }
    out.push('    </measure>');
  });

  out.push('  </part>');
  out.push('</score-partwise>');
  return out.join('\n') + '\n';
}
