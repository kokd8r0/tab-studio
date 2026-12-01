// コード譜：小節ごとのコード表と、今のコードの押さえ方
import { useEffect, useMemo, useRef } from 'react';
import { parseChordName, type ChordChartSpan } from '../core/music/chordRec';
import { bassShape, guitarShape, shapeSpan, type Shape } from '../core/music/chordShapes';

/** 押さえ方の図（縦：弦、横：フレットの帯） */
export function ChordDiagram({ name, shape, strings, small }: { name: string; shape: Shape | null; strings: number; small?: boolean }) {
  const W = small ? 96 : 150;
  const H = small ? 112 : 172;
  const padX = small ? 14 : 22;
  const top = small ? 30 : 44;
  const rows = 4;
  const gw = (W - padX * 2) / (strings - 1);
  const gh = (H - top - 10) / rows;
  if (!shape) {
    return (
      <svg className="chorddiag" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={name}>
        <text x={W / 2} y={small ? 18 : 26} textAnchor="middle" className="cdname">
          {name}
        </text>
        <text x={W / 2} y={H / 2 + 10} textAnchor="middle" className="cdmuted">
          {name === 'N.C.' ? '休み' : '—'}
        </text>
      </svg>
    );
  }
  const span = shapeSpan(shape);
  const lo = span.lo;
  const fx = (i: number) => padX + i * gw;
  const fy = (f: number) => top + (f - lo + 0.5) * gh;
  return (
    <svg className="chorddiag" viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label={`${name}の押さえ方`}>
      <text x={W / 2} y={small ? 14 : 20} textAnchor="middle" className="cdname">
        {name}
      </text>
      {/* ナット（1フレットから描くとき）またはポジションの数字 */}
      {lo === 1 ? (
        <rect x={padX - 1} y={top - 3} width={W - padX * 2 + 2} height={small ? 3 : 4} className="cdnut" />
      ) : (
        <text x={padX - (small ? 5 : 8)} y={top + gh * 0.65} textAnchor="end" className="cdpos">
          {lo}
        </text>
      )}
      {Array.from({ length: rows + 1 }, (_, k) => (
        <line key={'f' + k} x1={padX} x2={W - padX} y1={top + k * gh} y2={top + k * gh} className="cdfret" />
      ))}
      {Array.from({ length: strings }, (_, i) => (
        <line key={'s' + i} x1={fx(i)} x2={fx(i)} y1={top} y2={top + rows * gh} className="cdstr" />
      ))}
      {shape.barre && shape.barre.fret >= lo && (
        <rect
          x={fx(shape.barre.from) - (small ? 5 : 7)}
          y={fy(shape.barre.fret) - (small ? 5 : 7)}
          width={fx(shape.barre.to) - fx(shape.barre.from) + (small ? 10 : 14)}
          height={small ? 10 : 14}
          rx={small ? 5 : 7}
          className="cddot"
        />
      )}
      {shape.frets.map((f, i) =>
        f < 0 ? (
          <text key={'x' + i} x={fx(i)} y={top - (small ? 5 : 8)} textAnchor="middle" className="cdmark">
            ×
          </text>
        ) : f === 0 ? (
          <circle key={'o' + i} cx={fx(i)} cy={top - (small ? 8 : 12)} r={small ? 3 : 4.5} className="cdopen" />
        ) : (
          <circle key={'d' + i} cx={fx(i)} cy={fy(f)} r={small ? 4.5 : 7} className={i === shape.rootIdx ? 'cddot root' : 'cddot'} />
        ),
      )}
    </svg>
  );
}

export interface ChordChartProps {
  spans: ChordChartSpan[];
  keyName?: string;
  bpm: number;
  offset: number;
  beatsPerBar: number;
  time: number;
  playing: boolean;
  instrument: 'guitar' | 'bass';
  strings: number;
  capo: number;
  standardTuning: boolean;
  onSeek: (t: number) => void;
  onEdit: (index: number) => void;
}

export function ChordChart(p: ChordChartProps) {
  const bar = (60 / p.bpm) * p.beatsPerBar;
  const barOf = (t: number) => Math.floor((t - p.offset) / bar + 1e-6);
  const curIdx = p.spans.findIndex((s) => p.time >= s.start - 1e-3 && p.time < s.end);
  const cur = curIdx >= 0 ? p.spans[curIdx] : p.spans.find((s) => s.start > p.time) ?? null;
  const next = cur ? p.spans[p.spans.indexOf(cur) + 1] ?? null : null;
  // 小節ごとに、その小節の中で鳴るコード（小節の頭で続いているものも）
  const bars = useMemo(() => {
    if (!p.spans.length) return [];
    const b0 = barOf(p.spans[0].start);
    const b1 = barOf(p.spans[p.spans.length - 1].end - 1e-3);
    const out: { no: number; items: { i: number; name: string; frac: number; len: number; low: boolean; carried: boolean }[] }[] = [];
    for (let b = b0; b <= b1; b++) {
      const t0 = p.offset + b * bar;
      const t1 = t0 + bar;
      const items: { i: number; name: string; frac: number; len: number; low: boolean; carried: boolean }[] = [];
      p.spans.forEach((s, i) => {
        if (s.end <= t0 + 1e-3 || s.start >= t1 - 1e-3) return;
        const carried = s.start < t0 - 1e-3;
        // 小節の中で、1拍に満たないもの（小節の終わりに少しだけかかる・前の小節から少しだけ続く）は省く
        const inBar = Math.min(s.end, t1) - Math.max(s.start, t0);
        if (inBar < (bar / p.beatsPerBar) * 0.95 && (items.length || s.end > t1 + 1e-3 || carried)) return;
        const len = (Math.min(s.end, t1) - Math.max(s.start, t0)) / bar;
        items.push({ i, name: s.name, frac: Math.max(0, (s.start - t0) / bar), len, low: s.conf < 0.3 && s.name !== 'N.C.', carried });
      });
      // 1小節目より前は、コードがあるときだけ出す
      if (b + 1 < 1 && items.every((x) => x.name === 'N.C.')) continue;
      out.push({ no: b + 1, items });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.spans, p.bpm, p.offset, p.beatsPerBar]);
  const curBar = barOf(p.time) + 1;
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!p.playing) return;
    const el = gridRef.current?.querySelector<HTMLElement>('.cbar.now');
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [curBar, p.playing]);

  const shapeOf = (name: string): Shape | null => {
    const c = parseChordName(name);
    if (!c) return null;
    if (p.instrument === 'bass') return bassShape(c, p.strings, p.capo);
    return guitarShape(c, p.capo);
  };
  const shapeLabel = (name: string) => {
    if (!p.capo || p.instrument === 'bass') return name;
    const c = parseChordName(name);
    if (!c) return name;
    const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
    return `${name}（${names[(c.root - p.capo + 120) % 12]}${c.q}の形）`;
  };

  return (
    <div className="chordchart">
      <section className="card nowchord">
        <div className="nowmain">
          <span className="lbl">今のコード</span>
          {cur ? <ChordDiagram name={cur.name} shape={shapeOf(cur.name)} strings={p.instrument === 'bass' ? p.strings : 6} /> : <span className="muted">—</span>}
          {cur && p.capo > 0 && p.instrument !== 'bass' && <span className="muted small">{shapeLabel(cur.name)}</span>}
        </div>
        <div className="nownext">
          <span className="lbl">次</span>
          {next ? <ChordDiagram small name={next.name} shape={shapeOf(next.name)} strings={p.instrument === 'bass' ? p.strings : 6} /> : <span className="muted">—</span>}
        </div>
      </section>
      <div className="row between chordmeta">
        <span className="muted small">
          {p.keyName ? `キー ${p.keyName}` : ''}
          {p.capo ? `・カポ${p.capo}` : ''}
          {p.instrument === 'bass' ? '・ベースはルート・5度・オクターブの形' : !p.standardTuning ? '・押さえ方は標準チューニングのもの' : ''}
        </span>
        <span className="muted small">
          <span className="legend red">赤</span>＝自信なし。タップで直せます
        </span>
      </div>
      <div className="cgrid" ref={gridRef}>
        {bars.map((b) => (
          <div key={b.no} className={b.no === curBar ? 'cbar now' : 'cbar'} onClick={() => p.onSeek(p.offset + (b.no - 1) * bar)}>
            <span className="cbarno">{b.no >= 1 ? b.no : ''}</span>
            <div className={'cbarbody n' + Math.min(3, b.items.length)}>
              {b.items.length === 0 && <span className="cname muted">%</span>}
              {b.items.map((it, k) => (
                <button
                  key={k}
                  className={'cname' + (it.low ? ' low' : '') + (it.carried ? ' carried' : '') + (it.name.length >= 5 ? ' long' : '')}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onEdit(it.i);
                  }}
                >
                  {it.name}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
