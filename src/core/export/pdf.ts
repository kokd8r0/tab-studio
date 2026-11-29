// PDF 書き出し（jsPDF）。A4 縦、TAB 譜。線の本数 = 弦の数（ギター 6、ベース 4 か 5）。
//
// 日本語について：jsPDF に最初から入っているフォントは日本語を描けない。
// そこで、曲名など ASCII 以外を含む文字だけは
//   ブラウザ（document がある）… canvas に描いて画像として貼る
//   Node（テスト）… ASCII 以外を取り除いた文字で代用
// フレット番号などの数字は、ふつうの文字（ベクター）のまま描く。

import { jsPDF } from 'jspdf';
import type { Project } from '../types';
import { BASS5_STANDARD_TUNING, BASS_STANDARD_TUNING, STANDARD_TUNING, instrumentOf } from '../types';
import { beatGroupTicks, buildMeasures, type MEvent, type Measure } from './rhythm';

const GRID = 4;

// ── レイアウト（単位 mm）
const PAGE_W = 210;
const PAGE_H = 297;
const MARGIN_X = 15;
const MARGIN_TOP = 15;
const MARGIN_BOTTOM = 15;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const LINE_GAP = 2.8; // TAB の線の間隔
const SYS_TOP_PAD = 5; // 小節番号のぶん
const SYS_BOTTOM_PAD = 10; // リズム（符尾）のぶん
const SYS_GAP = 6;
/** 譜表の高さ（線が n 本なら、すき間は n − 1 個） */
const staffHeight = (nStrings: number) => LINE_GAP * (nStrings - 1);
const systemHeight = (nStrings: number) => SYS_TOP_PAD + staffHeight(nStrings) + SYS_BOTTOM_PAD + SYS_GAP;
const CLEF_W = 8;
const TIMESIG_W = 6;
const MAX_PER_SYSTEM = 4;
const FRET_PT = 8;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BEAM_LEVEL: Record<string, number> = { eighth: 1, '16th': 2, '32nd': 3 };

const isAscii = (s: string) => /^[\x20-\x7E]*$/.test(s);

/** ASCII 以外を取り除く（Node での代用表示） */
function asciiFallback(s: string, fallback: string): string {
  const t = s.replace(/[^\x20-\x7E]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t || fallback;
}

interface TextOpts {
  size: number; // pt
  bold?: boolean;
  align?: 'left' | 'center' | 'right';
  maxWidth?: number; // mm。はみ出すときは縮める
  fallback?: string;
}

/**
 * 文字を描く。ASCII だけならベクター文字、日本語などを含むなら canvas 画像。
 * (x, y) は文字のベースライン（下の線）の位置。
 */
function drawText(doc: jsPDF, text: string, x: number, y: number, o: TextOpts): void {
  const align = o.align ?? 'left';
  const hasDom = typeof document !== 'undefined';
  if (!isAscii(text) && hasDom) {
    if (drawTextAsImage(doc, text, x, y, o)) return;
  }
  const s = isAscii(text) ? text : asciiFallback(text, o.fallback ?? '');
  if (!s) return;
  doc.setFont('helvetica', o.bold ? 'bold' : 'normal');
  let size = o.size;
  doc.setFontSize(size);
  if (o.maxWidth) {
    while (size > 6 && doc.getTextWidth(s) > o.maxWidth) {
      size -= 0.5;
      doc.setFontSize(size);
    }
  }
  doc.text(s, x, y, { align, baseline: 'alphabetic' });
}

/** canvas に文字を描いて PNG 画像として貼る（ブラウザ専用）。失敗したら false */
function drawTextAsImage(doc: jsPDF, text: string, x: number, y: number, o: TextOpts): boolean {
  try {
    const S = 6; // 1pt あたりのピクセル数（大きいほどくっきり）
    const fontPx = o.size * S;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    const font =
      `${o.bold ? 'bold ' : ''}${fontPx}px -apple-system, "Hiragino Sans", "Hiragino Kaku Gothic ProN", ` +
      `"Noto Sans JP", "Yu Gothic", "Meiryo", sans-serif`;
    ctx.font = font;
    const w = Math.ceil(ctx.measureText(text).width) + 4;
    const ascent = fontPx * 1.0;
    const h = Math.ceil(fontPx * 1.3);
    canvas.width = w;
    canvas.height = h;
    ctx.font = font; // サイズ変更で設定が消えるので再設定
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(text, 2, ascent);
    const url = canvas.toDataURL('image/png');

    const pxToMm = 0.3528 / S;
    let wMm = w * pxToMm;
    let hMm = h * pxToMm;
    let ascMm = ascent * pxToMm;
    if (o.maxWidth && wMm > o.maxWidth) {
      const k = o.maxWidth / wMm;
      wMm *= k;
      hMm *= k;
      ascMm *= k;
    }
    const align = o.align ?? 'left';
    const left = align === 'center' ? x - wMm / 2 : align === 'right' ? x - wMm : x;
    doc.addImage(url, 'PNG', left, y - ascMm, wMm, hMm);
    return true;
  } catch {
    return false;
  }
}

/** ♩ の記号を線と丸で描く（フォントに頼らない）。右端の x を返す */
function drawQuarterGlyph(doc: jsPDF, x: number, y: number): number {
  doc.setFillColor(0, 0, 0);
  doc.setDrawColor(0, 0, 0);
  doc.ellipse(x + 0.9, y - 0.6, 0.95, 0.65, 'F');
  doc.setLineWidth(0.25);
  doc.line(x + 1.75, y - 0.6, x + 1.75, y - 4.2);
  return x + 2.4;
}

function tuningLabel(p: Project): string {
  const t = p.tuning;
  const names = [...t].reverse().map((m) => NOTE_NAMES[((m % 12) + 12) % 12]).join(' ');
  const same = (ref: number[]) => t.length === ref.length && t.every((v, i) => v === ref[i]);
  const bass = instrumentOf(p) === 'bass';
  const std = bass ? same(BASS_STANDARD_TUNING) || same(BASS5_STANDARD_TUNING) : same(STANDARD_TUNING);
  const head = bass ? `Bass (${t.length}-string) ` : '';
  let s = std ? `${head}Tuning: Standard (${names})` : `${head}Tuning: ${names}`;
  if (p.capo > 0) s += `   Capo ${p.capo}`;
  return s;
}

// ── 小節の幅
function eventWidth(ev: MEvent): number {
  const base = 3 + 2 * Math.sqrt(ev.durTick / GRID);
  const wide = ev.notes.some((n) => n.fret >= 10) ? 1.2 : 0;
  return base + wide;
}
const MEASURE_PAD_L = 3;
const MEASURE_PAD_R = 2;
const MIN_MEASURE_W = 22;

function naturalWidth(m: Measure): number {
  const w = MEASURE_PAD_L + MEASURE_PAD_R + m.events.reduce((a, e) => a + eventWidth(e), 0);
  return Math.max(MIN_MEASURE_W, w);
}

interface System {
  measures: Measure[];
  widths: number[]; // 拡大後の幅
}

/** 小節を段（システム）に詰める。1段に最大 4 小節、混んだ小節は少なめ */
function layoutSystems(measures: Measure[]): System[] {
  const systems: System[] = [];
  let cur: Measure[] = [];
  let curW = 0;
  const avail = (first: boolean) => CONTENT_W - CLEF_W - (first ? TIMESIG_W : 0);
  const flush = (isLast: boolean) => {
    if (!cur.length) return;
    const first = systems.length === 0;
    const nat = cur.map(naturalWidth);
    const sum = nat.reduce((a, b) => a + b, 0);
    let k = avail(first) / sum;
    // 最後の段は、少ないときに引き伸ばしすぎない
    if (isLast && cur.length < MAX_PER_SYSTEM) k = Math.min(k, 1.4);
    systems.push({ measures: cur, widths: nat.map((w) => w * k) });
    cur = [];
    curW = 0;
  };
  for (const m of measures) {
    const w = naturalWidth(m);
    const first = systems.length === 0;
    if (cur.length && (cur.length >= MAX_PER_SYSTEM || curW + w > avail(first))) flush(false);
    cur.push(m);
    curW += w;
  }
  flush(true);
  return systems;
}

/** プロジェクトを PDF にする（A4 縦）。返り値は application/pdf の Blob */
export async function toPdf(project: Project): Promise<Blob> {
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const measures = buildMeasures(project, GRID);
  const [num, den] = project.timeSig;
  const beatGroup = beatGroupTicks(project.timeSig, GRID); // 連桁でつなぐまとまり

  // ── 見出し
  let y = MARGIN_TOP + 7;
  drawText(doc, project.title?.trim() || 'Untitled', PAGE_W / 2, y, {
    size: 18, bold: true, align: 'center', maxWidth: CONTENT_W, fallback: 'Untitled',
  });
  if (project.artist?.trim()) {
    y += 7;
    drawText(doc, project.artist.trim(), PAGE_W / 2, y, { size: 11, align: 'center', maxWidth: CONTENT_W });
  }
  y += 9;
  const gx = drawQuarterGlyph(doc, MARGIN_X, y);
  drawText(doc, ` = ${Math.round(project.bpm)}`, gx, y, { size: 10 });
  drawText(doc, tuningLabel(project), PAGE_W - MARGIN_X, y, { size: 9, align: 'right' });
  y += 6;

  // ── TAB 譜の段
  const nStrings = Math.max(1, project.tuning.length);
  const STAFF_H = staffHeight(nStrings);
  const SYSTEM_H = systemHeight(nStrings);
  // 線が少ない（ベース）と譜表が低いので、TAB の文字と拍子の数字を小さくする
  const scale = Math.min(1, STAFF_H / staffHeight(6));
  const systems = layoutSystems(measures);
  systems.forEach((sys, si) => {
    if (y + SYSTEM_H > PAGE_H - MARGIN_BOTTOM + SYS_GAP) {
      doc.addPage();
      y = MARGIN_TOP;
    }
    const top = y + SYS_TOP_PAD; // 1弦（いちばん上の線）
    const bottom = top + STAFF_H; // いちばん太い弦（ギター 6弦、ベース 4弦/5弦）
    const left = MARGIN_X;
    const isFirst = si === 0;
    const measuresX0 = left + CLEF_W + (isFirst ? TIMESIG_W : 0);
    const right = measuresX0 + sys.widths.reduce((a, b) => a + b, 0);
    const lineY = (s: number) => top + (s - 1) * LINE_GAP;

    // 弦の数だけ線を引く
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.15);
    for (let s = 1; s <= nStrings; s++) doc.line(left, lineY(s), right, lineY(s));
    // 左端の線
    doc.setLineWidth(0.3);
    doc.line(left, top, left, bottom);

    // TAB の文字
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10 * Math.max(0.6, scale));
    ['T', 'A', 'B'].forEach((ch, i) => {
      const cy = top + STAFF_H * ((i * 2 + 1) / 6);
      const hh = 1.9 * Math.max(0.6, scale);
      doc.setFillColor(255, 255, 255);
      doc.rect(left + CLEF_W / 2 - 1.6, cy - hh, 3.2, hh * 2, 'F');
      doc.text(ch, left + CLEF_W / 2, cy, { align: 'center', baseline: 'middle' });
    });

    // 拍子（最初の段だけ）
    if (isFirst) {
      const tx = left + CLEF_W + TIMESIG_W / 2;
      doc.setFontSize(13 * Math.max(0.6, scale));
      const th = 2.2 * Math.max(0.6, scale);
      for (const [val, cy] of [[num, top + STAFF_H * 0.28], [den, top + STAFF_H * 0.75]] as const) {
        const str = String(val);
        const w = doc.getTextWidth(str);
        doc.setFillColor(255, 255, 255);
        doc.rect(tx - w / 2 - 0.3, cy - th, w + 0.6, th * 2, 'F');
        doc.text(str, tx, cy, { align: 'center', baseline: 'middle' });
      }
    }

    // 小節
    let mx = measuresX0;
    sys.measures.forEach((m, mi) => {
      const mw = sys.widths[mi];
      const k = mw / naturalWidth(m);
      const isLastMeasure = m.number === measures[measures.length - 1].number;

      // 小節番号
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(90, 90, 90);
      doc.text(String(m.number), mx + 0.5, top - 1.6, { baseline: 'alphabetic' });
      doc.setTextColor(0, 0, 0);

      // 小節線（右端）
      doc.setDrawColor(0, 0, 0);
      if (isLastMeasure) {
        doc.setLineWidth(0.2);
        doc.line(mx + mw - 1.3, top, mx + mw - 1.3, bottom);
        doc.setLineWidth(0.9);
        doc.line(mx + mw - 0.45, top, mx + mw - 0.45, bottom);
      } else {
        doc.setLineWidth(0.25);
        doc.line(mx + mw, top, mx + mw, bottom);
      }

      // 各イベントの x 位置
      const xs: number[] = [];
      let cx = mx + MEASURE_PAD_L * k;
      for (const ev of m.events) {
        xs.push(cx + 1.2);
        cx += eventWidth(ev) * k;
      }

      // フレット番号（白い四角の上に数字）
      doc.setFont('helvetica', 'normal');
      for (let i = 0; i < m.events.length; i++) {
        const ev = m.events[i];
        for (const n of ev.notes) {
          const str = ev.tieStop ? `(${n.fret})` : String(n.fret);
          doc.setFontSize(ev.tieStop ? FRET_PT - 1 : FRET_PT);
          const w = doc.getTextWidth(str);
          const cyy = lineY(n.string);
          doc.setFillColor(255, 255, 255);
          doc.rect(xs[i] - w / 2 - 0.35, cyy - 1.25, w + 0.7, 2.5, 'F');
          doc.text(str, xs[i], cyy, { align: 'center', baseline: 'middle' });
        }
      }

      // リズム（符尾・旗・連桁・付点・休符）
      drawRhythm(doc, m, xs, bottom, beatGroup, mx, mw);
      mx += mw;
    });

    y += SYSTEM_H;
  });

  // ページ番号
  const pages = doc.getNumberOfPages();
  if (pages > 1) {
    for (let p = 1; p <= pages; p++) {
      doc.setPage(p);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(120, 120, 120);
      doc.text(`${p} / ${pages}`, PAGE_W / 2, PAGE_H - 8, { align: 'center' });
      doc.setTextColor(0, 0, 0);
    }
  }

  const buf = doc.output('arraybuffer');
  return new Blob([buf], { type: 'application/pdf' });
}

/** 譜表の下に簡単なリズム記号を描く */
function drawRhythm(
  doc: jsPDF,
  m: Measure,
  xs: number[],
  staffBottom: number,
  beatGroup: number,
  mx: number,
  mw: number,
): void {
  const stemTop = staffBottom + 1.8;
  const stemBot = staffBottom + 8;
  const restY = staffBottom + 5;
  doc.setDrawColor(0, 0, 0);
  doc.setFillColor(0, 0, 0);

  // 休符
  m.events.forEach((ev, i) => {
    if (ev.kind !== 'rest') return;
    const x = ev.measureRest ? mx + mw / 2 : xs[i];
    drawRest(doc, ev, x, restY);
  });

  // 符尾
  m.events.forEach((ev, i) => {
    if (ev.kind !== 'chord' || ev.type === 'whole') return;
    doc.setLineWidth(0.22);
    const t = ev.type === 'half' ? staffBottom + 4.5 : stemTop;
    doc.line(xs[i], t, xs[i], stemBot);
    if (ev.dots) doc.circle(xs[i] + 1.0, stemBot - 3.4, 0.3, 'F'); // 付点（連桁と重ならない高さ）
  });

  // 連桁（同じ拍の中の 8分・16分 をつなぐ）／1つだけなら旗
  const groups: number[][] = [];
  let cur: number[] = [];
  let curBeat = -1;
  m.events.forEach((ev, i) => {
    const lvl = ev.kind === 'chord' ? BEAM_LEVEL[ev.type] ?? 0 : 0;
    const beat = Math.floor(ev.start / beatGroup);
    if (lvl && beat === curBeat && cur.length) {
      cur.push(i);
    } else {
      if (cur.length) groups.push(cur);
      cur = lvl ? [i] : [];
      curBeat = beat;
    }
  });
  if (cur.length) groups.push(cur);

  const beamH = 0.6;
  const beamStep = 1.1;
  for (const g of groups) {
    if (g.length === 1) {
      const i = g[0];
      const lvl = BEAM_LEVEL[m.events[i].type];
      doc.setLineWidth(0.3);
      for (let l = 0; l < lvl; l++) {
        const yy = stemBot - l * beamStep;
        doc.line(xs[i], yy, xs[i] + 1.6, yy - 1.8);
      }
      continue;
    }
    // 1本目
    const x0 = xs[g[0]];
    const x1 = xs[g[g.length - 1]];
    doc.rect(x0, stemBot - beamH, x1 - x0, beamH, 'F');
    // 2本目以降
    for (let l = 2; l <= 3; l++) {
      const yy = stemBot - beamH - (l - 1) * beamStep;
      const has = g.map((i) => BEAM_LEVEL[m.events[i].type] >= l);
      for (let j = 0; j < g.length; j++) {
        if (!has[j]) continue;
        if (j + 1 < g.length && has[j + 1]) {
          doc.rect(xs[g[j]], yy, xs[g[j + 1]] - xs[g[j]], beamH, 'F');
        } else if (!(j > 0 && has[j - 1])) {
          // 隣とつながらない短い桁
          const dir = j + 1 < g.length ? 1 : -1;
          const xa = xs[g[j]];
          const xb = xa + dir * 1.6;
          doc.rect(Math.min(xa, xb), yy, 1.6, beamH, 'F');
        }
      }
    }
  }
}

function drawRest(doc: jsPDF, ev: MEvent, x: number, y: number): void {
  doc.setLineWidth(0.3);
  switch (ev.type) {
    case 'whole':
      doc.rect(x - 1.1, y - 1.2, 2.2, 0.8, 'F');
      doc.setLineWidth(0.15);
      doc.line(x - 1.6, y - 1.2, x + 1.6, y - 1.2);
      break;
    case 'half':
      doc.rect(x - 1.1, y - 0.8, 2.2, 0.8, 'F');
      doc.setLineWidth(0.15);
      doc.line(x - 1.6, y, x + 1.6, y);
      break;
    case 'quarter':
      doc.lines(
        [[0.9, 1.1], [-0.9, 1.0], [0.9, 1.1], [-0.7, 0.2], [0.1, 0.8]],
        x - 0.4, y - 2.2, [1, 1], 'S',
      );
      break;
    default: {
      // 8分以下：丸＋斜めの線（16分は丸2つ）
      const lvl = BEAM_LEVEL[ev.type] ?? 1;
      doc.line(x + 0.8, y - 2, x - 0.2, y + 1.6);
      for (let l = 0; l < lvl; l++) {
        const yy = y - 1.6 + l * 1.2;
        const xx = x + 0.8 - l * 0.33;
        doc.circle(xx - 1.0, yy, 0.4, 'F');
        doc.line(xx - 1.0, yy + 0.2, xx, yy - 0.2);
      }
    }
  }
  if (ev.dots) doc.circle(x + 1.6, y - 0.6, 0.3, 'F');
}
