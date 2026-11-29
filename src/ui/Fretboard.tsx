// 指板図：今鳴っている音（再生中）や選んだ音を、ギターの指板の絵で表示する。
// 上が1弦（細い弦）、左がヘッド側。0フレット（開放弦）はナットの左に丸で出す。
import type { TabNote } from '../core/types';

export interface FretboardProps {
  notes: TabNote[];
  /** 弦の本数（ギター6・ベース4〜5） */
  strings?: number;
  capo: number;
  /** 強調する音（選んだ音） */
  highlightId?: string | null;
  title: string;
}

const MARKS = [3, 5, 7, 9, 15, 17];

export function Fretboard({ notes, strings = 6, capo, highlightId, title }: FretboardProps) {
  const list = Array.from({ length: strings }, (_, i) => i + 1);
  // 表示するフレットの範囲：押さえている位置が入るように、9フレットぶんを動かす
  const fretted = notes.filter((n) => n.fret > 0).map((n) => n.fret);
  const span = 9;
  let first = 1;
  if (fretted.length) {
    const lo = Math.min(...fretted);
    const hi = Math.max(...fretted);
    first = Math.max(1, Math.min(lo - 1, hi - span + 1));
    if (hi - first + 1 > span) first = hi - span + 1;
  }
  const last = first + span - 1;
  const W = 440;
  const H = 168;
  const left = 46; // 開放弦の丸＋ナット
  const right = 10;
  const top = 18;
  const bottom = 18;
  const fw = (W - left - right) / span;
  const sy = (H - top - bottom) / (strings - 1);
  const xFret = (f: number) => left + (f - first + 1) * fw; // f フレットの右の線
  const xNote = (f: number) => (f === 0 ? left - 22 : xFret(f) - fw / 2);
  const yStr = (s: number) => top + (s - 1) * sy;

  return (
    <figure className="fretboard" aria-label={title}>
      <figcaption className="muted small">{title}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img">
        <rect x={left} y={top - 6} width={W - left - right} height={H - top - bottom + 12} rx="6" fill="var(--board)" />
        {Array.from({ length: span }, (_, i) => first + i)
          .filter((f) => MARKS.includes(f) || f === 12 || f === 24)
          .map((f) =>
            f % 12 === 0 ? (
              <g key={f}>
                <circle cx={xFret(f) - fw / 2} cy={yStr(Math.max(1, Math.round(strings / 2) - 1)) + sy / 2} r="5" fill="var(--inlay)" />
                <circle cx={xFret(f) - fw / 2} cy={yStr(Math.min(strings - 1, Math.round(strings / 2) + 1)) + sy / 2} r="5" fill="var(--inlay)" />
              </g>
            ) : (
              <circle key={f} cx={xFret(f) - fw / 2} cy={(yStr(1) + yStr(strings)) / 2} r="5" fill="var(--inlay)" />
            ),
          )}
        {/* ナット（1フレットから表示しているとき）またはフレット線 */}
        <line x1={left} x2={left} y1={top - 6} y2={H - bottom + 6} stroke="var(--ink)" strokeWidth={first === 1 ? 5 : 1.5} />
        {Array.from({ length: span }, (_, i) => (
          <line key={i} x1={xFret(first + i)} x2={xFret(first + i)} y1={top - 6} y2={H - bottom + 6} stroke="var(--fret)" strokeWidth="2" />
        ))}
        {Array.from({ length: span }, (_, i) => (
          <text key={'n' + i} x={xFret(first + i) - fw / 2} y={H - 2} textAnchor="middle" fontSize="11" fill="var(--sub)" fontFamily="Figtree, sans-serif">
            {first + i}
          </text>
        ))}
        {list.map((s) => (
          <line key={s} x1={left - 34} x2={W - right} y1={yStr(s)} y2={yStr(s)} stroke="var(--string)" strokeWidth={0.8 + (s * 2.1) / strings} />
        ))}
        {list.map((s) => (
          <text key={'s' + s} x={6} y={yStr(s) + 4} fontSize="11" fill="var(--sub)" fontFamily="Figtree, sans-serif">
            {s}
          </text>
        ))}
        {notes
          .filter((n) => n.fret === 0 || (n.fret >= first && n.fret <= last))
          .map((n) => {
            const hl = n.id === highlightId;
            return (
              <g key={n.id}>
                <circle cx={xNote(n.fret)} cy={yStr(n.string)} r="11" fill={hl ? 'var(--pick)' : 'var(--dot)'} stroke={n.fret === 0 ? 'var(--ink)' : 'none'} strokeWidth="1.5" />
                <text x={xNote(n.fret)} y={yStr(n.string) + 4.5} textAnchor="middle" fontSize="12.5" fontWeight="800" fill="#fff" fontFamily="Figtree, sans-serif">
                  {n.fret}
                </text>
              </g>
            );
          })}
      </svg>
    </figure>
  );
}
