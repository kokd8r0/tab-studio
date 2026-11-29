// TAB譜の表示（横スクロールのタイムライン）。
// 横方向 = 時間（秒）、6本の線 = 弦（上が1弦）。数字 = フレット。
// 小節線はテンポ（BPM）・拍子・1拍目の位置から計算して引く。
import { useEffect, useRef } from 'react';
import type { Project, TabNote } from '../core/types';

export interface TabViewProps {
  project: Project;
  duration: number;
  pxPerSec: number;
  playhead: number;
  playing: boolean;
  selectedId: string | null;
  addMode: boolean;
  dark: boolean;
  /** AIの自信がない音か */
  isDoubtful?: (n: TabNote) => boolean;
  /** くり返し練習の範囲（秒） */
  loop?: { start: number; end: number } | null;
  /** ここへスクロールしてほしい時刻（k が変わるたびに動く） */
  focusTime?: { t: number; k: number } | null;
  /** コード名（和音の上に出す） */
  chords?: { start: number; end: number; name: string }[];
  /** 隠して弾く練習：再生位置より先の数字を隠す */
  hideAhead?: boolean;
  /** 範囲選択モード（TABをなぞって範囲を選ぶ） */
  selMode?: boolean;
  selRange?: { start: number; end: number } | null;
  onSelRange?: (r: { start: number; end: number } | null, done: boolean) => void;
  /** 小節番号 → その小節の範囲（秒）。範囲選択のタップで1小節を選ぶのに使う */
  barRangeAt?: (t: number) => { start: number; end: number };
  onSelect: (id: string | null) => void;
  onAdd: (time: number, string: number) => void;
  onSeek: (time: number) => void;
  /** オレンジの線（再生位置）をつかんだ／動かした／離した */
  onScrubStart?: () => void;
  onScrub?: (time: number) => void;
  onScrubEnd?: (time: number) => void;
}

const HEAD = 30; // 上の時間・小節番号の帯
const GAP = 32; // 弦と弦の間隔
const PAD = 18;
const CHORD = 18; // コード名を書く帯
/** TAB譜の高さ（弦の本数で変わる。ギター6本・ベース4〜5本） */
export const tabHeight = (strings = 6) => HEAD + CHORD + GAP * (strings - 1) + PAD * 2 + 4;
export const TAB_HEIGHT = tabHeight(6);
const LEFT = 46; // 左端の「TAB」表示ぶん
const HANDLE_W = 36; // オレンジの線をつかめる幅

function palette(dark: boolean) {
  return dark
    ? { bg: '#151a22', line: '#5b6576', text: '#f2f4f8', sub: '#9aa4b5', bar: '#7c879a', head: '#1d2430', play: '#ff7a45', sel: '#ff7a45', lock: '#6cb2ff', range: 'rgba(255,122,69,.10)', sustain: 'rgba(108,178,255,.35)', doubt: '#ff6b7a', loop: 'rgba(108,178,255,.12)', loopEdge: '#6cb2ff' }
    : { bg: '#ffffff', line: '#9aa3b2', text: '#11151c', sub: '#5d6676', bar: '#3a4250', head: '#f3f5f9', play: '#ff4d12', sel: '#ff4d12', lock: '#0a63d6', range: 'rgba(255,77,18,.08)', sustain: 'rgba(10,99,214,.22)', doubt: '#e5484d', loop: 'rgba(10,99,214,.07)', loopEdge: '#0a63d6' };
}

export function TabView(p: TabViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const propsRef = useRef(p);
  propsRef.current = p;
  const width = LEFT + Math.max(p.duration, 4) * p.pxPerSec + 120;

  // 描画
  const draw = () => {
    const sc = scrollRef.current;
    const cv = canvasRef.current;
    if (!sc || !cv) return;
    const { project, pxPerSec, playhead, selectedId, dark, duration, playing, isDoubtful, loop, chords, hideAhead, selRange } = propsRef.current;
    const col = palette(dark);
    const dpr = window.devicePixelRatio || 1;
    const W = sc.clientWidth;
    const NS = project.tuning.length;
    const H = tabHeight(NS);
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
      cv.style.width = W + 'px';
      cv.style.height = H + 'px';
    }
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const x0 = sc.scrollLeft;
    const tAt = (x: number) => (x + x0 - LEFT) / pxPerSec;
    const xOf = (t: number) => LEFT + t * pxPerSec - x0;
    const yOf = (s: number) => HEAD + CHORD + PAD + (s - 1) * GAP;
    const tMin = tAt(0) - 1;
    const tMax = tAt(W) + 1;

    g.fillStyle = col.bg;
    g.fillRect(0, 0, W, H);
    g.fillStyle = col.head;
    g.fillRect(0, 0, W, HEAD);

    // 解析範囲
    if (project.range && (project.range.start > 0.05 || project.range.end < duration - 0.05)) {
      g.fillStyle = col.range;
      g.fillRect(xOf(project.range.start), HEAD, (project.range.end - project.range.start) * pxPerSec, H - HEAD);
    }

    // くり返し練習の範囲（青い帯）
    if (loop) {
      const lx = xOf(loop.start);
      const lw = (loop.end - loop.start) * pxPerSec;
      g.fillStyle = col.loop;
      g.fillRect(lx, 0, lw, H);
      g.fillStyle = col.loopEdge;
      g.fillRect(lx, 0, 3, HEAD);
      g.fillRect(lx + lw - 3, 0, 3, HEAD);
    }

    // 拍・小節線
    // BPM は常に「4分音符が1分に何回」。1小節 = 分子 × (4 / 分母) 拍
    const beat = 60 / project.bpm;
    const perBarQ = (project.timeSig[0] * 4) / project.timeSig[1];
    const sub = project.timeSig[1] === 8 ? 0.5 : 1; // 8分の拍子は8分音符ごとに薄い線
    const perBar = Math.round(perBarQ / sub);
    const step = beat * sub;
    const firstBeat = Math.floor((tMin - project.offset) / step);
    const lastBeat = Math.ceil((tMax - project.offset) / step);
    if (step * pxPerSec > 6) {
      for (let b = firstBeat; b <= lastBeat; b++) {
        const t = project.offset + b * step;
        const x = xOf(t);
        const isBar = ((b % perBar) + perBar) % perBar === 0;
        g.strokeStyle = isBar ? col.bar : col.line;
        g.globalAlpha = isBar ? 1 : 0.25;
        g.lineWidth = isBar ? 1.4 : 1;
        g.beginPath();
        g.moveTo(x, yOf(1));
        g.lineTo(x, yOf(NS));
        g.stroke();
        g.globalAlpha = 1;
        if (isBar) {
          const m = Math.floor(b / perBar) + 1;
          if (m >= 1) {
            g.fillStyle = col.sub;
            g.font = '600 11px Figtree, system-ui, sans-serif';
            g.textAlign = 'left';
            g.fillText(String(m), x + 3, HEAD - 9);
          }
        }
      }
    }

    // 選んだ範囲（オレンジの帯）
    if (selRange) {
      g.fillStyle = dark ? 'rgba(255,122,69,.16)' : 'rgba(255,77,18,.11)';
      g.fillRect(xOf(selRange.start), HEAD, (selRange.end - selRange.start) * pxPerSec, H - HEAD);
      g.fillStyle = col.play;
      g.fillRect(xOf(selRange.start) - 1, HEAD, 2, H - HEAD);
      g.fillRect(xOf(selRange.end) - 1, HEAD, 2, H - HEAD);
    }

    // コード名
    if (chords?.length) {
      g.font = '800 12px Figtree, "Zen Kaku Gothic New", sans-serif';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      for (const ch of chords) {
        if (ch.end < tMin || ch.start > tMax) continue;
        const x = Math.max(LEFT, xOf(ch.start));
        g.fillStyle = col.lock;
        g.fillText(ch.name, x + 1, HEAD + CHORD / 2 + 1);
      }
      g.textBaseline = 'alphabetic';
    }

    // 弦
    g.strokeStyle = col.line;
    g.lineWidth = 1;
    for (let s = 1; s <= NS; s++) {
      g.beginPath();
      g.moveTo(0, yOf(s));
      g.lineTo(W, yOf(s));
      g.stroke();
    }

    // 音の長さ（うすい帯）
    const visible = project.notes.filter((n) => n.start + n.duration >= tMin && n.start <= tMax);
    g.fillStyle = col.sustain;
    for (const n of visible) {
      const x = xOf(n.start);
      g.fillRect(x, yOf(n.string) - 2, Math.max(2, n.duration * pxPerSec), 4);
    }
    // フレット数字
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const n of visible) {
      const x = xOf(n.start);
      const y = yOf(n.string);
      const label = String(n.fret);
      g.font = '700 15px Figtree, system-ui, sans-serif';
      const w = Math.max(14, g.measureText(label).width + 6);
      const sel = n.id === selectedId;
      const sounding = playing && playhead >= n.start && playhead < n.start + Math.max(0.12, Math.min(n.duration, 0.4));
      // 隠して弾く練習：まだ弾いていない音は「?」にする（弦の位置だけ分かる）
      if (hideAhead && !sel && n.start > playhead + 0.02) {
        g.fillStyle = col.bg;
        g.beginPath();
        g.roundRect ? g.roundRect(x - 8, y - 9, 16, 18, 5) : g.rect(x - 8, y - 9, 16, 18);
        g.fill();
        g.fillStyle = col.sub;
        g.font = '700 13px Figtree, system-ui, sans-serif';
        g.fillText('?', x, y + 1);
        continue;
      }
      const inSel = !!selRange && n.start >= selRange.start && n.start < selRange.end;
      g.fillStyle = sel ? col.sel : sounding ? col.play : col.bg;
      g.beginPath();
      g.roundRect ? g.roundRect(x - w / 2, y - 9, w, 18, 5) : g.rect(x - w / 2, y - 9, w, 18);
      g.fill();
      if (inSel && !sel) {
        g.strokeStyle = col.play;
        g.lineWidth = 2;
        g.beginPath();
        g.roundRect ? g.roundRect(x - w / 2 - 1, y - 10, w + 2, 20, 6) : g.rect(x - w / 2 - 1, y - 10, w + 2, 20);
        g.stroke();
      }
      // AIの自信がない音は赤い枠
      if (!sel && !sounding && !inSel && isDoubtful?.(n)) {
        g.strokeStyle = col.doubt;
        g.lineWidth = 2;
        g.setLineDash([3, 2]);
        g.beginPath();
        g.roundRect ? g.roundRect(x - w / 2 - 1, y - 10, w + 2, 20, 6) : g.rect(x - w / 2 - 1, y - 10, w + 2, 20);
        g.stroke();
        g.setLineDash([]);
      }
      g.fillStyle = sel || sounding ? '#ffffff' : n.locked ? col.lock : isDoubtful?.(n) ? col.doubt : col.text;
      g.fillText(label, x, y + 1);
    }
    g.textBaseline = 'alphabetic';

    // 左端の TAB
    g.fillStyle = col.bg;
    g.fillRect(0, HEAD, LEFT - 6, H - HEAD);
    g.fillStyle = col.text;
    g.font = '800 13px Figtree, system-ui, sans-serif';
    g.textAlign = 'center';
    const tabTop = (yOf(1) + yOf(NS)) / 2 - 26;
    ['T', 'A', 'B'].forEach((c, i) => g.fillText(c, (LEFT - 6) / 2, tabTop + i * 26 + 4));

    // 再生位置
    const px = xOf(playhead);
    if (px >= LEFT - 6 && px <= W) {
      g.strokeStyle = col.play;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(px, 4);
      g.lineTo(px, H - 4);
      g.stroke();
      // つまみ（ここを持って左右に動かせる）
      g.fillStyle = col.play;
      g.beginPath();
      g.roundRect ? g.roundRect(px - 9, 3, 18, HEAD - 8, 7) : g.rect(px - 9, 3, 18, HEAD - 8);
      g.fill();
      g.strokeStyle = '#ffffff';
      g.lineWidth = 1.4;
      for (const dx of [-3, 0, 3]) {
        g.beginPath();
        g.moveTo(px + dx, 9);
        g.lineTo(px + dx, HEAD - 11);
        g.stroke();
      }
    }
    const h = handleRef.current;
    if (h) {
      const visible = px >= LEFT - 6 && px <= W;
      h.style.display = visible ? 'block' : 'none';
      h.style.transform = `translateX(${px - HANDLE_W / 2}px)`;
    }
  };

  // 再生中は再生位置が画面の3割あたりに来るように自動スクロール
  useEffect(() => {
    const sc = scrollRef.current;
    if (sc && p.playing) {
      const x = LEFT + p.playhead * p.pxPerSec;
      const target = x - sc.clientWidth * 0.3;
      if (x < sc.scrollLeft + 40 || x > sc.scrollLeft + sc.clientWidth * 0.75) sc.scrollLeft = Math.max(0, target);
    }
    draw();
  });

  // 「要確認 ▶」などで指定された時刻へスクロール
  useEffect(() => {
    const sc = scrollRef.current;
    if (sc && p.focusTime) {
      const x = LEFT + p.focusTime.t * p.pxPerSec;
      if (x < sc.scrollLeft + 60 || x > sc.scrollLeft + sc.clientWidth - 60) sc.scrollLeft = Math.max(0, x - sc.clientWidth * 0.35);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.focusTime?.k]);

  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    const onScroll = () => requestAnimationFrame(draw);
    sc.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => draw());
    ro.observe(sc);
    return () => {
      sc.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 画面上の位置 → 曲の時刻（秒）
  const timeAtClientX = (clientX: number) => {
    const sc = scrollRef.current!;
    const rect = sc.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left + sc.scrollLeft - LEFT) / propsRef.current.pxPerSec);
  };

  // タップ：音符を選ぶ／追加する
  const tapAt = (clientX: number, clientY: number) => {
    const sc = scrollRef.current;
    if (!sc) return;
    const rect = sc.getBoundingClientRect();
    const y = clientY - rect.top;
    const { project, pxPerSec } = propsRef.current;
    const t = timeAtClientX(clientX);
    if (y < HEAD) {
      p.onSeek(t);
      return;
    }
    const s = Math.round((y - HEAD - CHORD - PAD) / GAP) + 1;
    if (s < 1 || s > project.tuning.length) return;
    // 近い音符を探す（指で押しやすいよう、左右22pxまで）
    let best: TabNote | null = null;
    let bestD = 22;
    for (const n of project.notes) {
      if (n.string !== s) continue;
      const d = Math.abs((n.start - t) * pxPerSec);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
    }
    if (best) p.onSelect(best.id);
    else if (p.addMode) p.onAdd(t, s);
    else p.onSelect(null);
  };
  const onPointer = (e: React.PointerEvent) => tapAt(e.clientX, e.clientY);

  // オレンジの線（または上の小節番号の帯）を指でつかんで動かす
  const drag = useRef<{ x0: number; moved: boolean; fromHandle: boolean; t: number; edge: number } | null>(null);
  const onDragDown = (fromHandle: boolean) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const t = fromHandle ? propsRef.current.playhead : timeAtClientX(e.clientX);
    drag.current = { x0: e.clientX, moved: false, fromHandle, t, edge: 0 };
    p.onScrubStart?.();
    if (!fromHandle) p.onScrub?.(t);
  };
  const onDragMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const sc = scrollRef.current;
    if (!d || !sc) return;
    if (Math.abs(e.clientX - d.x0) > 4) d.moved = true;
    if (!d.moved && d.fromHandle) return;
    // 端まで持っていったら、TAB譜を少しずつ送る
    const rect = sc.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x > rect.width - 28) sc.scrollLeft += 10;
    else if (x < LEFT + 10) sc.scrollLeft = Math.max(0, sc.scrollLeft - 10);
    d.t = timeAtClientX(e.clientX);
    p.onScrub?.(d.t);
  };
  const onDragUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.fromHandle && !d.moved) {
      // 線をつかまずにタップしただけ → その下の音符をタップしたことにする
      p.onScrubEnd?.(propsRef.current.playhead);
      tapAt(e.clientX, e.clientY);
      return;
    }
    p.onScrubEnd?.(d.t);
  };

  // 範囲選択：なぞった時間の範囲を選ぶ。動かさずにタップしたら、その小節を選ぶ
  const selDrag = useRef<{ t0: number; x0: number; moved: boolean } | null>(null);
  const onSelDown = (e: React.PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    selDrag.current = { t0: timeAtClientX(e.clientX), x0: e.clientX, moved: false };
  };
  const onSelMove = (e: React.PointerEvent) => {
    const d = selDrag.current;
    const sc = scrollRef.current;
    if (!d || !sc) return;
    if (Math.abs(e.clientX - d.x0) > 6) d.moved = true;
    if (!d.moved) return;
    const rect = sc.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x > rect.width - 28) sc.scrollLeft += 10;
    else if (x < LEFT + 10) sc.scrollLeft = Math.max(0, sc.scrollLeft - 10);
    const t = timeAtClientX(e.clientX);
    p.onSelRange?.({ start: Math.min(d.t0, t), end: Math.max(d.t0, t) }, false);
  };
  const onSelUp = (e: React.PointerEvent) => {
    const d = selDrag.current;
    selDrag.current = null;
    if (!d) return;
    if (!d.moved) {
      const r = p.barRangeAt?.(d.t0);
      p.onSelRange?.(r ?? null, true);
      return;
    }
    const t = timeAtClientX(e.clientX);
    p.onSelRange?.({ start: Math.min(d.t0, t), end: Math.max(d.t0, t) }, true);
  };

  return (
    <div className="tabview-wrap">
      <div className="tabview" ref={scrollRef} onPointerUp={onPointer} role="application" aria-label="TAB譜">
        <canvas ref={canvasRef} className="tabcanvas" />
        <div style={{ width, height: 1 }} />
      </div>
      {p.selMode && <div className="selband" style={{ top: HEAD, height: tabHeight(p.project.tuning.length) - HEAD }} onPointerDown={onSelDown} onPointerMove={onSelMove} onPointerUp={onSelUp} onPointerCancel={onSelUp} aria-label="範囲を選ぶ（なぞる／タップで1小節）" />}
      <div className="scrubband" style={{ height: HEAD }} onPointerDown={onDragDown(false)} onPointerMove={onDragMove} onPointerUp={onDragUp} onPointerCancel={onDragUp} aria-label="再生位置の帯（タップ・ドラッグで移動）" />
      <div ref={handleRef} className="phhandle" style={{ width: HANDLE_W, height: tabHeight(p.project.tuning.length) }} onPointerDown={onDragDown(true)} onPointerMove={onDragMove} onPointerUp={onDragUp} onPointerCancel={onDragUp} aria-label="再生位置（つかんで動かす）" />
    </div>
  );
}

export function scrollToTime(el: HTMLElement | null, t: number, pxPerSec: number) {
  if (el) el.scrollLeft = Math.max(0, LEFT + t * pxPerSec - el.clientWidth * 0.3);
}
