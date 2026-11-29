// 「TAB譜を読み込む」画面：テキスト貼り付け・ファイル（Guitar Pro / MusicXML / テキスト / MIDI）・写真/PDF
import { useEffect, useRef, useState } from 'react';
import type { ImportedScore } from '../core/import/types';
import type { Instrument } from '../core/types';

type Mode = 'menu' | 'text';

export interface ImportSheetProps {
  onClose: () => void;
  /** 読めたとき（トラックが複数なら呼び出し側で選ぶ） */
  onScore: (score: ImportedScore, sourceName: string) => void;
  /** MIDI は今までどおりの読み込みに回す */
  onMidi: (file: File) => void;
}

export function ImportSheet({ onClose, onScore, onMidi }: ImportSheetProps) {
  const [mode, setMode] = useState<Mode>('menu');
  const [text, setText] = useState('');
  const [inst, setInst] = useState<Instrument | 'auto'>('auto');
  const [bpm, setBpm] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [photo, setPhoto] = useState<{ ok: boolean; max: number } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const photoRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    void import('./tabOcr')
      .then((m) => m.photoImportAvailable())
      .then((r) => alive && setPhoto({ ok: r.ok, max: r.maxImages }))
      .catch(() => alive && setPhoto({ ok: false, max: 0 }));
    return () => {
      alive = false;
      abortRef.current?.abort();
    };
  }, []);

  const readText = async (src: string, name: string) => {
    const { parseAsciiTab } = await import('../core/import/asciiTab');
    const r = parseAsciiTab(src, { instrument: inst === 'auto' ? undefined : inst, bpm: +bpm > 20 ? +bpm : undefined });
    if (!r.tracks.length || !r.tracks[0].notes.length) {
      setErr(r.warnings[0] ?? 'TAB譜が見つかりませんでした');
      return;
    }
    onScore(r, name);
  };

  const onFile = async (f: File) => {
    setErr('');
    const name = f.name;
    try {
      if (/\.(mid|midi)$/i.test(name)) return onMidi(f);
      if (/\.(txt|tab|text)$/i.test(name) || f.type.startsWith('text/plain')) return void (await readText(await f.text(), name));
      setBusy('読み込んでいます…');
      const { parseScoreFile } = await import('../core/import/scoreFile');
      const r = await parseScoreFile(await f.arrayBuffer());
      if (!r.tracks.some((t) => !t.isDrum && t.notes.length)) {
        setErr(r.warnings[0] ?? '音の入ったパートが見つかりませんでした');
        return;
      }
      onScore(r, name);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const onPhotos = async (files: File[]) => {
    setErr('');
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      setBusy('準備しています…');
      const { importTabFromImages } = await import('./tabOcr');
      const r = await importTabFromImages(files, { signal: ac.signal, onProgress: (m) => setBusy(m) });
      if (!r.score.tracks.length || !r.score.tracks[0].notes.length) {
        setErr('TAB譜を読み取れませんでした。TABの部分が大きく写った写真で試してください');
        return;
      }
      r.score.warnings.unshift('写真から読み取ったTAB譜です。リズムや数字がちがう所は直してください');
      onScore(r.score, files[0]?.name ?? '写真');
    } catch (e) {
      if (!ac.signal.aborted) setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      abortRef.current = null;
    }
  };

  return (
    <div className="modal" role="dialog" aria-label="TAB譜を読み込む">
      <div className="sheet tall">
        <div className="sheethead">
          <h2>{mode === 'text' ? 'テキストのTAB譜' : 'TAB譜を読み込む'}</h2>
          <button className="iconbtn" onClick={mode === 'text' ? () => setMode('menu') : onClose} aria-label={mode === 'text' ? 'もどる' : '閉じる'}>
            {mode === 'text' ? '‹' : '✕'}
          </button>
        </div>

        {mode === 'menu' && (
          <div className="tiles">
            <button className="tile" onClick={() => setMode('text')} disabled={!!busy}>
              <span className="ticon">𝄚</span>
              <span className="ttext">
                <b>テキストを貼り付け</b>
                <small>ネットの e|--3--5--| のようなTAB譜</small>
              </span>
              <span className="chev">›</span>
            </button>
            <button className="tile" onClick={() => fileRef.current?.click()} disabled={!!busy}>
              <span className="ticon">▤</span>
              <span className="ttext">
                <b>ファイルを選ぶ</b>
                <small>Guitar Pro（.gp .gp5 .gpx）・MusicXML・テキスト・MIDI</small>
              </span>
              <span className="chev">›</span>
            </button>
            <button className="tile" onClick={() => photoRef.current?.click()} disabled={!!busy || !photo?.ok}>
              <span className="ticon">◫</span>
              <span className="ttext">
                <b>写真・PDFから読み取る</b>
                <small>
                  {photo === null
                    ? '確認しています…'
                    : photo.ok
                      ? `Claude が読み取ります（${photo.max}枚・ページまで）。最初に許可を聞かれます`
                      : 'claude.ai の中で開いたときだけ使えます'}
                </small>
              </span>
              <span className="chev">›</span>
            </button>
          </div>
        )}

        {mode === 'text' && (
          <div className="textimport">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={'e|-----0-----|\nB|---1---1---|\nG|-0-------0-|\nD|-----------|\nA|-3---------|\nE|-----------|'}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              rows={9}
            />
            <div className="row wrap">
              <div className="seg small" role="group" aria-label="楽器">
                {(
                  [
                    ['auto', '自動'],
                    ['guitar', 'ギター'],
                    ['bass', 'ベース'],
                  ] as const
                ).map(([k, l]) => (
                  <button key={k} className={inst === k ? 'on' : ''} onClick={() => setInst(k)}>
                    {l}
                  </button>
                ))}
              </div>
              <label className="bpmin">
                テンポ
                <input type="number" inputMode="numeric" placeholder="自動" value={bpm} onChange={(e) => setBpm(e.target.value)} />
              </label>
            </div>
            <p className="muted small">縦線（|）で区切った1マスを1小節として、数字の左右の位置からリズムを決めます。</p>
            <button className="primary wide" disabled={!text.trim()} onClick={() => void readText(text, 'テキストTAB')}>
              読み込む
            </button>
          </div>
        )}

        {busy && (
          <div className="progress" role="status">
            <div className="bar indet" />
            <span>{busy}</span>
            {abortRef.current && (
              <button className="ghost small" onClick={() => abortRef.current?.abort()}>
                中止
              </button>
            )}
          </div>
        )}
        {err && <p className="errmsg">{err}</p>}

        <input
          ref={fileRef}
          type="file"
          hidden
          accept=".gp,.gp3,.gp4,.gp5,.gpx,.musicxml,.mxl,.xml,.txt,.tab,.mid,.midi,text/plain,application/xml"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void onFile(f);
            e.target.value = '';
          }}
        />
        <input
          ref={photoRef}
          type="file"
          hidden
          multiple
          accept="image/*,application/pdf,.pdf"
          onChange={(e) => {
            const fs = e.target.files ? [...e.target.files] : [];
            if (fs.length) void onPhotos(fs);
            e.target.value = '';
          }}
        />
      </div>
    </div>
  );
}
