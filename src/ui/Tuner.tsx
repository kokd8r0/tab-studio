// チューナー：マイクでギターの音を聴いて、いちばん近い弦とのずれ（セント）を出す。
// 100セント = 半音。±5セント以内なら「OK」。
import { useEffect, useRef, useState } from 'react';
import { detectPitch, nearestString, noteNameOf } from '../core/music';
import { audioCtx } from './platform';
import { pitchName } from '../core/tab';

interface Reading {
  freq: number;
  name: string;
  cents: number; // 音名に対するずれ
  string: number;
  target: number; // その弦の開放弦（MIDI）
  sCents: number; // その弦に対するずれ
}

export function Tuner({ tuning }: { tuning: number[] }) {
  const [running, setRunning] = useState(false);
  const [reading, setReading] = useState<Reading | null>(null);
  const [error, setError] = useState('');
  const stopRef = useRef<() => void>(() => undefined);

  useEffect(() => () => stopRef.current(), []);

  const start = async () => {
    setError('');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('nomic');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const c = audioCtx();
      const src = c.createMediaStreamSource(stream);
      const an = c.createAnalyser();
      an.fftSize = 4096;
      src.connect(an);
      const buf = new Float32Array(an.fftSize);
      const recent: number[] = [];
      let raf = 0;
      const loop = () => {
        an.getFloatTimeDomainData(buf);
        const r = detectPitch(buf, c.sampleRate);
        if (r && r.clarity > 0.85) {
          // ゆれを減らすため、直近5回の真ん中の値を使う
          recent.push(r.freq);
          if (recent.length > 5) recent.shift();
          const f = recent.slice().sort((a, b) => a - b)[Math.floor(recent.length / 2)];
          const nn = noteNameOf(f);
          const ns = nearestString(f, tuning);
          setReading({ freq: f, name: `${nn.name}${nn.octave}`, cents: nn.cents, string: ns.string, target: ns.targetMidi, sCents: ns.cents });
        }
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
      stopRef.current = () => {
        cancelAnimationFrame(raf);
        src.disconnect();
        stream.getTracks().forEach((t) => t.stop());
        setRunning(false);
      };
      setRunning(true);
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      setError(
        name === 'NotAllowedError'
          ? 'マイクが使えませんでした。claude.ai のリンクの中ではマイクが止められていることがあります。GitHub のサイト（kokd8r0.github.io/tab-studio）で開くと使えます。ブラウザでマイクを許可していない場合は、設定で許可してください。'
          : 'このページではマイクが使えません。GitHub のサイト（kokd8r0.github.io/tab-studio）で開くと使えます。',
      );
    }
  };

  const c = reading ? Math.max(-50, Math.min(50, reading.sCents)) : 0;
  const ok = reading && Math.abs(reading.sCents) <= 5;
  return (
    <section className="card tuner">
      <div className="row between">
        <h2>チューナー</h2>
        {running ? (
          <button className="ghost" onClick={() => stopRef.current()}>
            止める
          </button>
        ) : (
          <button className="primary" onClick={() => void start()}>
            マイクで始める
          </button>
        )}
      </div>
      {error && <p className="warn small">{error}</p>}
      {running && (
        <div className="tunerbody" aria-live="polite">
          {reading ? (
            <>
              <div className="tnote">
                <b>{reading.string}弦</b>
                <span className="muted">（{pitchName(reading.target)}）</span>
              </div>
              <div className="meter" aria-label={`ずれ ${Math.round(reading.sCents)} セント`}>
                <div className="zone" />
                <div className={ok ? 'needle ok' : 'needle'} style={{ left: `${50 + c}%` }} />
                <span className="lo">低い</span>
                <span className="hi">高い</span>
              </div>
              <p className={ok ? 'verdict ok' : 'verdict'}>
                {ok ? 'OK！' : reading.sCents < 0 ? `${Math.round(-reading.sCents)}セント低い → 少し締める` : `${Math.round(reading.sCents)}セント高い → 少しゆるめる`}
              </p>
              <p className="muted small">
                聞こえている音：{reading.name}（{reading.freq.toFixed(1)} Hz）
              </p>
            </>
          ) : (
            <p className="muted">1本ずつ弦を鳴らしてください</p>
          )}
        </div>
      )}
      <p className="muted small">今のチューニングの開放弦：{tuning.map((m, i) => `${i + 1}弦 ${pitchName(m)}`).join('・')}</p>
    </section>
  );
}
