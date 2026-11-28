import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NoteEvent, Project, TabNote } from './core/types';
import { STANDARD_TUNING, MAX_FRET } from './core/types';
import { assignTab, reassignOne, pitchName } from './core/tab';
import { TabView, TAB_HEIGHT } from './ui/TabView';
import { saveProject, listProjects, deleteProject, saveAudio, loadAudio } from './ui/storage';
import { saveFile, pluck, pluckAt, stopAllVoices, audioCtx } from './ui/platform';

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

const TUNINGS: { name: string; t: number[] }[] = [
  { name: 'レギュラー（E-A-D-G-B-E）', t: STANDARD_TUNING },
  { name: 'ドロップD（D-A-D-G-B-E）', t: [64, 59, 55, 50, 45, 38] },
  { name: '半音下げ（E♭）', t: STANDARD_TUNING.map((n) => n - 1) },
  { name: '全音下げ（D）', t: STANDARD_TUNING.map((n) => n - 2) },
];

const MAX_ANALYZE_SEC = 90;

function newProject(title = '新しい曲'): Project {
  const now = Date.now();
  return { id: uid(), title, createdAt: now, updatedAt: now, bpm: 120, timeSig: [4, 4], tuning: STANDARD_TUNING, capo: 0, offset: 0, notes: [] };
}

function fmt(t: number) {
  if (!isFinite(t)) return '0:00.0';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

type Panel = 'none' | 'library' | 'settings' | 'export' | 'help';

export default function App() {
  const [project, setProject] = useState<Project>(() => newProject());
  const [past, setPast] = useState<TabNote[][]>([]);
  const [future, setFuture] = useState<TabNote[][]>([]);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const audioBlobRef = useRef<Blob | null>(null);
  const decodedRef = useRef<AudioBuffer | null>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [pxPerSec, setPxPerSec] = useState(120);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addMode, setAddMode] = useState(false);
  const [busy, setBusy] = useState<{ ratio: number; label: string } | null>(null);
  const [msg, setMsg] = useState<string>('');
  const [panel, setPanel] = useState<Panel>('none');
  const [library, setLibrary] = useState<Project[]>([]);
  const [sens, setSens] = useState(0.5);
  const [minMs, setMinMs] = useState(60);
  const [hearTab, setHearTab] = useState(false);
  const [mergeRing, setMergeRing] = useState(false);
  const [tabPlaying, setTabPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [withAudio, setWithAudio] = useState(false);
  const [loop, setLoop] = useState(false);
  const tabRef = useRef<{ timer: number; raf: number } | null>(null);
  const [midiChoice, setMidiChoice] = useState<null | { bpm: number; timeSig: [number, number]; tracks: { name: string; notes: NoteEvent[]; isDrum: boolean }[] }>(null);
  const [dark, setDark] = useState<boolean>(() => {
    try {
      return localStorage.getItem('tab-studio-theme') === 'dark';
    } catch {
      return false;
    }
  });
  const audioRef = useRef<HTMLAudioElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    try {
      localStorage.setItem('tab-studio-theme', dark ? 'dark' : 'light');
    } catch {
      /* noop */
    }
  }, [dark]);

  // ---- 自動保存（編集が止まって0.8秒後） ----
  useEffect(() => {
    const h = setTimeout(() => void saveProject(project), 800);
    return () => clearTimeout(h);
  }, [project]);

  const refreshLibrary = useCallback(async () => setLibrary(await listProjects()), []);
  useEffect(() => {
    void refreshLibrary();
  }, [refreshLibrary, panel]);

  // ---- 音符の変更（元に戻せるように履歴を残す） ----
  const commitNotes = useCallback((next: TabNote[]) => {
    setProject((p) => {
      setPast((h) => [...h.slice(-80), p.notes]);
      setFuture([]);
      return { ...p, notes: next.slice().sort((a, b) => a.start - b.start || a.string - b.string), updatedAt: Date.now() };
    });
  }, []);
  const undo = () => {
    if (!past.length) return;
    const prev = past[past.length - 1];
    setPast(past.slice(0, -1));
    setFuture((f) => [project.notes, ...f]);
    setProject((p) => ({ ...p, notes: prev, updatedAt: Date.now() }));
  };
  const redo = () => {
    if (!future.length) return;
    const nx = future[0];
    setFuture(future.slice(1));
    setPast((h) => [...h, project.notes]);
    setProject((p) => ({ ...p, notes: nx, updatedAt: Date.now() }));
  };
  const patch = (fields: Partial<Project>) => setProject((p) => ({ ...p, ...fields, updatedAt: Date.now() }));

  const selected = useMemo(() => project.notes.find((n) => n.id === selectedId) ?? null, [project.notes, selectedId]);

  // ---- 再生 ----
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const a = audioRef.current;
      if (a && !tabRef.current) setTime(a.currentTime);
      raf = requestAnimationFrame(loop);
    };
    if (playing) raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // TABの音を鳴らす：再生位置が音符を通り過ぎたら鳴らす
  const lastTimeRef = useRef(0);
  useEffect(() => {
    const prev = lastTimeRef.current;
    lastTimeRef.current = time;
    if (!playing || !hearTab || tabRef.current || time < prev || time - prev > 0.5) return;
    for (const n of project.notes) if (n.start >= prev && n.start < time) pluck(n.pitch, 0, n.duration, n.velocity);
  }, [time, playing, hearTab, project.notes]);

  // ---- TAB譜そのものを演奏する ----
  // AudioContext の時計を基準に、少し先（0.35秒ぶん）の音を順番に予約していく。
  // 画面の再生位置は「開始位置 + 経過時間 × 速さ」で計算する。
  const stopTab = useCallback(() => {
    const r = tabRef.current;
    if (r) {
      clearInterval(r.timer);
      cancelAnimationFrame(r.raf);
    }
    tabRef.current = null;
    stopAllVoices();
    setTabPlaying(false);
    const a = audioRef.current;
    if (a) {
      a.pause();
      a.playbackRate = 1;
    }
  }, []);
  useEffect(() => () => stopTab(), [stopTab]);

  const startTab = (fromIn: number) => {
    const notes = project.notes.slice().sort((a, b) => a.start - b.start);
    if (!notes.length) {
      setMsg('まだTAB譜に音がありません');
      return;
    }
    const songEnd = Math.max(...notes.map((n) => n.start + n.duration));
    const partial = project.range && (project.range.start > 0.05 || project.range.end < duration - 0.05);
    const loopStart = loop && partial ? project.range!.start : 0;
    const stopAt = loop && partial ? Math.min(project.range!.end, songEnd) : songEnd;
    let from = fromIn;
    if (from >= stopAt - 0.05 || from < loopStart - 0.05) from = loop ? loopStart : Math.max(0, notes[0].start - 0.3);
    const c = audioCtx();
    const sp = speed;
    const t0 = c.currentTime + 0.12;
    let idx = notes.findIndex((n) => n.start >= from - 0.001);
    if (idx < 0) idx = notes.length;
    const schedule = () => {
      const horizon = c.currentTime + 0.35;
      while (idx < notes.length) {
        const n = notes[idx];
        if (n.start > stopAt) {
          idx = notes.length;
          break;
        }
        const t = t0 + (n.start - from) / sp;
        if (t > horizon) break;
        pluckAt(c, n.pitch, Math.max(t, c.currentTime), Math.min(n.duration, stopAt - n.start + 0.3) / sp, n.velocity);
        idx++;
      }
    };
    const a = audioRef.current;
    if (a) {
      a.pause();
      if (withAudio && audioUrl) {
        a.currentTime = from;
        a.playbackRate = sp;
        try {
          (a as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
        } catch {
          /* noop */
        }
        setTimeout(() => void a.play().catch(() => undefined), 120);
      }
    }
    const r = { timer: 0, raf: 0 };
    const tick = () => {
      const songT = from + (c.currentTime - t0) * sp;
      setTime(Math.min(stopAt, Math.max(from, songT)));
      if (songT > stopAt + 0.4) {
        if (loop) {
          clearInterval(r.timer);
          stopAllVoices();
          tabRef.current = null;
          startTabRef.current(loopStart);
          return;
        }
        stopTab();
        return;
      }
      r.raf = requestAnimationFrame(tick);
    };
    schedule();
    r.timer = window.setInterval(schedule, 60);
    r.raf = requestAnimationFrame(tick);
    tabRef.current = r;
    setTabPlaying(true);
  };
  const startTabRef = useRef(startTab);
  startTabRef.current = startTab;
  // 最初から：原曲と重ねるときは曲の0秒から、TABだけのときは最初の音の少し前から
  // （くり返しで範囲を決めているときは、その範囲の頭から）
  const playTabFromStart = () => {
    if (tabRef.current) stopTab();
    const partial = project.range && (project.range.start > 0.05 || project.range.end < duration - 0.05);
    let from = 0;
    if (loop && partial) from = project.range!.start;
    else if (!(withAudio && audioUrl) && project.notes.length) from = Math.max(0, Math.min(...project.notes.map((n) => n.start)) - 0.3);
    setTime(from);
    startTab(from);
  };
  const playAudioFromStart = async () => {
    if (tabRef.current) stopTab();
    seek(0);
    const a = audioRef.current;
    if (a && a.paused) {
      try {
        await a.play();
      } catch {
        setMsg('再生できませんでした。もう一度押してください');
      }
    }
  };
  const toggleTab = () => {
    if (tabRef.current) stopTab();
    else startTab(time);
  };

  const togglePlay = async () => {
    if (tabRef.current) stopTab();
    const a = audioRef.current;
    if (!a || !audioUrl) {
      setMsg('先に音源を読み込んでください');
      return;
    }
    if (hearTab) audioCtx();
    if (a.paused) {
      try {
        await a.play();
      } catch {
        setMsg('再生できませんでした。もう一度押してください');
      }
    } else a.pause();
  };
  const seek = (t: number) => {
    if (tabRef.current) stopTab();
    const a = audioRef.current;
    const tt = Math.max(0, Math.min(duration || t, t));
    if (a) a.currentTime = tt;
    setTime(tt);
  };

  // ---- ファイル読み込み ----
  const onFile = async (f: File) => {
    const name = f.name.toLowerCase();
    setMsg('');
    try {
      if (name.endsWith('.json') || name.endsWith('.tabstudio')) {
        const { parseProject } = await import('./core/export');
        const p = parseProject(await f.text());
        setProject({ ...p, id: uid(), updatedAt: Date.now() });
        setPast([]);
        setFuture([]);
        setMsg(`「${p.title}」を読み込みました（音源は別に読み込んでください）`);
        return;
      }
      if (name.endsWith('.mid') || name.endsWith('.midi')) {
        const { importMidi } = await import('./core/audio');
        const r = importMidi(await f.arrayBuffer());
        const usable = r.tracks.filter((t) => !t.isDrum && t.notes.length);
        if (!usable.length) {
          setMsg('このMIDIには使える音がありませんでした');
          return;
        }
        if (usable.length === 1) applyMidi(r.bpm, r.timeSig, usable[0].notes, f.name);
        else setMidiChoice({ ...r, tracks: usable });
        return;
      }
      // 音源
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioBlobRef.current = f;
      decodedRef.current = null;
      setAudioUrl(URL.createObjectURL(f));
      const title = project.notes.length ? project.title : f.name.replace(/\.[^.]+$/, '');
      const p = project.notes.length ? { ...project, audioName: f.name } : { ...newProject(title), audioName: f.name };
      setProject(p);
      if (!project.notes.length) {
        setPast([]);
        setFuture([]);
      }
      void saveAudio(p.id, f);
      // AIの準備を先に始めておく（解析ボタンを押したときの待ち時間を減らす）
      void import('./core/audio').then((a) => a.preloadModel()).catch(() => undefined);
      setMsg('音源を読み込みました。範囲を決めて「解析する」を押してください');
    } catch (e) {
      setMsg('読み込めませんでした：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const applyMidi = (bpm: number, timeSig: [number, number], notes: NoteEvent[], fname: string) => {
    const tab = assignTab(notes, { tuning: project.tuning, capo: project.capo });
    setProject((p) => ({ ...p, bpm: Math.round(bpm) || p.bpm, timeSig, offset: 0, notes: tab, updatedAt: Date.now(), title: p.notes.length || p.audioName ? p.title : fname.replace(/\.[^.]+$/, '') }));
    setPast((h) => [...h, project.notes]);
    setMidiChoice(null);
    setMsg(`MIDIから ${tab.length} 音を読み込み、TAB譜にしました`);
  };

  // ---- 解析 ----
  const analyze = async () => {
    const blob = audioBlobRef.current;
    if (!blob) {
      setMsg('先に音源を読み込んでください');
      return;
    }
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      setBusy({ ratio: 0, label: '音源を読み込み中…' });
      const audio = await import('./core/audio');
      if (!decodedRef.current) decodedRef.current = await audio.decodeFile(blob);
      const buf = decodedRef.current!;
      let range = project.range ?? { start: 0, end: buf.duration };
      range = { start: Math.max(0, range.start), end: Math.min(buf.duration, range.end) };
      if (range.end - range.start > MAX_ANALYZE_SEC) {
        range = { start: range.start, end: range.start + MAX_ANALYZE_SEC };
        setMsg(`iPhoneの負担を減らすため、最初の${MAX_ANALYZE_SEC}秒だけ解析します`);
      }
      setBusy({ ratio: 0.03, label: '音をそろえています…' });
      const samples = await audio.toMono22050(buf, range);
      setBusy({ ratio: 0.06, label: 'AIを準備中…（初回は少し時間がかかります）' });
      let notes = await audio.transcribe(
        samples,
        { onsetThreshold: sens, frameThreshold: Math.max(0.15, sens - 0.2), minNoteMs: minMs, guitarRangeOnly: true, timeOffset: range.start },
        (r, label) => setBusy({ ratio: 0.06 + r * 0.9, label: label || 'AIが音を聴いています…' }),
        ac.signal,
      );
      setBusy({ ratio: 0.97, label: '弦とフレットを決めています…' });
      if (mergeRing) {
        const { mergeRetriggers } = await import('./core/audio/cleanup');
        notes = mergeRetriggers(notes);
      }
      // 範囲外の音と、手で直した音は残す
      const keep = project.notes.filter((n) => n.locked || n.start < range.start || n.start >= range.end);
      const locked = keep.filter((n) => n.locked && n.start >= range.start && n.start < range.end);
      const fresh = assignTab([...notes, ...locked], { tuning: project.tuning, capo: project.capo, locked });
      const outside = keep.filter((n) => !(n.start >= range.start && n.start < range.end));
      commitNotes([...outside, ...fresh]);
      setProject((p) => ({ ...p, range }));
      setMsg(`${fresh.length} 音を見つけました。違うところはタップして直せます`);
    } catch (e) {
      if (ac.signal.aborted) setMsg('解析を中止しました');
      else setMsg('解析できませんでした：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
      abortRef.current = null;
    }
  };

  const reassignAll = () => {
    const locked = project.notes.filter((n) => n.locked);
    commitNotes(assignTab(project.notes, { tuning: project.tuning, capo: project.capo, locked }));
    setMsg('手で直した音以外の弦・フレットを決め直しました');
  };

  // ---- 編集 ----
  const editSel = (fn: (n: TabNote) => TabNote | null) => {
    if (!selected) return;
    const out: TabNote[] = [];
    for (const n of project.notes) {
      if (n.id !== selected.id) out.push(n);
      else {
        const r = fn(n);
        if (r) out.push({ ...r, locked: true });
      }
    }
    commitNotes(out);
    if (!out.some((n) => n.id === selected.id)) setSelectedId(null);
  };
  const open = (s: number) => project.tuning[s - 1] + project.capo;
  const setFret = (f: number) => editSel((n) => ({ ...n, fret: f, pitch: open(n.string) + f }));
  const setString = (s: number) =>
    editSel((n) => {
      const f = n.pitch - open(s);
      if (f >= 0 && f <= MAX_FRET) return { ...n, string: s, fret: f }; // 同じ音のまま弦を変える
      return { ...n, string: s, pitch: open(s) + n.fret }; // 届かない時はフレットはそのまま
    });
  const beat = 60 / project.bpm;
  const shift = (dt: number) => editSel((n) => ({ ...n, start: Math.max(0, n.start + dt) }));
  const stretch = (dt: number) => editSel((n) => ({ ...n, duration: Math.max(beat / 4, n.duration + dt) }));
  const alternatives = useMemo(() => (selected ? reassignOne(selected, project.notes, project.tuning, project.capo).filter((c) => !(c.string === selected.string && c.fret === selected.fret)).slice(0, 5) : []), [selected, project.notes, project.tuning, project.capo]);

  const addNote = (t: number, s: number) => {
    const n: TabNote = { id: uid(), pitch: open(s), start: t, duration: beat / 2, velocity: 0.7, string: s, fret: 0, locked: true };
    commitNotes([...project.notes, n]);
    setSelectedId(n.id);
    pluck(n.pitch);
  };

  useEffect(() => {
    if (selected && !playing && !tabRef.current) pluck(selected.pitch, 0, 0.5, 0.6);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.pitch]);

  // ---- 出力 ----
  const fileBase = (project.title || 'tab').replace(/[\\/:*?"<>|]/g, '_');
  const doExport = async (kind: 'pdf' | 'xml' | 'json') => {
    try {
      setBusy({ ratio: 0.5, label: '書き出し中…' });
      const ex = await import('./core/export');
      let r: string;
      if (kind === 'pdf') r = await saveFile(fileBase + '.pdf', await ex.toPdf(project));
      else if (kind === 'xml') r = await saveFile(fileBase + '.musicxml', new Blob([ex.toMusicXML(project)], { type: 'application/vnd.recordare.musicxml+xml' }));
      else r = await saveFile(fileBase + '.tabstudio.json', new Blob([ex.serializeProject(project)], { type: 'application/json' }));
      setMsg(r === 'saved' ? '保存しました' : r === 'declined' ? '保存がキャンセルされました' : 'この画面では保存できません。下の「コピー」を使ってください');
    } catch (e) {
      setMsg('書き出せませんでした：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };
  const copyXml = async () => {
    const ex = await import('./core/export');
    try {
      await navigator.clipboard.writeText(ex.toMusicXML(project));
      setMsg('MusicXMLをコピーしました');
    } catch {
      setMsg('コピーできませんでした');
    }
  };
  const estimate = async () => {
    const ex = await import('./core/export');
    const b = ex.estimateBpm(project.notes);
    if (b) {
      patch({ bpm: Math.round(b) });
      setMsg(`テンポを ${Math.round(b)} と推定しました（違ったら直してください）`);
    }
  };

  // ---- ライブラリ ----
  const openProject = async (p: Project) => {
    setProject(p);
    setPast([]);
    setFuture([]);
    setSelectedId(null);
    const blob = await loadAudio(p.id);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioBlobRef.current = blob ?? null;
    decodedRef.current = null;
    setAudioUrl(blob ? URL.createObjectURL(blob) : null);
    setPanel('none');
    setMsg(blob ? `「${p.title}」を開きました` : `「${p.title}」を開きました（音源は保存されていません）`);
  };
  const startNew = () => {
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioBlobRef.current = null;
    decodedRef.current = null;
    setAudioUrl(null);
    setProject(newProject());
    setPast([]);
    setFuture([]);
    setSelectedId(null);
    setPanel('none');
  };

  const range = project.range ?? { start: 0, end: duration };
  const setRange = (r: { start: number; end: number }) => patch({ range: { start: Math.max(0, Math.min(r.start, r.end - 0.5)), end: Math.max(r.start + 0.5, r.end) } });

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <svg viewBox="0 0 40 40" width="30" height="30" aria-hidden>
            <path d="M20 3c9 0 16 5 16 13 0 9-9 19-16 21C13 35 4 25 4 16 4 8 11 3 20 3z" fill="var(--pick)" />
            {[14, 19, 24].map((y) => (
              <line key={y} x1="11" x2="29" y1={y} y2={y} stroke="#fff" strokeWidth="1.6" />
            ))}
            <text x="20" y="22" textAnchor="middle" fontSize="9" fontWeight="800" fill="var(--pick)" stroke="#fff" strokeWidth="3" paintOrder="stroke">
              5
            </text>
          </svg>
          <div>
            <div className="name">TAB Studio</div>
            <input className="title" value={project.title} onChange={(e) => patch({ title: e.target.value })} aria-label="曲名" />
          </div>
        </div>
        <nav className="topnav">
          <button className="ghost" onClick={() => setPanel(panel === 'library' ? 'none' : 'library')}>保存した曲</button>
          <button className="ghost icon" onClick={() => setDark(!dark)} aria-label="明るさ切り替え" title="明るさ切り替え">
            {dark ? '☀' : '☾'}
          </button>
        </nav>
      </header>

      {panel === 'library' && (
        <section className="sheet">
          <div className="sheethead">
            <h2>保存した曲</h2>
            <button onClick={startNew}>＋ 新しい曲</button>
          </div>
          {library.length === 0 && <p className="muted">まだありません。編集すると自動でこの端末に保存されます。</p>}
          <ul className="lib">
            {library.map((p) => (
              <li key={p.id}>
                <button className="libopen" onClick={() => void openProject(p)}>
                  <b>{p.title}</b>
                  <span>
                    {p.notes.length}音・{new Date(p.updatedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </span>
                </button>
                <button
                  className="ghost danger"
                  onClick={async () => {
                    if (p.id === project.id) return setMsg('開いている曲は消せません');
                    await deleteProject(p.id);
                    void refreshLibrary();
                  }}
                >
                  削除
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* ---- 1. 音源 ---- */}
      <section className="card">
        <div className="row between">
          <h2>
            <span className="step">1</span>音源
          </h2>
          <button onClick={() => fileRef.current?.click()}>ファイルを選ぶ</button>
        </div>
        <input
          ref={fileRef}
          type="file"
          hidden
          accept="audio/*,.mp3,.m4a,.wav,.aac,.mid,.midi,.json"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void onFile(f);
            e.target.value = '';
          }}
        />
        <p className="muted small">{project.audioName ? `♪ ${project.audioName}` : 'MP3・M4A・WAV（音源）、MIDI（Colabで作ったもの）、保存した .json が読み込めます'}</p>
        {audioUrl && (
          <>
            <audio
              ref={audioRef}
              src={audioUrl}
              preload="metadata"
              onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onTimeUpdate={(e) => !playing && setTime(e.currentTarget.currentTime)}
            />
            <div className="player">
              <button className="ghost icon tostart" onClick={() => void playAudioFromStart()} aria-label="最初から再生" title="最初から再生">
                ⏮
              </button>
              <button className="play" onClick={() => void togglePlay()} aria-label={playing ? '一時停止' : '再生'}>
                {playing ? '❚❚' : '▶'}
              </button>
              <div className="seekwrap">
                <div className="rangeband" style={{ left: `${(range.start / (duration || 1)) * 100}%`, width: `${((range.end - range.start) / (duration || 1)) * 100}%` }} />
                <input type="range" min={0} max={duration || 0} step={0.01} value={time} onChange={(e) => seek(+e.target.value)} aria-label="再生位置" />
              </div>
              <span className="tnum">
                {fmt(time)} / {fmt(duration)}
              </span>
            </div>
            <div className="rangebox">
              <span className="lbl">解析する範囲</span>
              <button className="chip" onClick={() => setRange({ start: time, end: range.end })}>
                ここから {fmt(range.start)}
              </button>
              <button className="chip" onClick={() => setRange({ start: range.start, end: time })}>
                ここまで {fmt(range.end)}
              </button>
              <button className="chip ghost" onClick={() => patch({ range: undefined })}>
                全体
              </button>
            </div>
          </>
        )}
      </section>

      {/* ---- 2. 解析 ---- */}
      <section className="card">
        <div className="row between">
          <h2>
            <span className="step">2</span>解析
          </h2>
          {busy && abortRef.current ? (
            <button className="ghost" onClick={() => abortRef.current?.abort()}>
              中止
            </button>
          ) : (
            <button className="primary" disabled={!audioUrl || !!busy} onClick={() => void analyze()}>
              解析する
            </button>
          )}
        </div>
        <div className="sliders">
          <label>
            <span>
              音の拾いやすさ <b>{sens < 0.4 ? '多め' : sens > 0.6 ? '少なめ' : 'ふつう'}</b>
            </span>
            <input type="range" min={0.25} max={0.8} step={0.05} value={1.05 - sens} onChange={(e) => setSens(+(1.05 - +e.target.value).toFixed(2))} />
          </label>
          <label>
            <span>
              短すぎる音を消す <b>{minMs}ms</b>
            </span>
            <input type="range" min={20} max={200} step={10} value={minMs} onChange={(e) => setMinMs(+e.target.value)} />
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={mergeRing} onChange={(e) => setMergeRing(e.target.checked)} /> 鳴り続けている音を、弾き直しと間違えないようにする
        </label>
        <p className="muted small">歌やドラムが入った曲は、Colabでギターだけを抜き出してから読み込むと精度が上がります（下の「使い方」）。</p>
        {busy && (
          <div className="progress" role="status">
            <div className="bar" style={{ width: `${Math.round(busy.ratio * 100)}%` }} />
            <span>{busy.label}</span>
          </div>
        )}
      </section>

      {/* ---- 3. TAB譜 ---- */}
      <section className="card tabcard">
        <div className="row between wrap">
          <h2>
            <span className="step">3</span>TAB譜 <span className="muted small">{project.notes.length}音</span>
          </h2>
          <div className="row tools">
            <button className="ghost icon" onClick={undo} disabled={!past.length} aria-label="元に戻す">
              ↶
            </button>
            <button className="ghost icon" onClick={redo} disabled={!future.length} aria-label="やり直す">
              ↷
            </button>
            <button className="ghost icon" onClick={() => setPxPerSec((z) => Math.max(30, z / 1.4))} aria-label="縮小">
              −
            </button>
            <button className="ghost icon" onClick={() => setPxPerSec((z) => Math.min(600, z * 1.4))} aria-label="拡大">
              ＋
            </button>
            <button className={addMode ? 'toggle on' : 'toggle'} onClick={() => setAddMode(!addMode)} aria-pressed={addMode}>
              音を追加
            </button>
          </div>
        </div>
        <div style={{ minHeight: TAB_HEIGHT }}>
          <TabView project={project} duration={Math.max(duration, ...project.notes.map((n) => n.start + n.duration))} pxPerSec={pxPerSec} playhead={time} playing={playing || tabPlaying} selectedId={selectedId} addMode={addMode} dark={dark} onSelect={setSelectedId} onAdd={addNote} onSeek={seek} />
        </div>
        <div className="tabplay">
          <button className={tabPlaying ? 'tabbtn on' : 'tabbtn'} onClick={toggleTab} disabled={!project.notes.length}>
            {tabPlaying ? '❚❚ 止める' : '▶ TABを再生'}
          </button>
          <button className="tostartbtn" onClick={playTabFromStart} disabled={!project.notes.length}>
            ⏮ 最初から
          </button>
          <div className="speeds" role="group" aria-label="速さ">
            {[0.5, 0.75, 1].map((v) => (
              <button
                key={v}
                className={speed === v ? 'on' : ''}
                onClick={() => {
                  setSpeed(v);
                  if (tabRef.current) stopTab();
                }}
              >
                {v * 100}%
              </button>
            ))}
          </div>
        </div>
        <div className="row wrap below">
          <label className="check">
            <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> くり返す
          </label>
          {audioUrl && (
            <label className="check">
              <input type="checkbox" checked={withAudio} onChange={(e) => setWithAudio(e.target.checked)} /> 原曲も重ねる
            </label>
          )}
          {audioUrl && (
            <label className="check">
              <input type="checkbox" checked={hearTab} onChange={(e) => setHearTab(e.target.checked)} /> 原曲の再生中もTABを鳴らす
            </label>
          )}
          <button className="ghost small" onClick={reassignAll} disabled={!project.notes.length}>
            弦・フレットを決め直す
          </button>
        </div>
        {!project.notes.length && <p className="empty">ここにTAB譜ができます。音源を読み込んで「解析する」を押すか、「音を追加」で弦をタップして書き込めます。</p>}

        {selected && (
          <div className="editor">
            <div className="row between">
              <div>
                <b className="big">
                  {selected.string}弦 {selected.fret}フレット
                </b>
                <span className="muted"> {pitchName(selected.pitch)}・{fmt(selected.start)}</span>
              </div>
              <button className="ghost icon" onClick={() => setSelectedId(null)} aria-label="閉じる">
                ✕
              </button>
            </div>
            {alternatives.length > 0 && (
              <div className="grp">
                <span className="lbl">同じ音の別の場所</span>
                <div className="row wrap">
                  {alternatives.map((c) => (
                    <button key={c.string + '-' + c.fret} className="chip" onClick={() => editSel((n) => ({ ...n, string: c.string, fret: c.fret }))}>
                      {c.string}弦 {c.fret}f
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="grid2">
              <div className="grp">
                <span className="lbl">フレット</span>
                <div className="stepper">
                  <button onClick={() => setFret(Math.max(0, selected.fret - 1))}>−</button>
                  <input type="number" inputMode="numeric" min={0} max={MAX_FRET} value={selected.fret} onChange={(e) => setFret(Math.max(0, Math.min(MAX_FRET, Math.round(+e.target.value || 0))))} />
                  <button onClick={() => setFret(Math.min(MAX_FRET, selected.fret + 1))}>＋</button>
                </div>
              </div>
              <div className="grp">
                <span className="lbl">弦</span>
                <div className="strings">
                  {[1, 2, 3, 4, 5, 6].map((s) => (
                    <button key={s} className={s === selected.string ? 'on' : ''} onClick={() => setString(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grp">
                <span className="lbl">タイミング（1/4拍ずつ）</span>
                <div className="stepper">
                  <button onClick={() => shift(-beat / 4)}>◀</button>
                  <button onClick={() => shift(beat / 4)}>▶</button>
                </div>
              </div>
              <div className="grp">
                <span className="lbl">長さ</span>
                <div className="stepper">
                  <button onClick={() => stretch(-beat / 4)}>短く</button>
                  <button onClick={() => stretch(beat / 4)}>長く</button>
                </div>
              </div>
            </div>
            <div className="row between">
              <span className="muted small">{selected.locked ? '手で直した音（青）は、決め直しで変わりません' : ''}</span>
              <button className="danger" onClick={() => editSel(() => null)}>
                この音を消す
              </button>
            </div>
          </div>
        )}
      </section>

      {/* ---- 4. 設定・出力 ---- */}
      <section className="card">
        <h2>
          <span className="step">4</span>リズムと設定
        </h2>
        <div className="grid2">
          <label className="field">
            <span>テンポ（BPM）</span>
            <div className="row">
              <input type="number" inputMode="decimal" min={30} max={300} value={project.bpm} onChange={(e) => patch({ bpm: Math.max(30, Math.min(300, +e.target.value || 120)) })} />
              <button className="ghost small" onClick={() => void estimate()} disabled={!project.notes.length}>
                推定
              </button>
            </div>
          </label>
          <label className="field">
            <span>拍子</span>
            <select value={project.timeSig.join('/')} onChange={(e) => patch({ timeSig: e.target.value.split('/').map(Number) as [number, number] })}>
              {['4/4', '3/4', '6/8', '2/4', '12/8'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>1小節目の頭</span>
            <div className="row">
              <span className="tnum">{fmt(project.offset)}</span>
              <button className="ghost small" onClick={() => patch({ offset: time })}>
                今の位置にする
              </button>
            </div>
          </label>
          <label className="field">
            <span>カポ</span>
            <select value={project.capo} onChange={(e) => patch({ capo: +e.target.value })}>
              {Array.from({ length: 10 }, (_, i) => (
                <option key={i} value={i}>
                  {i === 0 ? 'なし' : `${i}フレット`}
                </option>
              ))}
            </select>
          </label>
          <label className="field span2">
            <span>チューニング</span>
            <select value={TUNINGS.findIndex((t) => t.t.join() === project.tuning.join())} onChange={(e) => patch({ tuning: TUNINGS[+e.target.value].t })}>
              {TUNINGS.map((t, i) => (
                <option key={i} value={i}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="muted small">カポやチューニングを変えたら「弦・フレットを決め直す」を押してください。</p>
      </section>

      <section className="card">
        <h2>
          <span className="step">5</span>保存・書き出し
        </h2>
        <div className="row wrap">
          <button onClick={() => void doExport('pdf')} disabled={!project.notes.length}>
            PDF
          </button>
          <button onClick={() => void doExport('xml')} disabled={!project.notes.length}>
            MusicXML
          </button>
          <button onClick={() => void doExport('json')}>作業ファイル（.json）</button>
          <button className="ghost" onClick={() => void copyXml()} disabled={!project.notes.length}>
            MusicXMLをコピー
          </button>
        </div>
        <p className="muted small">編集内容はこの端末に自動で保存されます。別の端末に移すときは作業ファイルを使います。</p>
      </section>

      <section className="card help">
        <details>
          <summary>使い方とColabでギターだけ抜き出す方法</summary>
          <ol>
            <li>「ファイルを選ぶ」で曲を読み込み、▶で再生。弾いてほしい部分で「ここから」「ここまで」を押して範囲を決めます（長いとiPhoneが重くなるので最大{MAX_ANALYZE_SEC}秒）。</li>
            <li>「解析する」を押すと、AI（Spotify の Basic Pitch）が音の高さ・タイミング・長さを見つけ、弦とフレットを自動で決めます。</li>
            <li>TAB譜の数字をタップすると直せます。手で直した音は青くなり、「決め直す」をしても変わりません。</li>
            <li>テンポと「1小節目の頭」を合わせると小節線が曲に合います。PDF・MusicXMLはこの小節に沿って書き出されます。</li>
          </ol>
          <p>
            <b>歌やドラム入りの曲は</b>、Google Colab（無料）でギターだけを抜き出すと精度が上がります。下のボタンでノートブックを保存し、
            <a href="https://colab.research.google.com/" target="_blank" rel="noreferrer">colab.research.google.com</a> の「アップロード」で開きます。▶を上から順に押し、できた <code>guitar.mid</code>（すぐ使える）か <code>guitar.wav</code>（このアプリで解析）を読み込んでください。
          </p>
          <button
            onClick={async () => {
              try {
                const txt = await (await fetch('./colab-notebook.json')).text();
                const r = await saveFile('TAB_Studio_ギター抜き出し.ipynb', new Blob([txt], { type: 'application/x-ipynb+json' }));
                setMsg(r === 'saved' ? 'ノートブックを保存しました' : '保存できませんでした');
              } catch {
                setMsg('保存できませんでした');
              }
            }}
          >
            Colabのノートブックを保存
          </button>
        </details>
      </section>

      {midiChoice && (
        <div className="modal" role="dialog" aria-label="トラックを選ぶ">
          <div className="sheet">
            <h2>どのトラックを使いますか？</h2>
            <ul className="lib">
              {midiChoice.tracks.map((t, i) => (
                <li key={i}>
                  <button className="libopen" onClick={() => applyMidi(midiChoice.bpm, midiChoice.timeSig, t.notes, t.name || 'MIDI')}>
                    <b>{t.name || `トラック${i + 1}`}</b>
                    <span>{t.notes.length}音</span>
                  </button>
                </li>
              ))}
            </ul>
            <button className="ghost" onClick={() => setMidiChoice(null)}>
              やめる
            </button>
          </div>
        </div>
      )}

      {msg && (
        <div className="toast" role="status" onClick={() => setMsg('')}>
          {msg}
        </div>
      )}
    </div>
  );
}
