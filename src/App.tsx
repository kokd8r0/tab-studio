import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NoteEvent, Project, TabNote } from './core/types';
import { STANDARD_TUNING, GUITAR_TUNINGS, BASS_TUNINGS, maxFretFor, instrumentOf, defaultTuningFor, type Instrument } from './core/types';
import { assignTab, reassignOne, pitchName } from './core/tab';
import { enforceMonophonic } from './core/audio/mono';
import { TabView, tabHeight } from './ui/TabView';
import { Fretboard } from './ui/Fretboard';
import { Tuner } from './ui/Tuner';
import { decodeMono, mixToWav, applyPreset, effectiveGain, asAudioBufferLike, MIX_RATE, type StemTrack, type MixPreset } from './ui/mixer';
import { chordTimeline, estimateTempoAndOffset } from './core/music';
import { saveProject, listProjects, deleteProject, saveAudio, loadAudio } from './ui/storage';
import { ImportSheet } from './ui/ImportSheet';
import { ChordChart } from './ui/ChordChart';
import { chordLabel, parseChordName, QUALITIES, type ChordChartSpan } from './core/music/chordRec';
import { Onboarding, HelpPage, ONBOARD_KEY } from './ui/Help';
import type { ImportedScore } from './core/import/types';
import { prewarmPlucks, getPluckTone, setPluckTone } from './ui/platform';
import { saveFile, saveMessage, pluck, pluckAt, stopAllVoices, audioCtx, clickAt, stopAllClicks } from './ui/platform';

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);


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

/** 0:03.42 のように 1/100 秒まで */
function fmt2(t: number) {
  if (!isFinite(t)) return '0:00.00';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

type Listen = 'tab' | 'audio' | 'both';
type MainTab = 'home' | 'make' | 'play' | 'library';
type MakeStep = 'load' | 'analyze' | 'edit';
const STEP_SPEEDS = [0.5, 0.75, 1];

/** AIの自信がない音（要確認）のしきい値。手で直した音・OKした音（locked）は対象外 */
const DOUBT_THRESHOLD = 0.5; // = CONFIDENCE_REVIEW_THRESHOLD（core/audio/confidence.ts）
const isDoubtful = (n: TabNote) => !n.locked && n.confidence !== undefined && n.confidence < DOUBT_THRESHOLD;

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
  const [listen, setListen] = useState<Listen>('tab');
  const [loopOn, setLoopOn] = useState(false);
  const [loopBars, setLoopBars] = useState({ from: 1, to: 2 });
  const [stepUp, setStepUp] = useState(false);
  const [lap, setLap] = useState(0);
  const [practiced, setPracticed] = useState(false);
  const [metroOn, setMetroOn] = useState(false);
  const [countIn, setCountIn] = useState(true);
  const [metroVol, setMetroVol] = useState(1);
  const [hideAhead, setHideAhead] = useState(false);
  const [selMode, setSelMode] = useState(false);
  const [selRange, setSelRange] = useState<{ start: number; end: number } | null>(null);
  const [showBoard, setShowBoard] = useState(true);
  // パート（ステム）：Colab で分けた音を読み込んだときだけ使う
  const [stems, setStems] = useState<StemTrack[] | null>(null);
  const [analyzePart, setAnalyzePart] = useState<string>('mix');
  const pendingResume = useRef<number | null>(null);
  const [tab, setTab] = useState<MainTab>('home');
  const [step, setStep] = useState<MakeStep>('load');
  /** 制作の画面へ（step を指定） */
  const goMake = (st: MakeStep) => {
    setTab('make');
    setStep(st);
  };
  const goEdit = () => goMake('edit');
  // 右上の設定・ヘルプ、TAB譜の読み込み、初回案内、編集の「…」メニュー、ミキサー・チューナー
  const [showSettings, setShowSettings] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [onboard, setOnboard] = useState<boolean>(() => {
    try {
      return !localStorage.getItem(ONBOARD_KEY);
    } catch {
      return false;
    }
  });
  const [moreOpen, setMoreOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [practiceMore, setPracticeMore] = useState(false);
  const [showTuner, setShowTuner] = useState(false);
  /** 練習画面で、TAB譜とコード譜のどちらを出すか */
  const [playView, setPlayView] = useState<'tab' | 'chord'>('tab');
  /** 直しているコード（コード譜の何番目） */
  const [chordEdit, setChordEdit] = useState<number | null>(null);
  const [importChoice, setImportChoice] = useState<null | { score: ImportedScore; name: string }>(null);
  /** 読み込んだときの報告（読めなかった所など）。閉じるまで出しておく */
  const [importNote, setImportNote] = useState<null | { head: string; lines: string[]; action?: { label: string; run: () => void } }>(null);
  // TAB譜の音を、使う高さのぶんだけ先に作っておく
  useEffect(() => {
    prewarmPlucks(project.notes.map((n) => n.pitch));
  }, [project.notes]);
  const engineRef = useRef<{ stop: () => void } | null>(null);
  const [pxPerSec, setPxPerSec] = useState(120);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addMode, setAddMode] = useState(false);
  const [busy, setBusy] = useState<{ ratio: number; label: string } | null>(null);
  const [msg, setMsg] = useState<string>('');
  useEffect(() => {
    if (!msg) return;
    const h = setTimeout(() => setMsg(''), Math.min(9000, 3500 + msg.length * 60));
    return () => clearTimeout(h);
  }, [msg]);
  const [library, setLibrary] = useState<Project[]>([]);
  const [sens, setSens] = useState(0.5);
  const [minMs, setMinMs] = useState(60);
  // 単音モード：null ＝ 自動（ベースのときだけオン）
  const [monoPref, setMonoPref] = useState<boolean | null>(null);
  const [speed, setSpeed] = useState(1);
  const [tone, setTone] = useState(getPluckTone());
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
  }, [refreshLibrary, tab]);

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

  const maxFret = maxFretFor(instrumentOf(project));
  const tuningPresets = instrumentOf(project) === 'bass' ? BASS_TUNINGS : GUITAR_TUNINGS;
  const selected = useMemo(() => project.notes.find((n) => n.id === selectedId) ?? null, [project.notes, selectedId]);

  // ---- 再生 ----
  // 聴き方は3つ：TAB（TAB譜をギターの音で演奏）／原曲／両方（TABと原曲を重ねる）
  // どれも「開始位置 + 経過時間 × 速さ」で再生位置を出し、くり返し範囲の終わりに来たら頭に戻る。
  const barSec = (60 / project.bpm) * ((project.timeSig[0] * 4) / project.timeSig[1]);
  // メトロノームの1拍：○/4拍子は4分音符、○/8拍子は8分音符
  const beatLen = project.timeSig[1] === 8 ? 30 / project.bpm : 60 / project.bpm;
  const beatsPerBar = project.timeSig[0];
  const barStart = (bar: number) => project.offset + (bar - 1) * barSec;
  const barAt = (t: number) => Math.max(1, Math.floor((t - project.offset) / barSec + 1e-6) + 1);
  const lastBar = Math.max(1, barAt(Math.max(duration, ...project.notes.map((n) => n.start + n.duration), 0.01) - 0.001));
  const loopRegion = loopOn ? { start: Math.max(0, barStart(loopBars.from)), end: barStart(Math.max(loopBars.from, loopBars.to) + 1) } : null;
  /** 何周目かで速さを決める（段階練習：50% → 75% → 100%） */
  const speedForLap = (lap: number) => (loopOn && stepUp ? STEP_SPEEDS[Math.min(lap, STEP_SPEEDS.length - 1)] : speed);

  const stopAll = useCallback(() => {
    const e = engineRef.current;
    engineRef.current = null;
    if (e) e.stop();
    stopAllVoices();
    stopAllClicks();
    const a = audioRef.current;
    if (a) {
      a.pause();
      a.playbackRate = 1;
    }
    setPlaying(false);
    setLap(0);
  }, []);
  useEffect(() => () => stopAll(), [stopAll]);

  const startPlayback = (fromIn: number, lapNo = 0) => {
    const mode: Listen = listen !== 'tab' && !audioUrl ? 'tab' : listen;
    if (listen !== 'tab' && !audioUrl) setMsg('音源がないので、TABだけで再生します');
    const notes = project.notes.slice().sort((x, y) => x.start - y.start);
    if (mode === 'tab' && !notes.length && !metroOn) {
      setMsg('まだTAB譜に音がありません');
      return;
    }
    const songEnd = Math.max(mode === 'tab' ? 0 : duration, ...notes.map((n) => n.start + n.duration), metroOn && !notes.length ? barStart(5) : 0);
    const region = loopRegion ?? { start: 0, end: songEnd };
    let from = fromIn;
    if (from >= region.end - 0.05 || from < region.start - 0.05) from = region.start;
    // 段階練習は、いつもくり返し範囲の頭から始める（1周目を50%で通すため）
    if (loopRegion && stepUp && lapNo === 0) from = region.start;
    const sp = speedForLap(lapNo);
    const c = audioCtx();
    const a = audioRef.current;
    const useAudio = mode !== 'tab' && !!a;
    const useTab = mode !== 'audio';
    // カウントイン：最初の1回だけ、1小節ぶんクリックを鳴らしてから始める
    const countSec = metroOn && countIn && lapNo === 0 ? barSec / sp : 0;
    const t0 = c.currentTime + 0.12 + countSec;
    if (countSec > 0) for (let i = 0; i < beatsPerBar; i++) clickAt(c, t0 - countSec + (i * beatLen) / sp, i === 0, metroVol);
    let idx = notes.findIndex((n) => n.start >= from - 0.001);
    if (idx < 0) idx = notes.length;
    let nextBeat = Math.ceil((from - project.offset) / beatLen - 1e-6);
    // TAB の音とメトロノームを少し先まで予約する。
    // 原曲が鳴っているときは原曲の再生位置（a.currentTime）を毎回読み直して合わせる。
    // 別々の時計のままだと、長く流すほど少しずつずれていくため。
    const schedule = () => {
      let songNow: number;
      const ctxNow = c.currentTime;
      if (useAudio && a) {
        if (a.paused || a.readyState < 2) return; // 原曲がまだ鳴り始めていない
        songNow = a.currentTime;
      } else {
        songNow = from + (ctxNow - t0) * sp;
      }
      const horizonSong = songNow + 0.35 * sp;
      if (useTab) {
        while (idx < notes.length) {
          const n = notes[idx];
          if (n.start >= region.end) {
            idx = notes.length;
            break;
          }
          if (n.start > horizonSong) break;
          const t = ctxNow + (n.start - songNow) / sp;
          // 間に合わなかった音（0.05秒以上前）は鳴らさずに飛ばす
          if (t >= ctxNow - 0.05) pluckAt(c, n.pitch, Math.max(t, ctxNow), Math.min(n.duration, region.end - n.start + 0.05) / sp, n.velocity);
          idx++;
        }
      }
      if (metroOn) {
        for (;;) {
          const bt = project.offset + nextBeat * beatLen;
          if (bt > horizonSong || bt >= region.end - 0.001) break;
          const t = ctxNow + (bt - songNow) / sp;
          if (t >= ctxNow - 0.02 && bt >= from - 0.001) clickAt(c, Math.max(t, ctxNow), (((nextBeat % beatsPerBar) + beatsPerBar) % beatsPerBar) === 0, metroVol);
          nextBeat++;
        }
      }
    };
    let audioTimer = 0;
    if (a) {
      a.pause();
      if (useAudio) {
        a.currentTime = from;
        a.playbackRate = sp;
        try {
          (a as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
        } catch {
          /* noop */
        }
        const go = () => void a.play().catch(() => setMsg('再生できませんでした。もう一度押してください'));
        if (countSec > 0) audioTimer = window.setTimeout(go, (countSec + 0.12) * 1000);
        else go();
      }
    }
    const r = { timer: 0, raf: 0, stop: () => undefined as void };
    r.stop = () => {
      clearInterval(r.timer);
      clearTimeout(audioTimer);
      cancelAnimationFrame(r.raf);
    };
    const tick = () => {
      // 原曲が鳴っているときは原曲の時計、TABだけのときは TAB の時計で位置を出す
      const songT = useAudio && a ? (a.ended ? region.end + 1 : a.paused ? from : a.currentTime) : from + (c.currentTime - t0) * sp;
      setTime(Math.min(region.end, Math.max(from, songT)));
      if (songT >= region.end - (loopRegion ? 0.01 : -0.3)) {
        if (loopRegion) {
          r.stop();
          stopAllVoices();
          engineRef.current = null;
          setLap(lapNo + 1);
          startRef.current(region.start, lapNo + 1);
          return;
        }
        stopAll();
        return;
      }
      r.raf = requestAnimationFrame(tick);
    };
    schedule();
    r.timer = window.setInterval(schedule, 40);
    r.raf = requestAnimationFrame(tick);
    engineRef.current = r;
    setPlaying(true);
    if (useTab && notes.length) setPracticed(true);
    setLap(lapNo);
  };
  const startRef = useRef(startPlayback);
  startRef.current = startPlayback;

  const togglePlay = () => {
    if (engineRef.current) stopAll();
    else startPlayback(time);
  };
  /** 最初から：くり返し中はその範囲の頭、TABだけなら最初の音の少し前、原曲ありなら0秒 */
  const playFromStart = () => {
    stopAll();
    let from = 0;
    if (loopRegion) from = loopRegion.start;
    else if ((listen === 'tab' || !audioUrl) && project.notes.length) from = Math.max(0, Math.min(...project.notes.map((n) => n.start)) - 0.3);
    setTime(from);
    startPlayback(from);
  };
  const clampTime = (t: number) => Math.max(0, Math.min(Math.max(duration, ...project.notes.map((n) => n.start + n.duration), 0) || t, t));
  /** 再生位置を動かす。再生中なら、その位置から続けて流す */
  const seek = (t: number) => {
    const was = !!engineRef.current;
    if (was) stopAll();
    const tt = clampTime(t);
    const a = audioRef.current;
    if (a) a.currentTime = Math.min(tt, duration || tt);
    setTime(tt);
    if (was) startRef.current(tt);
  };
  // オレンジの線をドラッグ中：再生はいったん止め、離したら（再生中だったなら）そこから流す
  const scrubWasPlaying = useRef(false);
  const scrubStart = () => {
    scrubWasPlaying.current = !!engineRef.current;
    if (scrubWasPlaying.current) stopAll();
  };
  const scrub = (t: number) => {
    const tt = clampTime(t);
    setTime(tt);
    const a = audioRef.current;
    if (a) a.currentTime = Math.min(tt, duration || tt);
  };
  const scrubEnd = (t: number) => {
    scrub(t);
    if (scrubWasPlaying.current) {
      scrubWasPlaying.current = false;
      startRef.current(clampTime(t));
    }
  };
  // 設定（聴き方・速さ・くり返し）を変えたら、いったん止める
  useEffect(() => {
    if (engineRef.current) stopAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listen, speed, loopOn, stepUp, loopBars.from, loopBars.to, metroOn, countIn]);

  // ---- ファイル読み込み ----
  /** 複数のファイル（パートごとのWAV）か ZIP を選んだとき */
  const onFiles = async (list: File[]) => {
    if (list.length === 1 && !/\.zip$/i.test(list[0].name) && list[0].type !== 'application/zip') return onFile(list[0]);
    try {
      const st = await import('./core/stems');
      const pkg = list.length === 1 ? await st.loadStemsZip(list[0]) : await st.stemsFromFiles(list);
      await loadStems(pkg);
    } catch (e) {
      setBusy(null);
      setMsg('パートのファイルを読み込めませんでした：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  /** Colab で分けたパートを読み込み、音量を分けられるようにする */
  const loadStems = async (pkg: import('./core/stems').StemsPackage, base?: Project) => {
    const keepProject = !!base;
    const usable = pkg.stems.filter((x) => x.audio && !x.silent);
    if (!usable.length) throw new Error('音の入ったパートがありません');
    const tracks: StemTrack[] = [];
    for (let i = 0; i < usable.length; i++) {
      const x = usable[i];
      setBusy({ ratio: (i + 0.5) / usable.length, label: `パートを読み込み中… ${i + 1}/${usable.length}（${x.label}）` });
      tracks.push({ name: x.name, label: x.label, data: await decodeMono(x.audio!), original: x.audio, gain: 1, mute: false, solo: false });
    }
    setBusy(null);
    stopAll();
    const mix = mixToWav(tracks);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioBlobRef.current = mix;
    decodedRef.current = null;
    rawRef.current = null;
    setAudioUrl(URL.createObjectURL(mix));
    setStems(tracks);
    setAnalyzePart(tracks.some((t) => t.name === 'guitar') ? 'guitar' : tracks[0].name);
    const audioName = `${pkg.title || '曲'}（${tracks.length}パート）`;
    const cur = base ?? project;
    const p = keepProject || cur.notes.length ? { ...cur, audioName } : { ...newProject(pkg.title || '新しい曲'), audioName };
    setProject(p);
    if (!keepProject) {
      // 次に開いたときのために、パートを端末に保存する
      void saveAudio(p.id, mix);
      void saveAudio(`${p.id}:stems`, new Blob([JSON.stringify({ title: pkg.title, stems: tracks.map((t) => ({ name: t.name, label: t.label })) })], { type: 'application/json' }));
      for (const t of tracks) void saveAudio(`${p.id}:stem:${t.name}`, t.original ?? new Blob());
    }
    void import('./core/audio').then((a) => a.preloadModel()).catch(() => undefined);
    if (pkg.tempoBpm && !keepProject && !cur.notes.length) setProject((q) => ({ ...q, bpm: pkg.tempoBpm! }));
    if (!keepProject && cur.notes.length >= 4) void alignToAudio({ stems: tracks });
    else if (!keepProject) goMake('analyze');
    setMsg(
      `${tracks.length}つのパートを読み込みました（${tracks.map((t) => t.label).join('・')}）。音量は「練習」の「パートの音量」で変えられます` +
        (pkg.trimStartSec ? `。Colabで ${fmt(pkg.trimStartSec)} から切り出した音です` : '') +
        (pkg.warnings.length ? `（注意：${pkg.warnings.join('／')}）` : ''),
    );
  };

  // パートの音量を変えたら、少し待ってから混ぜ直す（再生中なら、その位置から続ける）
  const stemsKey = stems?.map((t) => `${t.name}:${t.gain.toFixed(2)}:${t.mute ? 1 : 0}:${t.solo ? 1 : 0}`).join('|') ?? '';
  const firstMix = useRef(true);
  useEffect(() => {
    if (!stems) return;
    if (firstMix.current) {
      firstMix.current = false;
      return;
    }
    const h = setTimeout(() => {
      const was = !!engineRef.current;
      const at = time;
      if (was) stopAll();
      const mix = mixToWav(stems);
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioBlobRef.current = mix;
      decodedRef.current = null;
      if (was) pendingResume.current = at;
      setAudioUrl(URL.createObjectURL(mix));
    }, 250);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stemsKey]);
  const setTrack = (name: string, f: (t: StemTrack) => StemTrack) => setStems((ss) => (ss ? ss.map((t) => (t.name === name ? f(t) : t)) : ss));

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
        goEdit();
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
      // 動画なら、音だけを取り出して音声ファイル（WAV）にする
      let src: Blob = f;
      let srcName = f.name;
      let decoded: AudioBuffer | null = null;
      const audioMod = await import('./core/audio');
      if (audioMod.isVideoFile(f)) {
        const mb = f.size / 1024 / 1024;
        setBusy({ ratio: 0.3, label: `動画から音を取り出しています…（${Math.round(mb)}MB）` });
        if (mb > audioMod.VIDEO_WARN_MB) setMsg(`大きい動画（${Math.round(mb)}MB）なので、iPhoneだと時間がかかるか、止まることがあります`);
        try {
          const ex = await audioMod.extractAudioFromVideo(f);
          src = ex.wav;
          decoded = ex.buffer;
          srcName = f.name.replace(/\.[^.]+$/, '') + '（動画の音）.wav';
        } finally {
          setBusy(null);
        }
      }
      // 音源
      setStems(null);
      setAnalyzePart('mix');
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioBlobRef.current = src;
      decodedRef.current = decoded;
      rawRef.current = null;
      setAudioUrl(URL.createObjectURL(src));
      const title = project.notes.length ? project.title : f.name.replace(/\.[^.]+$/, '');
      const p = project.notes.length ? { ...project, audioName: srcName } : { ...newProject(title), audioName: srcName };
      setProject(p);
      if (!project.notes.length) {
        setPast([]);
        setFuture([]);
      }
      void saveAudio(p.id, src);
      // AIの準備を先に始めておく（解析ボタンを押したときの待ち時間を減らす）
      void import('./core/audio').then((a) => a.preloadModel()).catch(() => undefined);
      if (project.notes.length >= 4) {
        // 読み込んだTAB譜がある：音源に自動で合わせる
        void alignToAudio({ blob: src, decoded });
      } else {
        setMsg(decoded ? `動画から音を取り出しました（${fmt(decoded.duration)}）` : '音源を読み込みました');
        goMake('analyze');
      }
    } catch (e) {
      setMsg('読み込めませんでした：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  // ---- TAB譜の読み込み（テキスト・Guitar Pro・MusicXML・写真） ----
  /** 音源だけ読み込んで、まだTAB譜がないときは、その音源といっしょに使う */
  const applyImported = (score: ImportedScore, ti: number, name: string) => {
    const t = score.tracks[ti];
    const keepAudio = !!audioBlobRef.current && !project.notes.length;
    const title = score.title || name.replace(/\.[^.]+$/, '');
    if (!keepAudio) {
      stopAll();
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioBlobRef.current = null;
      decodedRef.current = null;
      setAudioUrl(null);
      setStems(null);
      setAnalyzePart('mix');
    }
    rawRef.current = null;
    const base = keepAudio ? project : newProject(title);
    setProject({
      ...base,
      title: keepAudio && base.audioName ? base.title : title,
      artist: score.artist ?? base.artist,
      instrument: t.instrument,
      tuning: t.tuning.slice(),
      capo: t.capo,
      bpm: score.bpm,
      timeSig: score.timeSig,
      offset: 0,
      range: undefined,
      notes: t.notes.map((n) => ({ ...n })),
      updatedAt: Date.now(),
    });
    setPast([]);
    setFuture([]);
    setSelectedId(null);
    setImportChoice(null);
    setShowImport(false);
    const head = `${score.bars ? `${score.bars}小節・` : ''}${t.notes.length}音を読み込みました${keepAudio ? '（今の音源といっしょに使います）' : ''}`;
    setMsg(head);
    setImportNote(score.warnings.length ? { head, lines: score.warnings } : null);
    goEdit();
    // 先に音源を読み込んであれば、TAB譜をその音源に自動で合わせる
    if (keepAudio && t.notes.length >= 4) setTimeout(() => void alignRef.current(), 80);
  };
  const onImported = (score: ImportedScore, name: string) => {
    const usable = score.tracks.map((t, i) => ({ t, i })).filter((x) => !x.t.isDrum && x.t.notes.length);
    if (usable.length === 1) applyImported(score, usable[0].i, name);
    else {
      setShowImport(false);
      setImportChoice({ score, name });
    }
  };
  const finishOnboarding = () => {
    try {
      localStorage.setItem(ONBOARD_KEY, '1');
    } catch {
      /* noop */
    }
    setOnboard(false);
  };

  const applyMidi = (bpm: number, timeSig: [number, number], notes: NoteEvent[], fname: string) => {
    const tab = assignTab(mono ? toMono(notes) : notes, { tuning: project.tuning, capo: project.capo });
    setProject((p) => ({ ...p, bpm: Math.round(bpm) || p.bpm, timeSig, offset: 0, notes: tab, updatedAt: Date.now(), title: p.notes.length || p.audioName ? p.title : fname.replace(/\.[^.]+$/, '') }));
    setPast((h) => [...h, project.notes]);
    setMidiChoice(null);
    setMsg(`MIDIから ${tab.length} 音を読み込み、TAB譜にしました`);
    goEdit();
  };

  // ---- 解析 ----
  // samples：AIに渡した音そのもの。音の出だしを波形から細かく読み直す（約0.003秒単位）のに使う
  // 1回ぶん（範囲）か、曲全体を区切ったもの（chunks）のどちらか
  type RawCache =
    | { kind: 'single'; raw: import('./core/audio').RawOutput; samples: Float32Array; range: { start: number; end: number }; sens: number; minMs: number; mono: boolean }
    | { kind: 'whole'; chunks: import('./core/audio').WholeResult['chunks']; range: { start: number; end: number }; sens: number; minMs: number; mono: boolean };
  const rawRef = useRef<RawCache | null>(null);
  // ベースのパートは、ギターより低い音も拾う
  const noteOpts = () => ({ onsetThreshold: sens, frameThreshold: Math.max(0.15, sens - 0.2), minNoteMs: minMs, guitarRangeOnly: analyzePart !== 'bass' && project.instrument !== 'bass' });
  // 単音モード（同時に鳴る音を1つだけにする）。自動のときは、ベースを譜面にするときだけオン
  const monoAuto = stems && analyzePart !== 'mix' ? analyzePart === 'bass' : instrumentOf(project) === 'bass';
  const mono = monoPref ?? monoAuto;
  const toMono = <T extends NoteEvent>(notes: T[]) => enforceMonophonic(notes, { isFixed: (n) => !!(n as Partial<TabNote>).locked });
  /** AIの生の結果 → 音符（ゴースト除去つき）→ 自信の度合いを付ける */
  const notesWithConfidence = async (raw: import('./core/audio').RawOutput, samples: Float32Array, offset: number): Promise<NoteEvent[]> => {
    const audio = await import('./core/audio');
    const notes = audio.notesFromRaw(raw, noteOpts(), offset, samples);
    const conf = audio.scoreConfidence(notes);
    return notes.map((n) => ({ ...n, confidence: conf.get(n.id) ?? audio.noteConfidence(n) }));
  };
  /** 今のTABの範囲内の音を、新しい音符で置きかえる（手で直した音は残す） */
  const replaceInRange = (notes: NoteEvent[], range: { start: number; end: number }, tuning = project.tuning) => {
    const keep = project.notes.filter((n) => n.locked || n.start < range.start || n.start >= range.end);
    const locked = keep.filter((n) => n.locked && n.start >= range.start && n.start < range.end);
    const merged: NoteEvent[] = [...notes, ...locked];
    const fresh = assignTab(mono ? toMono(merged) : merged, { tuning, capo: project.capo, locked });
    const outside = keep.filter((n) => !(n.start >= range.start && n.start < range.end));
    commitNotes([...outside, ...fresh]);
    return fresh;
  };
  /** スライダーを変えたとき：AIをもう一度動かさずに作り直す（すぐ終わる） */
  const rebuild = async () => {
    const c = rawRef.current;
    if (!c) return;
    let notes: NoteEvent[];
    if (c.kind === 'whole') {
      const audio = await import('./core/audio');
      notes = audio.notesFromChunks(c.chunks, noteOpts());
    } else notes = await notesWithConfidence(c.raw, c.samples, c.range.start);
    const fresh = replaceInRange(notes, c.range);
    rawRef.current = { ...c, sens, minMs, mono };
    const doubtful = fresh.filter((n) => isDoubtful(n)).length;
    setMsg(`今の設定で作り直しました：${fresh.length} 音${doubtful ? `（要確認 ${doubtful} 音）` : ''}`);
  };
  /** ギター／ベースを切り替える（チューニングもその楽器の標準にする）。新しいチューニングを返す */
  const switchInstrument = (inst: Instrument) => {
    if (instrumentOf(project) === inst) return project.tuning;
    const tuning = defaultTuningFor(inst);
    patch({ instrument: inst, tuning });
    return tuning;
  };
  /** 解析するパートに合った楽器のチューニング（ベースのパート → ベース、ほかの楽器のパート → ギター） */
  const tuningForPart = () => (!stems || analyzePart === 'mix' ? project.tuning : switchInstrument(analyzePart === 'bass' ? 'bass' : 'guitar'));
  const analyze = async (whole = false) => {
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
      // パートを読み込んでいるときは、選んだパートの音を解析する
      const part = stems && analyzePart !== 'mix' ? stems.find((t) => t.name === analyzePart) : null;
      let buf: AudioBuffer;
      if (part) buf = asAudioBufferLike(part.data, MIX_RATE) as unknown as AudioBuffer;
      else {
        if (!decodedRef.current) decodedRef.current = await audio.decodeFile(blob);
        buf = decodedRef.current!;
      }
      const hadRange = !!project.range;
      let range = project.range ?? { start: 0, end: buf.duration };
      range = { start: Math.max(0, range.start), end: Math.min(buf.duration, range.end) };
      if (whole) range = { start: 0, end: buf.duration };
      // 長いときは自動で区切って、最後までまとめて解析する
      if (range.end - range.start > MAX_ANALYZE_SEC) {
        const res = await audio.analyzeWhole(buf, noteOpts(), (r, label) => setBusy({ ratio: 0.02 + r * 0.95, label: label || '全体を解析中…' }), ac.signal, range);
        rawRef.current = { kind: 'whole', chunks: res.chunks, range, sens, minMs, mono };
        setBusy({ ratio: 0.98, label: '弦とフレットを決めています…' });
        const fresh = replaceInRange(res.notes, range, tuningForPart());
        setProject((p) => ({ ...p, range: whole || !hadRange ? undefined : range }));
        goEdit();
        const doubtful = fresh.filter((n) => isDoubtful(n)).length;
        setMsg(`${fmt(range.end - range.start)} ぶんを解析して ${fresh.length} 音を見つけました${doubtful ? `（要確認 ${doubtful} 音）` : ''}`);
        return;
      }
      setBusy({ ratio: 0.03, label: '音をそろえています…' });
      const samples = await audio.toMono22050(buf, range);
      setBusy({ ratio: 0.06, label: 'AIを準備中…（初回は少し時間がかかります）' });
      // AIの生の結果（確率の表）はとっておく。スライダーを動かしたときは、これから作り直すだけで済む
      const raw = await audio.analyzeRaw(samples, {}, (r, label) => setBusy({ ratio: 0.06 + r * 0.9, label: label || 'AIが音を聴いています…' }), ac.signal);
      rawRef.current = { kind: 'single', raw, samples, range, sens, minMs, mono };
      setBusy({ ratio: 0.97, label: '弦とフレットを決めています…' });
      const notes = await notesWithConfidence(raw, samples, range.start);
      // 範囲外の音と、手で直した音は残す
      const fresh = replaceInRange(notes, range, tuningForPart());
      setProject((p) => ({ ...p, range: whole || !hadRange ? undefined : range }));
      goEdit();
      const doubtful = fresh.filter((n) => isDoubtful(n)).length;
      setMsg(`${fresh.length} 音を見つけました${doubtful ? `（要確認 ${doubtful} 音）` : ''}。違うところはタップして直せます`);
    } catch (e) {
      if (ac.signal.aborted) setMsg('解析を中止しました');
      else setMsg('解析できませんでした：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
      abortRef.current = null;
    }
  };

  // ---- TAB譜と音源を自動で合わせる ----
  /** src を省略すると、今の音源（パートがあればパート）で合わせる */
  const alignToAudio = async (src?: { stems?: StemTrack[] | null; blob?: Blob | null; decoded?: AudioBuffer | null }) => {
    const notes = project.notes;
    if (notes.length < 4) {
      setMsg('合わせるには、TAB譜に音が4つ以上いります');
      return;
    }
    const st = src ? src.stems ?? null : stems;
    const blob = src ? src.blob ?? null : audioBlobRef.current;
    let decoded = src ? src.decoded ?? null : decodedRef.current;
    if (!st && !blob) {
      setMsg('先に音源を読み込んでください');
      return;
    }
    try {
      setBusy({ ratio: 0.1, label: 'TAB譜と音源を合わせています…' });
      await new Promise((r) => setTimeout(r, 30));
      let samples: Float32Array;
      let sr: number;
      if (st && st.length) {
        // TAB譜の楽器のパートがあれば、それだけで合わせる（ほかの楽器にまどわされない）
        const want = instrumentOf(project) === 'bass' ? 'bass' : 'guitar';
        const energy = (d: Float32Array) => {
          let e = 0;
          for (let i = 0; i < d.length; i += 64) e += d[i] * d[i];
          return e;
        };
        const part = st.find((t) => t.name === want);
        const use = part && energy(part.data) > 1e-3 ? [part] : st.filter((t) => t.name !== 'vocals' && t.name !== 'drums');
        sr = MIX_RATE;
        samples = new Float32Array(Math.max(...use.map((t) => t.data.length)));
        for (const t of use) for (let i = 0; i < t.data.length; i++) samples[i] += t.data[i];
      } else {
        const audio = await import('./core/audio');
        if (!decoded) {
          decoded = await audio.decodeFile(blob!);
          decodedRef.current = decoded;
        }
        samples = await audio.toMono22050(decoded!);
        sr = 22050;
      }
      setBusy({ ratio: 0.5, label: 'TAB譜と音源を合わせています…' });
      await new Promise((r) => setTimeout(r, 30));
      const { alignNotesToAudio } = await import('./core/music/align');
      const r = alignNotesToAudio(notes, samples, sr);
      if (!r || r.score < 0.35) {
        setImportNote({ head: '自動ではうまく合わせられませんでした', lines: ['TAB譜と音源が同じ曲・同じキーか確かめてください', '⚙ の「テンポと小節線」で手で合わせることもできます'] });
        return;
      }
      const before = { notes: project.notes, bpm: project.bpm, offset: project.offset, chords: project.chords };
      const mapped = notes.map((n) => {
        const s0 = r.map(n.start);
        return { ...n, start: Math.max(0, s0), duration: Math.max(0.03, r.map(n.start + n.duration) - s0) };
      });
      const chords = project.chords?.map((c) => ({ ...c, start: Math.max(0, r.map(c.start)), end: Math.max(0, r.map(c.end)) }));
      setPast((h) => [...h.slice(-80), project.notes]);
      setFuture([]);
      setProject((p) => ({ ...p, notes: mapped, bpm: p.bpm / r.scale, offset: Math.max(0, r.map(p.offset)), chords, updatedAt: Date.now() }));
      setListen('both');
      const pct = Math.round((1 / r.scale) * 100);
      setImportNote({
        head: 'TAB譜を音源に合わせました',
        lines: [
          `TAB譜の1小節目は、音源の ${fmt(Math.max(0, r.map(project.offset)))} から`,
          Math.abs(pct - 100) >= 1 ? `音源のテンポは TAB譜の ${pct}%（♩${Math.round(project.bpm / r.scale)}）` : 'テンポは TAB譜と同じ',
          r.linear ? '「両方」で再生して、ずれていないか聴いてみてください' : 'テンポが揺れている演奏だったので、揺れに合わせて曲げました（小節線は平均のテンポです）',
          ...(r.score < 0.55 ? ['合い方が少し怪しいです。ずれていたら下のボタンで戻せます'] : []),
        ],
        action: {
          label: '合わせる前に戻す',
          run: () => {
            setProject((p) => ({ ...p, ...before, updatedAt: Date.now() }));
            setImportNote(null);
            setMsg('合わせる前に戻しました');
          },
        },
      });
      setTab('play');
      setPlayView('tab');
    } catch (e) {
      setMsg('合わせられませんでした：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };

  // 最新の alignToAudio（状態が変わったあとに呼ぶため）
  const alignRef = useRef(alignToAudio);
  alignRef.current = alignToAudio;

  // ---- コード譜（音源からコード進行を当てる） ----
  const makeChords = async () => {
    const blob = audioBlobRef.current;
    if (!blob) {
      setMsg('先に音源を読み込んでください');
      return;
    }
    try {
      setBusy({ ratio: 0.05, label: '音源を読み込み中…' });
      const audio = await import('./core/audio');
      const rec = await import('./core/music/chordRec');
      // パートがあれば、歌とドラムを抜いた音で判断する（ベースはベースの音から）
      let samples: Float32Array;
      let sr: number;
      let bassSamples: Float32Array | undefined;
      const use = stems?.filter((t) => t.name !== 'vocals' && t.name !== 'drums') ?? [];
      if (stems && use.length) {
        sr = MIX_RATE;
        const n = Math.max(...use.map((t) => t.data.length));
        samples = new Float32Array(n);
        for (const t of use) for (let i = 0; i < t.data.length; i++) samples[i] += t.data[i];
        bassSamples = stems.find((t) => t.name === 'bass')?.data;
      } else {
        if (!decodedRef.current) decodedRef.current = await audio.decodeFile(blob);
        samples = await audio.toMono22050(decodedRef.current!);
        sr = 22050;
      }
      await new Promise((r) => setTimeout(r, 30));
      // テンポ：TAB譜があれば今の設定、なければ音源から見当づける
      let bpm = project.bpm;
      let offset = project.offset;
      let tempoNote = '';
      if (project.notes.length < 8) {
        setBusy({ ratio: 0.25, label: 'テンポを調べています…' });
        await new Promise((r) => setTimeout(r, 30));
        const g = rec.estimateBeatGrid(samples, sr);
        bpm = g.bpm;
        offset = g.offset % ((60 / g.bpm) * beatsPerBar);
        tempoNote = `テンポ ${Math.round(bpm)} にしました。`;
      }
      setBusy({ ratio: 0.5, label: '響きを調べています…' });
      await new Promise((r) => setTimeout(r, 30));
      const ch = rec.computeChroma(samples, sr, bassSamples);
      setBusy({ ratio: 0.85, label: 'コードを決めています…' });
      await new Promise((r) => setTimeout(r, 30));
      const res = rec.recognizeChords(ch, { bpm, offset, beatsPerBar, adjustDownbeat: !!tempoNote });
      patch({ chords: res.spans, chordKey: res.keyName, bpm, offset: res.offset });
      setTab('play');
      setPlayView('chord');
      if (!project.notes.length) setListen('audio');
      const low = res.spans.filter((x) => x.conf < 0.3 && x.name !== 'N.C.').length;
      setMsg(`コード譜を作りました（キー ${res.keyName}）。${tempoNote}${low ? `自信のないコードが ${low} か所あります（赤い所）` : ''}`);
    } catch (e) {
      setMsg('コード譜を作れませんでした：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };
  /** コード譜の1つを直す（name = null で消す＝前のコードをのばす） */
  const setChordAt = (i: number, name: string | null) => {
    const cs = (project.chords ?? []).slice();
    if (!cs[i]) return;
    if (name === null) {
      if (i > 0) cs[i - 1] = { ...cs[i - 1], end: cs[i].end };
      else if (cs[1]) cs[1] = { ...cs[1], start: cs[0].start };
      cs.splice(i, 1);
    } else {
      cs[i] = { ...cs[i], name, chord: parseChordName(name), conf: 1 };
      // となりと同じになったらつなげる
      for (let k = cs.length - 1; k > 0; k--) if (cs[k].name === cs[k - 1].name) {
        cs[k - 1] = { ...cs[k - 1], end: cs[k].end, conf: Math.min(cs[k - 1].conf, cs[k].conf) };
        cs.splice(k, 1);
      }
    }
    patch({ chords: cs });
    setChordEdit(null);
  };

  /** 解析し直さずに、今のTAB譜を単音にする（手で直した音はそのまま） */
  const applyMonoToCurrent = () => {
    const locked = project.notes.filter((n) => n.locked);
    const before = project.notes.length;
    const out = assignTab(toMono(project.notes), { tuning: project.tuning, capo: project.capo, locked });
    commitNotes(out);
    setMsg(`単音にしました：${before} 音 → ${out.length} 音`);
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
      if (f >= 0 && f <= maxFret) return { ...n, string: s, fret: f }; // 同じ音のまま弦を変える
      return { ...n, string: s, pitch: open(s) + n.fret }; // 届かない時はフレットはそのまま
    });
  const beat = 60 / project.bpm;
  const shift = (dt: number) => editSel((n) => ({ ...n, start: Math.max(0, n.start + dt) }));
  // 16分音符のマス（拍の1/4）。テンポと「1小節目の頭」から決まる
  const grid = beat / 4;
  const gridDev = (t: number) => t - (project.offset + Math.round((t - project.offset) / grid) * grid);
  /** 選んだ音を、いちばん近い16分音符のマスにぴったり合わせる */
  const snapSel = () => editSel((n) => ({ ...n, start: Math.max(0, n.start - gridDev(n.start)) }));
  // ---- 範囲選択でまとめて直す ----
  const inSel = (n: TabNote) => !!selRange && n.start >= selRange.start && n.start < selRange.end;
  const selCount = selRange ? project.notes.filter(inSel).length : 0;
  /** 選んだ範囲の音を、まとめて dt 秒ずらす（範囲の帯も一緒に動く） */
  const shiftRange = (dt: number) => {
    if (!selRange) return;
    commitNotes(project.notes.map((n) => (inSel(n) ? { ...n, start: Math.max(0, n.start + dt), locked: true } : n)));
    setSelRange({ start: Math.max(0, selRange.start + dt), end: Math.max(0, selRange.end + dt) });
  };
  const snapRange = () => {
    if (!selRange) return;
    commitNotes(project.notes.map((n) => (inSel(n) ? { ...n, start: Math.max(0, n.start - gridDev(n.start)), locked: true } : n)));
  };
  const deleteRange = () => {
    if (!selRange) return;
    commitNotes(project.notes.filter((n) => !inSel(n)));
    setMsg(`${selCount} 音を消しました（↶ 戻すで元に戻せます）`);
  };
  const reassignRange = () => {
    if (!selRange) return;
    const target = project.notes.filter(inSel);
    // 範囲の中の音を、手で直した印（locked）を外して決め直す。範囲の外は固定のまま
    const fixed = project.notes.filter((n) => !inSel(n));
    const fresh = assignTab([...target.map((n) => ({ ...n, locked: false })), ...fixed], { tuning: project.tuning, capo: project.capo, locked: fixed });
    commitNotes(fresh);
    setMsg('選んだ範囲の弦・フレットを決め直しました');
  };
  const loopSelection = () => {
    if (!selRange) return;
    const from = barAt(selRange.start + 1e-3);
    const to = Math.max(from, barAt(selRange.end - 1e-3));
    setLoopBars({ from, to });
    setLoopOn(true);
    setMsg(`${from}〜${to}小節目をくり返します（▶で再生）`);
  };

  // スライダーでの微調整：動かしている間は履歴に残さず、指を離したら1回ぶんとして残す
  const fineRef = useRef<{ id: string; base: number; before: TabNote[] | null } | null>(null);
  // 指を離している間は、いつも「今の位置」がスライダーの真ん中になる
  if (selected && (fineRef.current?.id !== selected.id || !fineRef.current.before)) fineRef.current = { id: selected.id, base: selected.start, before: null };
  const fineMove = (v: number) => {
    const f = fineRef.current;
    if (!f || !selected) return;
    if (!f.before) f.before = project.notes;
    const start = Math.max(0, f.base + v);
    setProject((p) => ({ ...p, notes: p.notes.map((n) => (n.id === f.id ? { ...n, start, locked: true } : n)), updatedAt: Date.now() }));
  };
  const fineEnd = () => {
    const f = fineRef.current;
    if (!f || !f.before) return;
    const before = f.before;
    f.before = null;
    setPast((h) => [...h.slice(-80), before]);
    setFuture([]);
    setProject((p) => ({ ...p, notes: p.notes.slice().sort((a, b) => a.start - b.start || a.string - b.string) }));
    if (selected) pluck(selected.pitch, 0, 0.4, 0.6);
  };
  const stretch = (dt: number) => editSel((n) => ({ ...n, duration: Math.max(beat / 4, n.duration + dt) }));
  const alternatives = useMemo(() => (selected ? reassignOne(selected, project.notes, project.tuning, project.capo).filter((c) => !(c.string === selected.string && c.fret === selected.fret)).slice(0, 5) : []), [selected, project.notes, project.tuning, project.capo]);

  const addNote = (t: number, s: number) => {
    const n: TabNote = { id: uid(), pitch: open(s), start: t, duration: beat / 2, velocity: 0.7, string: s, fret: 0, locked: true };
    commitNotes([...project.notes, n]);
    setSelectedId(n.id);
    pluck(n.pitch);
  };

  useEffect(() => {
    if (selected && !playing) pluck(selected.pitch, 0, 0.5, 0.6);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.pitch]);

  // ---- 出力 ----
  const fileBase = (project.title || 'tab').replace(/[\\/:*?"<>|]/g, '_');
  const doExport = async (kind: 'pdf' | 'xml' | 'json') => {
    try {
      setBusy({ ratio: 0.5, label: '書き出し中…' });
      const ex = await import('./core/export');
      let r: import('./ui/platform').SaveResult;
      if (kind === 'pdf') r = await saveFile(fileBase + '.pdf', await ex.toPdf(project));
      else if (kind === 'xml') r = await saveFile(fileBase + '.musicxml', new Blob([ex.toMusicXML(project)], { type: 'application/vnd.recordare.musicxml+xml' }));
      else r = await saveFile(fileBase + '.tabstudio.json', new Blob([ex.serializeProject(project)], { type: 'application/json' }));
      setMsg(r.status === 'unavailable' ? 'この画面では保存できません。下の「コピー」を使ってください' : saveMessage(r));
    } catch (e) {
      setMsg('書き出せませんでした：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(null);
    }
  };
  /** 読み込んだ音源（動画から取り出した音も）を、音声ファイルとして保存する */
  const saveAudioOnly = async () => {
    const b = audioBlobRef.current;
    if (!b) return;
    const name = project.audioName || fileBase + '.wav';
    const r = await saveFile(name, b);
    setMsg(saveMessage(r));
  };
  const saveAllStems = async () => {
    if (!stems?.length) return;
    const files = stems.map((t) => ({ name: `${fileBase}_${t.label}.wav`, data: t.original && t.original.size ? t.original : mixToWav([{ ...t, gain: 1, mute: false, solo: false }]) }));
    setBusy({ ratio: 0.5, label: 'ZIPにまとめています…' });
    try {
      const r = await saveFile(files[0].name, files[0].data, files.slice(1), `${fileBase}_パート.zip`);
      setMsg(saveMessage({ ...r, status: r.status === 'zipped' ? 'saved' : r.status }));
    } finally {
      setBusy(null);
    }
  };
  const saveStem = async (t: StemTrack) => {
    const name = `${fileBase}_${t.label}.wav`;
    const blob = t.original && t.original.size ? t.original : mixToWav([{ ...t, gain: 1, mute: false, solo: false }]);
    const r = await saveFile(name, blob);
    setMsg(saveMessage(r));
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
  const [altBpm, setAltBpm] = useState<number | null>(null);
  const autoTempo = () => {
    const r = estimateTempoAndOffset(project.notes, { beatsPerBar: project.timeSig[0] });
    if (!r || !isFinite(r.bpm)) return setMsg('うまく推定できませんでした');
    // テンポは丸めずにそのまま使う（丸めると、曲の後ろへ行くほど小節線がずれていくため）
    patch({ bpm: r.bpm, offset: Math.max(0, r.offset) });
    setAltBpm(r.altBpm ?? null);
    setMsg(`テンポ ${r.bpm.toFixed(1)}・1小節目の頭 ${fmt2(r.offset)} に合わせました${r.confidence < 0.4 ? '（自信は低めです。小節線が曲と合っているか聴いて確かめてください）' : ''}`);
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
    setPlayView(!p.notes.length && p.chords?.length ? 'chord' : 'tab');
    setPast([]);
    setFuture([]);
    setSelectedId(null);
    const blob = await loadAudio(p.id);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioBlobRef.current = blob ?? null;
    decodedRef.current = null;
    rawRef.current = null;
    setAudioUrl(blob ? URL.createObjectURL(blob) : null);
    setStems(null);
    setAnalyzePart('mix');
    // パートが保存されていれば、それも読み込む
    try {
      const meta = await loadAudio(`${p.id}:stems`);
      if (meta && meta.size) {
        const info = JSON.parse(await meta.text()) as { title: string; stems: { name: string; label: string }[] };
        const list = [];
        for (const x of info.stems) {
          const a = await loadAudio(`${p.id}:stem:${x.name}`);
          if (a && a.size) list.push({ name: x.name, label: x.label, audio: a, midi: null, silent: false });
        }
        if (list.length) await loadStems({ title: info.title, stems: list, source: 'filenames', warnings: [] }, p);
      }
    } catch {
      /* パートがなくても普通に開く */
    }
    setMsg(blob ? `「${p.title}」を開きました` : `「${p.title}」を開きました（音源は保存されていません）`);
    if (p.notes.length) goEdit();
    else goMake(blob ? 'analyze' : 'load');
  };
  const startNew = () => {
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioBlobRef.current = null;
    decodedRef.current = null;
    rawRef.current = null;
    setAudioUrl(null);
    setProject(newProject());
    setPast([]);
    setFuture([]);
    setSelectedId(null);
    setStems(null);
    setAnalyzePart('mix');
    setMonoPref(null);
    goMake('load');
  };

  const range = project.range ?? { start: 0, end: duration };
  const setRange = (r: { start: number; end: number }) => patch({ range: { start: Math.max(0, Math.min(r.start, r.end - 0.5)), end: Math.max(r.start + 0.5, r.end) } });

  // ---- 自信のない音（要確認） ----
  const doubtfulNotes = useMemo(() => project.notes.filter((n) => isDoubtful(n)), [project.notes]);
  const gotoDoubtful = () => {
    if (!doubtfulNotes.length) return;
    const cur = selected ? selected.start + 1e-4 : time - 1e-4;
    const next = doubtfulNotes.find((n) => n.start > cur) ?? doubtfulNotes[0];
    setSelectedId(next.id);
    setTime(next.start);
    setFocusTime({ t: next.start, k: Date.now() });
  };
  const [focusTime, setFocusTime] = useState<{ t: number; k: number } | null>(null);
  // 指板図に出す音：選んだ音があればそれと同じ和音の音、なければ今の再生位置で鳴っている音
  const boardNotes = useMemo(() => {
    if (selected) return project.notes.filter((n) => Math.abs(n.start - selected.start) < 0.05);
    const t = time;
    const ringing = project.notes.filter((n) => n.start <= t + 0.02 && t < n.start + Math.max(n.duration, 0.15));
    // 同じ弦で重なっていたら、新しい方だけ
    const byString = new Map<number, TabNote>();
    for (const n of ringing) {
      const o = byString.get(n.string);
      if (!o || n.start > o.start) byString.set(n.string, n);
    }
    return [...byString.values()];
  }, [project.notes, selected, time]);
  const [showChords, setShowChords] = useState(true);
  // 0.15秒より短いコード名は、検出のゆれのことが多いので出さない
  const chordList = useMemo(
    () => (!showChords ? [] : project.chords?.length ? project.chords.filter((c) => c.name !== 'N.C.') : project.notes.length ? chordTimeline(project.notes).filter((c) => c.end - c.start >= 0.15) : []),
    [project.notes, project.chords, showChords],
  );

  const songLen = Math.max(duration, ...project.notes.map((n) => n.start + n.duration), 0);
  const hasSong = project.notes.length > 0 || !!audioUrl;
  const makeSteps: { key: MakeStep; label: string; done: boolean }[] = [
    { key: 'load', label: '読み込み', done: !!audioUrl || project.notes.length > 0 },
    { key: 'analyze', label: '解析', done: project.notes.length > 0 },
    { key: 'edit', label: '編集', done: project.notes.some((n) => n.locked) },
  ];
  /** 音源のファイル選び（種類ごとに選べるものを変える） */
  const pickFile = (accept: string) => {
    const el = fileRef.current;
    if (!el) return;
    el.accept = accept;
    el.click();
  };
  const ACCEPT_AUDIO = 'audio/*,.mp3,.m4a,.wav,.aac,.flac,.ogg';
  const ACCEPT_VIDEO = 'video/*,.mov,.mp4,.m4v';
  const ACCEPT_ZIP = '.zip,application/zip,audio/wav,.wav';
  const saveNotebook = async () => {
    try {
      const txt = await (await fetch('./colab-notebook.json')).text();
      const r = await saveFile('TAB_Studio_パート分け.ipynb', new Blob([txt], { type: 'application/x-ipynb+json' }));
      setMsg(r.status === 'zipped' ? `「${r.filename}」を保存しました。ファイルアプリでZIPをタップして出てきた .ipynb を、Colabでアップロードしてください` : saveMessage(r));
    } catch {
      setMsg('保存できませんでした');
    }
  };
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const dateStr = (t: number) => new Date(t).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const showDock = tab === 'make' || tab === 'play';
  const withAction = tab === 'make' && step === 'analyze' && !!audioUrl;
  const editing = tab === 'make' && step === 'edit';

  const tabView = (mode: 'edit' | 'play') => (
    <div className="tabwrap" style={{ minHeight: tabHeight(project.tuning.length) }}>
      <TabView
        project={project}
        duration={songLen}
        pxPerSec={pxPerSec}
        playhead={time}
        playing={playing}
        selectedId={mode === 'edit' ? selectedId : null}
        addMode={mode === 'edit' && addMode}
        dark={dark}
        isDoubtful={isDoubtful}
        loop={loopRegion}
        focusTime={focusTime}
        onSelect={
          mode === 'edit'
            ? setSelectedId
            : (id) => {
                const n = id ? project.notes.find((x) => x.id === id) : null;
                if (n) seek(n.start);
              }
        }
        onAdd={addNote}
        onSeek={seek}
        onScrubStart={scrubStart}
        onScrub={scrub}
        onScrubEnd={scrubEnd}
        chords={chordList}
        hideAhead={mode === 'play' && hideAhead}
        selMode={mode === 'edit' && selMode}
        selRange={mode === 'edit' ? selRange : null}
        onSelRange={(r) => {
          setSelRange(r);
          setSelectedId(null);
        }}
        barRangeAt={(t) => {
          const b = barAt(t);
          return { start: barStart(b), end: barStart(b + 1) };
        }}
      />
    </div>
  );

  const fretboard = showBoard && project.notes.length > 0 && (
    <Fretboard
      notes={boardNotes}
      strings={project.tuning.length}
      capo={project.capo}
      highlightId={editing ? selectedId : null}
      title={editing && selected ? '選んだ音の場所' : playing ? '今鳴っている音' : boardNotes.length ? `${fmt(time)} の音` : '再生すると、鳴っている音がここに出ます'}
    />
  );

  const importBox = importNote && (
    <section className="card importnote" role="status">
      <div className="row between">
        <b>{importNote.head}</b>
        <button className="iconbtn" onClick={() => setImportNote(null)} aria-label="閉じる">
          ✕
        </button>
      </div>
      <ul>
        {importNote.lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      {importNote.action && (
        <button className="sub small" onClick={importNote.action.run}>
          {importNote.action.label}
        </button>
      )}
    </section>
  );

  const mixerCard = stems && (
<section className="card mixer">
                  <h3 className="ctitle">パートの音量</h3>
                  <div className="row wrap presets">
                    {(
                      [
                        ['all', '全部'],
                        ['noGuitar', 'ギター抜き'],
                        ['noVocals', '歌なし'],
                        ['guitarOnly', 'ギターだけ'],
                        ['drumsOnly', 'ドラムだけ'],
                      ] as [MixPreset, string][]
                    ).map(([k, l]) => (
                      <button key={k} className="chip" onClick={() => setStems((ss) => (ss ? applyPreset(ss, k) : ss))}>
                        {l}
                      </button>
                    ))}
                  </div>
                  {stems.map((t) => {
                    const g = effectiveGain(t, stems);
                    return (
                      <div key={t.name} className={g > 0 ? 'mixrow' : 'mixrow off'}>
                        <span className="mlabel">{t.label}</span>
                        <button className={t.solo ? 'ms on solo' : 'ms'} onClick={() => setTrack(t.name, (x) => ({ ...x, solo: !x.solo }))} aria-pressed={t.solo}>
                          ソロ
                        </button>
                        <button className={t.mute ? 'ms on' : 'ms'} onClick={() => setTrack(t.name, (x) => ({ ...x, mute: !x.mute }))} aria-pressed={t.mute}>
                          消音
                        </button>
                        <input type="range" min={0} max={1.5} step={0.05} value={t.gain} onChange={(e) => setTrack(t.name, (x) => ({ ...x, gain: +e.target.value }))} aria-label={`${t.label}の音量`} />
                        <span className="tnum mval">{Math.round(g * 100)}%</span>
                      </div>
                    );
                  })}
                  <p className="muted small">「原曲」か「両方」で再生すると、この組み合わせで流れます。</p>
                </section>
  );

  const chordPane = (
    <>
      {busy && (
        <div className="progress" role="status">
          <div className="bar" style={{ width: `${Math.round(busy.ratio * 100)}%` }} />
          <span>{busy.label}</span>
        </div>
      )}
      {project.chords?.length ? (
        <>
          <ChordChart
            spans={project.chords}
            keyName={project.chordKey}
            bpm={project.bpm}
            offset={project.offset}
            beatsPerBar={beatsPerBar}
            time={time}
            playing={playing}
            instrument={instrumentOf(project)}
            strings={project.tuning.length}
            capo={project.capo}
            standardTuning={project.tuning.join() === '64,59,55,50,45,40' || instrumentOf(project) === 'bass'}
            onSeek={seek}
            onEdit={setChordEdit}
          />
          <div className="quick two" role="group" aria-label="練習のしかた">
            <button className={loopOn ? 'qbtn on' : 'qbtn'} onClick={() => setLoopOn(!loopOn)} aria-pressed={loopOn}>
              <span>🔁</span>くり返し
            </button>
            <button className={metroOn ? 'qbtn on' : 'qbtn'} onClick={() => setMetroOn(!metroOn)} aria-pressed={metroOn}>
              <span>♩</span>メトロノーム
            </button>
          </div>
          {mixerCard}
          <button className="linkrow" onClick={() => void makeChords()} disabled={!!busy || !audioUrl}>
            音源からコード譜を作り直す
          </button>
          <p className="muted small">小節線がずれているときは、⚙ の「テンポと小節線」で合わせてから作り直してください。</p>
        </>
      ) : (
        <div className="empty">
          <div className="emptyicon" aria-hidden>
            ♯
          </div>
          <p>コード譜はまだありません</p>
          <div className="col">
            <button className="primary" onClick={() => void makeChords()} disabled={!!busy || !audioUrl}>
              音源からコード譜を作る
            </button>
            {!audioUrl && (
              <button className="sub" onClick={() => goMake('load')}>
                先に音源を読み込む
              </button>
            )}
          </div>
          <p className="muted small">パートに分けた音源だと、歌とドラムを抜いて判断するので精度が上がります。</p>
        </div>
      )}
    </>
  );

  const emptyTab = (
    <div className="empty">
      <div className="emptyicon" aria-hidden>
        𝄞
      </div>
      <p>まだTAB譜がありません</p>
      <div className="col">
        <button className="primary" onClick={() => goMake(audioUrl ? 'analyze' : 'load')}>
          {audioUrl ? '音源を解析する' : '音源を読み込む'}
        </button>
        <button className="sub" onClick={() => setShowImport(true)}>
          TAB譜を読み込む
        </button>
      </div>
    </div>
  );

  const titleBar = (
    <div className="songbar">
      <input className="title" value={project.title} onChange={(e) => patch({ title: e.target.value })} aria-label="曲名" />
      <div className="chips">
        <span className="chip-s">{instrumentOf(project) === 'bass' ? `ベース${project.tuning.length}弦` : 'ギター'}</span>
        <span className="chip-s">♩{Math.round(project.bpm)}</span>
        <span className="chip-s">{project.timeSig.join('/')}</span>
        {project.capo > 0 && <span className="chip-s">カポ{project.capo}</span>}
        {project.audioName && <span className="chip-s">♪ 音源</span>}
      </div>
    </div>
  );

  return (
    <div className={'app' + (showDock ? ' withdock' : '') + (withAction ? ' withaction' : '')}>
      {/* ================= 上のバー ================= */}
      <header className="appbar">
        {tab === 'home' ? (
          <div className="brand">
            <svg viewBox="0 0 40 40" width="30" height="30" aria-hidden>
              <path d="M20 3c9 0 16 5 16 13 0 9-9 19-16 21C13 35 4 25 4 16 4 8 11 3 20 3z" fill="var(--pick)" />
              {[14, 19, 24].map((y) => (
                <line key={y} x1="11" x2="29" y1={y} y2={y} stroke="#fff" strokeWidth="1.6" />
              ))}
            </svg>
            <b>TAB Studio</b>
          </div>
        ) : tab === 'library' ? (
          <h1 className="pagetitle">ライブラリ</h1>
        ) : (
          titleBar
        )}
        <div className="appbar-r">
          <button className="iconbtn" onClick={() => setShowHelp(true)} aria-label="ヘルプ">
            ?
          </button>
          <button className="iconbtn" onClick={() => setShowSettings(true)} aria-label="設定">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
              <path
                fill="currentColor"
                d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zm8.94 4.5-.02-.29 1.83-1.43-1.75-3.03-2.17.72a7.6 7.6 0 0 0-1.86-1.08L16.5 5.6h-3.5l-.47 2.29c-.67.27-1.3.63-1.86 1.08l-2.17-.72-1.75 3.03 1.83 1.43a7.6 7.6 0 0 0 0 2.16l-1.83 1.43 1.75 3.03 2.17-.72c.56.45 1.19.81 1.86 1.08l.47 2.29h3.5l.47-2.29c.67-.27 1.3-.63 1.86-1.08l2.17.72 1.75-3.03-1.83-1.43c.04-.35.04-.71.02-1.07z"
                transform="translate(-2 -2) scale(1.08)"
              />
            </svg>
          </button>
        </div>
      </header>

      <input
        ref={fileRef}
        type="file"
        hidden
        accept="audio/*,video/*,.mp3,.m4a,.wav,.aac,.mov,.mp4,.m4v,.mid,.midi,.json,.zip,application/zip"
        multiple
        onChange={(e) => {
          const fs = e.target.files ? [...e.target.files] : [];
          if (fs.length) void onFiles(fs);
          e.target.value = '';
        }}
      />
      {audioUrl && (
        <audio
          ref={audioRef}
          src={audioUrl}
          preload="auto"
          onLoadedMetadata={(e) => {
            setDuration(e.currentTarget.duration);
            const r = pendingResume.current;
            if (r != null) {
              pendingResume.current = null;
              e.currentTarget.currentTime = r;
              startRef.current(r);
            }
          }}
        />
      )}

      {/* ================= ホーム ================= */}
      {tab === 'home' && (
        <main className="pane home">
          <p className="greet">今日は何を弾く？</p>
          <button className="hero" onClick={startNew}>
            <span className="heroplus">＋</span>
            <span className="ttext">
              <b>新しい曲を作る</b>
              <small>音源や動画から、AIがTAB譜を作ります</small>
            </span>
          </button>
          <button className="tile card" onClick={() => setShowImport(true)}>
            <span className="ticon">▤</span>
            <span className="ttext">
              <b>TAB譜を読み込む</b>
              <small>テキスト・Guitar Pro・MusicXML・写真/PDF</small>
            </span>
            <span className="chev">›</span>
          </button>
          {hasSong && (
            <section className="card cont">
              <span className="lbl">続きから</span>
              <b className="conttitle">{project.title}</b>
              <span className="muted small">
                {project.notes.length ? `${project.notes.length}音` : 'まだTAB譜なし'}
                {project.audioName ? '・音源あり' : ''}
              </span>
              <div className="row">
                <button className="sub grow" onClick={() => (project.notes.length ? goEdit() : goMake(audioUrl ? 'analyze' : 'load'))}>
                  編集する
                </button>
                <button className="primary grow" onClick={() => setTab('play')} disabled={!project.notes.length}>
                  ▶ 練習する
                </button>
              </div>
            </section>
          )}
          {library.filter((p) => p.id !== project.id).length > 0 && (
            <section className="recent">
              <div className="row between">
                <h2 className="sectitle">最近の曲</h2>
                <button className="linkbtn" onClick={() => setTab('library')}>
                  すべて見る ›
                </button>
              </div>
              <ul className="songlist">
                {library
                  .filter((p) => p.id !== project.id)
                  .slice(0, 3)
                  .map((p) => (
                    <li key={p.id}>
                      <button className="songrow" onClick={() => void openProject(p)}>
                        <span className="songicon" aria-hidden>
                          {instrumentOf(p) === 'bass' ? 'B' : 'G'}
                        </span>
                        <span className="ttext">
                          <b>{p.title}</b>
                          <small>
                            {p.notes.length}音・{dateStr(p.updatedAt)}
                          </small>
                        </span>
                        <span className="chev">›</span>
                      </button>
                    </li>
                  ))}
              </ul>
            </section>
          )}
          <button className="linkrow" onClick={() => setShowHelp(true)}>
            使い方を見る ›
          </button>
        </main>
      )}

      {/* ================= 制作 ================= */}
      {tab === 'make' && (
        <main className="pane">
          <ol className="stepseg" aria-label="制作の工程">
            {makeSteps.map((st, i) => (
              <li key={st.key}>
                <button className={step === st.key ? 'on' : st.done ? 'done' : ''} onClick={() => setStep(st.key)} aria-current={step === st.key ? 'step' : undefined}>
                  <span className="dot">{st.done && step !== st.key ? '✓' : i + 1}</span>
                  {st.label}
                </button>
              </li>
            ))}
          </ol>

          {/* ---- ① 読み込み ---- */}
          {step === 'load' && (
            <>
              {project.audioName && (
                <section className="card fileinfo">
                  <span className="ticon">♪</span>
                  <span className="ttext">
                    <b>{project.audioName}</b>
                    <small>{fmt(duration)}</small>
                  </span>
                  <button className="primary small" onClick={() => setStep('analyze')}>
                    解析へ ›
                  </button>
                </section>
              )}
              <h2 className="sectitle">音源を読み込む</h2>
              <div className="tiles card">
                <button className="tile" onClick={() => pickFile(ACCEPT_AUDIO)}>
                  <span className="ticon">♫</span>
                  <span className="ttext">
                    <b>音声ファイル</b>
                    <small>MP3・M4A・WAV など</small>
                  </span>
                  <span className="chev">›</span>
                </button>
                <button className="tile" onClick={() => pickFile(ACCEPT_VIDEO)}>
                  <span className="ticon">▶</span>
                  <span className="ttext">
                    <b>動画から読み込む</b>
                    <small>MOV・MP4 から音だけ取り出します</small>
                  </span>
                  <span className="chev">›</span>
                </button>
                <button className="tile" onClick={() => pickFile(ACCEPT_ZIP)}>
                  <span className="ticon">≡</span>
                  <span className="ttext">
                    <b>パート分けした音源</b>
                    <small>Colabで作ったZIP（解凍しなくてOK）</small>
                  </span>
                  <span className="chev">›</span>
                </button>
              </div>
              <h2 className="sectitle">TAB譜を持っているとき</h2>
              <button className="tile card" onClick={() => setShowImport(true)}>
                <span className="ticon">▤</span>
                <span className="ttext">
                  <b>TAB譜を読み込む</b>
                  <small>テキスト・Guitar Pro・MusicXML・写真/PDF</small>
                </span>
                <span className="chev">›</span>
              </button>
              <details className="card fold">
                <summary>歌やドラム入りの曲は、パートに分けると精度が上がります</summary>
                <p className="muted small">
                  Google Colab（無料）でボーカル・ドラム・ベース・ギター・ピアノ・その他に分けられます。ノートブックを保存して
                  <a href="https://colab.research.google.com/" target="_blank" rel="noreferrer">
                    {' '}
                    Colab{' '}
                  </a>
                  でアップロードし、上から順に ▶ を押すと <code>曲名_stems.zip</code> ができます。
                </p>
                <button className="sub" onClick={() => void saveNotebook()}>
                  Colabのノートブックを保存
                </button>
              </details>
            </>
          )}

          {/* ---- ② 解析 ---- */}
          {step === 'analyze' && (
            <>
              {!audioUrl ? (
                <div className="empty">
                  <p>先に音源を読み込んでください</p>
                  <button className="primary" onClick={() => setStep('load')}>
                    音源を読み込む
                  </button>
                </div>
              ) : (
                <>
                  <section className="card">
                    <div className="row between">
                      <h3 className="ctitle">解析する範囲</h3>
                      <span className="muted small tnum">
                        {project.range ? `${fmt(range.start)} 〜 ${fmt(range.end)}` : `全体（${fmt(duration)}）`}
                      </span>
                    </div>
                    <div className="seekwrap">
                      <div className="rangeband" style={{ left: `${(range.start / (duration || 1)) * 100}%`, width: `${((range.end - range.start) / (duration || 1)) * 100}%` }} />
                      <input type="range" min={0} max={duration || 0} step={0.01} value={Math.min(time, duration || 0)} onChange={(e) => seek(+e.target.value)} aria-label="再生位置" />
                    </div>
                    <div className="row wrap">
                      <button className="chip" onClick={() => setRange({ start: time, end: range.end })}>
                        ここから
                      </button>
                      <button className="chip" onClick={() => setRange({ start: range.start, end: time })}>
                        ここまで
                      </button>
                      <button className="chip ghost" onClick={() => patch({ range: undefined })} disabled={!project.range}>
                        全体にもどす
                      </button>
                    </div>
                    <p className="muted small">「原曲」で再生しながら、頭と終わりで押します。</p>
                  </section>

                  {stems && (
                    <section className="card">
                      <h3 className="ctitle">譜面にするパート</h3>
                      <div className="row wrap">
                        {[{ name: 'mix', label: '全部の音' }, ...stems.filter((t) => t.name !== 'drums')].map((t) => (
                          <button key={t.name} className={analyzePart === t.name ? 'chip on' : 'chip'} onClick={() => setAnalyzePart(t.name)}>
                            {t.label}
                          </button>
                        ))}
                      </div>
                      {analyzePart === 'bass' && <p className="muted small">ベース用のTAB譜（4弦）にします。</p>}
                      {(analyzePart === 'vocals' || analyzePart === 'piano') && <p className="muted small">メロディをギターで弾ける場所に置きます。</p>}
                    </section>
                  )}

                  <section className="card">
                    <h3 className="ctitle">音の拾いやすさ</h3>
                    <input className="wide" type="range" min={0.25} max={0.8} step={0.05} value={1.05 - sens} onChange={(e) => setSens(+(1.05 - +e.target.value).toFixed(2))} aria-label="音の拾いやすさ" />
                    <div className="ends">
                      <span>少なめ（確かな音だけ）</span>
                      <span>多め（小さな音も）</span>
                    </div>
                    <button className="foldbtn" onClick={() => setDetailOpen(!detailOpen)} aria-expanded={detailOpen}>
                      詳しい設定 {detailOpen ? '⌃' : '⌄'}
                      {!detailOpen && <span className="muted small">（単音モード{mono ? 'オン' : 'オフ'}・短い音 {minMs}ms）</span>}
                    </button>
                    {detailOpen && (
                      <div className="details">
                        <label className="slider">
                          <span>
                            短すぎる音を消す <b>{minMs}ms</b>
                          </span>
                          <input type="range" min={20} max={200} step={10} value={minMs} onChange={(e) => setMinMs(+e.target.value)} />
                        </label>
                        <div className="monorow">
                          <label className="toggle">
                            <input type="checkbox" checked={mono} onChange={(e) => setMonoPref(e.target.checked)} />
                            <span>
                              <b>単音モード</b>（同時に鳴る音を1つだけにする）
                            </span>
                          </label>
                          <p className="muted small">
                            {monoPref === null ? (monoAuto ? 'ベースなので自動でオンにしています。' : 'ベース・メロディ向け。ベースのときは自動でオンになります。') : 'ベースのときは自動でオン、それ以外はオフが目安です。'}
                            {monoPref !== null && (
                              <button className="linkbtn" onClick={() => setMonoPref(null)}>
                                自動にもどす
                              </button>
                            )}
                          </p>
                          {mono && !rawRef.current && project.notes.length > 0 && !busy && (
                            <button className="sub small" onClick={() => applyMonoToCurrent()}>
                              今のTAB譜を単音にする
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </section>
                  {rawRef.current && (rawRef.current.sens !== sens || rawRef.current.minMs !== minMs || rawRef.current.mono !== mono) && !busy && (
                    <button className="rebuild" onClick={() => void rebuild()}>
                      この設定で作り直す（すぐ終わります）
                    </button>
                  )}
                  {busy && (
                    <div className="progress" role="status">
                      <div className="bar" style={{ width: `${Math.round(busy.ratio * 100)}%` }} />
                      <span>{busy.label}</span>
                    </div>
                  )}
                  <button className="tile card" onClick={() => void makeChords()} disabled={!!busy}>
                    <span className="ticon">♯</span>
                    <span className="ttext">
                      <b>コード譜を作る</b>
                      <small>{project.chords?.length ? 'もう一度作る（今のコード譜を置きかえます）' : '小節ごとのコード進行と押さえ方を出します'}</small>
                    </span>
                    <span className="chev">›</span>
                  </button>
                  {project.notes.length > 0 && !busy && (
                    <button className="linkrow" onClick={goEdit}>
                      今のTAB譜を見る（{project.notes.length}音） ›
                    </button>
                  )}
                </>
              )}
            </>
          )}

          {/* ---- ③ 編集 ---- */}
          {step === 'edit' && (
            <>
              <div className="toolbar" role="toolbar" aria-label="編集">
                <button className="tb" onClick={undo} disabled={!past.length} aria-label="戻す">
                  ↶
                </button>
                <button className="tb" onClick={redo} disabled={!future.length} aria-label="やり直す">
                  ↷
                </button>
                <button
                  className={addMode ? 'tb on' : 'tb'}
                  onClick={() => {
                    setAddMode(!addMode);
                    setSelMode(false);
                    setSelRange(null);
                  }}
                  aria-pressed={addMode}
                >
                  {addMode ? '弦をタップ' : '＋ 音'}
                </button>
                <button
                  className={selMode ? 'tb on' : 'tb'}
                  onClick={() => {
                    setSelMode(!selMode);
                    setAddMode(false);
                    setSelectedId(null);
                    if (selMode) setSelRange(null);
                  }}
                  aria-pressed={selMode}
                >
                  {selMode ? 'なぞる' : '範囲'}
                </button>
                {doubtfulNotes.length > 0 && (
                  <button className="tb doubt" onClick={gotoDoubtful}>
                    要確認 {doubtfulNotes.length}
                  </button>
                )}
                <span className="grow" />
                <button className={moreOpen ? 'tb on' : 'tb'} onClick={() => setMoreOpen(!moreOpen)} aria-label="その他の操作" aria-expanded={moreOpen}>
                  ⋯
                </button>
              </div>
              {moreOpen && (
                <div className="menu" role="menu">
                  <div className="menurow">
                    <span>表示の大きさ</span>
                    <div className="row">
                      <button className="sub small" onClick={() => setPxPerSec((z) => Math.max(30, z / 1.4))}>
                        縮小
                      </button>
                      <button className="sub small" onClick={() => setPxPerSec((z) => Math.min(600, z * 1.4))}>
                        拡大
                      </button>
                    </div>
                  </div>
                  <button
                    className="menuitem"
                    onClick={() => {
                      reassignAll();
                      setMoreOpen(false);
                    }}
                    disabled={!project.notes.length}
                  >
                    弦・フレットを決め直す
                  </button>
                  <button
                    className="menuitem"
                    onClick={() => {
                      autoTempo();
                      setMoreOpen(false);
                    }}
                    disabled={project.notes.length < 8}
                  >
                    テンポと小節線を自動で合わせる
                  </button>
                  <button
                    className="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      void alignToAudio();
                    }}
                    disabled={project.notes.length < 4 || !audioUrl}
                  >
                    TAB譜を音源に合わせる（読み込んだTAB譜用）
                  </button>
                  <label className="menuitem check">
                    <input type="checkbox" checked={showBoard} onChange={(e) => setShowBoard(e.target.checked)} /> 指板図を出す
                  </label>
                  <label className="menuitem check">
                    <input type="checkbox" checked={showChords} onChange={(e) => setShowChords(e.target.checked)} /> コード名を出す
                  </label>
                  <button
                    className="menuitem"
                    onClick={() => {
                      setStep('analyze');
                      setMoreOpen(false);
                    }}
                    disabled={!audioUrl}
                  >
                    解析をやり直す
                  </button>
                </div>
              )}
              {importNote && importBox}
              {tabView('edit')}
              {!project.notes.length ? (
                emptyTab
              ) : (
                !selected &&
                !selRange && (
                  <p className="hint muted small">
                    数字をタップで直す・つまみを動かすとそこから再生。<span className="legend blue">青</span>＝手で直した音、<span className="legend red">赤枠</span>＝要確認
                  </p>
                )
              )}
              {fretboard}
            </>
          )}
        </main>
      )}

      {/* ================= 練習 ================= */}
      {tab === 'play' && (
        <main className="pane">
          <div className="seg viewseg" role="group" aria-label="表示">
            <button className={playView === 'tab' ? 'on' : ''} onClick={() => setPlayView('tab')}>
              TAB譜
            </button>
            <button className={playView === 'chord' ? 'on' : ''} onClick={() => setPlayView('chord')}>
              コード譜
            </button>
          </div>
          {playView === 'chord' ? (
            chordPane
          ) : (
            <>
          {importNote && importBox}
          {tabView('play')}
          {!project.notes.length ? (
            emptyTab
          ) : (
            <>
              <div className="quick" role="group" aria-label="練習のしかた">
                <button className={loopOn ? 'qbtn on' : 'qbtn'} onClick={() => setLoopOn(!loopOn)} aria-pressed={loopOn}>
                  <span>🔁</span>くり返し
                </button>
                <button className={metroOn ? 'qbtn on' : 'qbtn'} onClick={() => setMetroOn(!metroOn)} aria-pressed={metroOn}>
                  <span>♩</span>メトロノーム
                </button>
                <button className={hideAhead ? 'qbtn on' : 'qbtn'} onClick={() => setHideAhead(!hideAhead)} aria-pressed={hideAhead}>
                  <span>?</span>隠して弾く
                </button>
                <button className={showBoard ? 'qbtn on' : 'qbtn'} onClick={() => setShowBoard(!showBoard)} aria-pressed={showBoard}>
                  <span>▦</span>指板
                </button>
              </div>

              {loopOn && (
                <section className="card practice">
                  <div className="loopbox">
                    <div className="barpick">
                      <span className="lbl">はじめ</span>
                      <div className="stepper2">
                        <button onClick={() => setLoopBars((b) => ({ from: Math.max(1, b.from - 1), to: b.to }))}>−</button>
                        <b>{loopBars.from}小節</b>
                        <button onClick={() => setLoopBars((b) => ({ from: Math.min(lastBar, b.from + 1), to: Math.max(b.to, b.from + 1) }))}>＋</button>
                      </div>
                    </div>
                    <div className="barpick">
                      <span className="lbl">おわり</span>
                      <div className="stepper2">
                        <button onClick={() => setLoopBars((b) => ({ from: b.from, to: Math.max(b.from, b.to - 1) }))}>−</button>
                        <b>{loopBars.to}小節</b>
                        <button onClick={() => setLoopBars((b) => ({ from: b.from, to: Math.min(lastBar, b.to + 1) }))}>＋</button>
                      </div>
                    </div>
                  </div>
                  <div className="row wrap">
                    <button
                      className="sub small"
                      onClick={() => {
                        const b = barAt(time);
                        setLoopBars({ from: b, to: Math.min(lastBar, b + 1) });
                      }}
                    >
                      今いる小節から2小節
                    </button>
                    <label className="check">
                      <input type="checkbox" checked={stepUp} onChange={(e) => setStepUp(e.target.checked)} /> 段階練習（50→75→100%）
                    </label>
                  </div>
                </section>
              )}

              {fretboard}

              {mixerCard}

              <section className="card">
                <button className="foldbtn" onClick={() => setPracticeMore(!practiceMore)} aria-expanded={practiceMore}>
                  練習の詳しい設定 {practiceMore ? '⌃' : '⌄'}
                </button>
                {practiceMore && (
                  <div className="optlist">
                    <label className={metroOn ? 'check' : 'check off'}>
                      <input type="checkbox" checked={countIn} disabled={!metroOn} onChange={(e) => setCountIn(e.target.checked)} /> 始める前に1小節カウントする
                    </label>
                    <label className="volrow">
                      <span className="lbl">クリックの大きさ</span>
                      <input type="range" min={0.2} max={2} step={0.1} value={metroVol} onChange={(e) => setMetroVol(+e.target.value)} disabled={!metroOn} />
                    </label>
                    <label className="check">
                      <input type="checkbox" checked={showChords} onChange={(e) => setShowChords(e.target.checked)} /> コード名を出す
                    </label>
                    <div className="row">
                      <button className="sub small" onClick={() => setPxPerSec((z) => Math.max(30, z / 1.4))}>
                        譜面を縮小
                      </button>
                      <button className="sub small" onClick={() => setPxPerSec((z) => Math.min(600, z * 1.4))}>
                        拡大
                      </button>
                    </div>
                  </div>
                )}
              </section>
              <button className="tile card" onClick={() => setShowTuner(true)}>
                <span className="ticon">◎</span>
                <span className="ttext">
                  <b>チューナー</b>
                  <small>マイクで音を聴いて合わせます</small>
                </span>
                <span className="chev">›</span>
              </button>
            </>
          )}
            </>
          )}
        </main>
      )}

      {/* ================= ライブラリ ================= */}
      {tab === 'library' && (
        <main className="pane">
          <div className="row">
            <button className="primary grow" onClick={startNew}>
              ＋ 新しい曲
            </button>
            <button className="sub grow" onClick={() => setShowImport(true)}>
              TAB譜を読み込む
            </button>
          </div>
          <h2 className="sectitle">保存した曲</h2>
          {library.length === 0 && <p className="muted">まだありません。編集すると自動でこの端末に保存されます。</p>}
          <ul className="songlist card">
            {library.map((p) => (
              <li key={p.id} className={p.id === project.id ? 'cur' : ''}>
                <button className="songrow" onClick={() => (p.id === project.id ? (p.notes.length ? goEdit() : goMake('load')) : void openProject(p))}>
                  <span className="songicon" aria-hidden>
                    {instrumentOf(p) === 'bass' ? 'B' : 'G'}
                  </span>
                  <span className="ttext">
                    <b>{p.title}</b>
                    <small>
                      {p.id === project.id ? '開いている曲・' : ''}
                      {p.notes.length}音{p.audioName ? '・音源あり' : ''}・{dateStr(p.updatedAt)}
                    </small>
                  </span>
                </button>
                {p.id !== project.id &&
                  (confirmDel === p.id ? (
                    <button
                      className="danger small"
                      onClick={async () => {
                        await deleteProject(p.id);
                        setConfirmDel(null);
                        void refreshLibrary();
                      }}
                    >
                      消す
                    </button>
                  ) : (
                    <button className="iconbtn" onClick={() => setConfirmDel(p.id)} aria-label={`${p.title}を削除`}>
                      🗑
                    </button>
                  ))}
              </li>
            ))}
          </ul>

          <h2 className="sectitle">「{project.title}」を書き出す</h2>
          <section className="card exports">
            <div className="exgroup">
              <span className="lbl">楽譜</span>
              <div className="row wrap">
                <button className="sub" onClick={() => void doExport('pdf')} disabled={!project.notes.length}>
                  PDF
                </button>
                <button className="sub" onClick={() => void doExport('xml')} disabled={!project.notes.length}>
                  MusicXML
                </button>
                <button className="ghost" onClick={() => void copyXml()} disabled={!project.notes.length}>
                  MusicXMLをコピー
                </button>
              </div>
            </div>
            <div className="exgroup">
              <span className="lbl">音声</span>
              <div className="row wrap">
                <button className="sub" onClick={() => void saveAudioOnly()} disabled={!audioBlobRef.current}>
                  {stems ? '今の音量で混ぜた音' : '音声'}
                </button>
                {stems && (
                  <button className="sub" onClick={() => void saveAllStems()}>
                    パートを全部（ZIP）
                  </button>
                )}
              </div>
              {stems && (
                <div className="row wrap">
                  {stems.map((t) => (
                    <button key={t.name} className="ghost small" onClick={() => void saveStem(t)}>
                      {t.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="exgroup">
              <span className="lbl">作業ファイル（別の端末に移す）</span>
              <div className="row wrap">
                <button className="sub" onClick={() => void doExport('json')}>
                  保存（.json）
                </button>
                <button className="ghost" onClick={() => pickFile('.json,.tabstudio,.mid,.midi,application/json')}>
                  作業ファイル・MIDIを開く
                </button>
              </div>
            </div>
          </section>
          <p className="muted small">曲はこの端末（このブラウザ）に自動で保存されます。</p>
        </main>
      )}

      {/* ================= 範囲をまとめて直すパネル ================= */}
      {selRange && editing && (
        <div className="editsheet" role="dialog" aria-label="選んだ範囲を直す">
          <div className="row between">
            <div>
              <b className="big">
                {barAt(selRange.start + 1e-3)}〜{Math.max(barAt(selRange.start + 1e-3), barAt(selRange.end - 1e-3))}小節目
              </b>
              <span className="muted small"> {selCount}音</span>
            </div>
            <button className="iconbtn" onClick={() => setSelRange(null)} aria-label="選ぶのをやめる">
              ✕
            </button>
          </div>
          <div className="row wrap rangeacts">
            <button className="ok small" onClick={loopSelection}>
              この範囲をくり返す
            </button>
            <button className="sub small" onClick={reassignRange} disabled={!selCount}>
              弦・フレットを決め直す
            </button>
          </div>
          <div className="grp timing">
            <span className="lbl">まとめてずらす（和音もいっしょに）</span>
            <div className="tstep">
              <button onClick={() => shiftRange(-beat / 4)} disabled={!selCount} aria-label="まとめて1/4拍早く">
                ◀◀
              </button>
              <button onClick={() => shiftRange(-beat / 16)} disabled={!selCount} aria-label="まとめて少し早く">
                ◀ 少し
              </button>
              <button className="snap" onClick={snapRange} disabled={!selCount}>
                拍に合わせる
              </button>
              <button onClick={() => shiftRange(beat / 16)} disabled={!selCount} aria-label="まとめて少し遅く">
                少し ▶
              </button>
              <button onClick={() => shiftRange(beat / 4)} disabled={!selCount} aria-label="まとめて1/4拍遅く">
                ▶▶
              </button>
            </div>
          </div>
          <div className="row foot2">
            <span className="muted small">なぞり直すと範囲を変えられます</span>
            <span className="grow" />
            <button className="danger small" onClick={deleteRange} disabled={!selCount}>
              {selCount}音を消す
            </button>
          </div>
        </div>
      )}

      {/* ================= 下から出る編集パネル ================= */}
      {selected && !selRange && editing && (
        <div className="editsheet" role="dialog" aria-label="音を直す">
          <div className="row between">
            <div>
              <b className="big">
                {selected.string}弦 {selected.fret}フレット
              </b>
              <span className="muted small">
                {' '}
                {pitchName(selected.pitch)}・{barAt(selected.start)}小節目{isDoubtful(selected) ? '・要確認' : ''}
              </span>
            </div>
            <button className="iconbtn" onClick={() => setSelectedId(null)} aria-label="閉じる">
              ✕
            </button>
          </div>
          {alternatives.length > 0 && (
            <div className="row wrap alts">
              <span className="lbl">同じ音の別の場所</span>
              {alternatives.map((c) => (
                <button key={c.string + '-' + c.fret} className="chip" onClick={() => editSel((n) => ({ ...n, string: c.string, fret: c.fret }))}>
                  {c.string}弦 {c.fret}f
                </button>
              ))}
            </div>
          )}
          <div className="ed-row">
            <div className="grp">
              <span className="lbl">フレット</span>
              <div className="stepper">
                <button onClick={() => setFret(Math.max(0, selected.fret - 1))} aria-label="フレットを下げる">
                  −
                </button>
                <input type="number" inputMode="numeric" min={0} max={maxFret} value={selected.fret} onChange={(e) => setFret(Math.max(0, Math.min(maxFret, Math.round(+e.target.value || 0))))} aria-label="フレット" />
                <button onClick={() => setFret(Math.min(maxFret, selected.fret + 1))} aria-label="フレットを上げる">
                  ＋
                </button>
              </div>
            </div>
            <div className="grp">
              <span className="lbl">弦</span>
              <div className="strings">
                {project.tuning
                  .map((_, i) => i + 1)
                  .map((s) => (
                    <button key={s} className={s === selected.string ? 'on' : ''} onClick={() => setString(s)} aria-label={`${s}弦`}>
                      {s}
                    </button>
                  ))}
              </div>
            </div>
          </div>
          <div className="grp timing">
            <div className="row between">
              <span className="lbl">タイミング</span>
              <span className="tnum small">
                {fmt2(selected.start)}・マスから{gridDev(selected.start) >= 0 ? '+' : '−'}
                {Math.round(Math.abs(gridDev(selected.start)) * 1000)}ms
              </span>
            </div>
            <div className="tstep">
              <button onClick={() => shift(-beat / 4)} aria-label="1/4拍早く">
                ◀◀
              </button>
              <button onClick={() => shift(-beat / 16)} aria-label="少し早く">
                ◀ 少し
              </button>
              <button className="snap" onClick={snapSel}>
                拍に合わせる
              </button>
              <button onClick={() => shift(beat / 16)} aria-label="少し遅く">
                少し ▶
              </button>
              <button onClick={() => shift(beat / 4)} aria-label="1/4拍遅く">
                ▶▶
              </button>
            </div>
            <input
              className="fine"
              type="range"
              min={-beat / 4}
              max={beat / 4}
              step={0.005}
              value={Math.max(-beat / 4, Math.min(beat / 4, selected.start - (fineRef.current?.base ?? selected.start)))}
              onChange={(e) => fineMove(+e.target.value)}
              onPointerUp={fineEnd}
              onTouchEnd={fineEnd}
              onKeyUp={fineEnd}
              aria-label="タイミングの微調整（指でなめらかに動かす）"
            />
          </div>
          <div className="row foot2">
            <span className="lbl">長さ</span>
            <button className="sub small" onClick={() => stretch(-beat / 4)}>
              短く
            </button>
            <button className="sub small" onClick={() => stretch(beat / 4)}>
              長く
            </button>
            <span className="grow" />
            {isDoubtful(selected) && (
              <button className="ok small" onClick={() => editSel((n) => ({ ...n }))}>
                ✓ OK
              </button>
            )}
            <button className="danger small" onClick={() => editSel(() => null)}>
              消す
            </button>
          </div>
        </div>
      )}

      {/* ================= 下に固定：解析ボタン・再生バー・タブ ================= */}
      <div className="dock">
        {tab === 'make' && step === 'analyze' && audioUrl && (
          <div className="actionbar">
            {busy && abortRef.current ? (
              <button className="sub grow" onClick={() => abortRef.current?.abort()}>
                中止
              </button>
            ) : (
              <>
                <button className="primary grow2" disabled={!!busy} onClick={() => void analyze()}>
                  {project.range ? '範囲を解析する' : '解析する'}
                </button>
                <button className="sub grow" disabled={!!busy} onClick={() => void analyze(true)}>
                  曲全体
                </button>
              </>
            )}
          </div>
        )}
        {showDock && (
          <div className="transport">
            <button className="startbtn" onClick={playFromStart} aria-label="最初から再生">
              <span>⏮</span>
            </button>
            <button className={playing ? 'play on' : 'play'} onClick={togglePlay} aria-label={playing ? '止める' : '再生'}>
              {playing ? '❚❚' : '▶'}
            </button>
            <div className="tinfo">
              <span className="tnum">{fmt(time)}</span>
              <span className="tnum sub">
                {barAt(time)}小節目{loopOn ? `・🔁${loopBars.from}–${loopBars.to}` : ''}
                {loopOn && stepUp ? `・${lap + 1}周目 ${Math.round(speedForLap(lap) * 100)}%` : ''}
              </span>
            </div>
            <div className="seg" role="group" aria-label="聴き方">
              {(['tab', 'audio', 'both'] as Listen[]).map((m) => (
                <button key={m} className={listen === m ? 'on' : ''} onClick={() => setListen(m)} disabled={m !== 'tab' && !audioUrl}>
                  {m === 'tab' ? 'TAB' : m === 'audio' ? '原曲' : '両方'}
                </button>
              ))}
            </div>
            <button
              className="speedbtn"
              onClick={() => setSpeed((v) => (v === 1 ? 0.5 : v === 0.5 ? 0.75 : 1))}
              disabled={loopOn && stepUp}
              aria-label="速さ（押すたびに 50% → 75% → 100%）"
            >
              <small>速さ</small>
              {Math.round((loopOn && stepUp ? speedForLap(lap) : speed) * 100)}%
            </button>
          </div>
        )}
        <nav className="tabs" aria-label="画面切り替え">
          {(
            [
              ['home', 'ホーム', 'M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z'],
              ['make', '制作', 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4'],
              ['play', '練習', 'M8 5v14l11-7z'],
              ['library', 'ライブラリ', 'M4 4h4v16H4zM10 4h4v16h-4zM16 5l3.8-1 3 15.5-3.8 1z'],
            ] as [MainTab, string, string][]
          ).map(([k, label, d]) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => (k === 'make' ? setTab('make') : setTab(k))} aria-current={tab === k ? 'page' : undefined}>
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden>
                <path d={d} fill={k === 'play' || k === 'home' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={k === 'play' || k === 'home' ? 0 : 1.8} strokeLinejoin="round" />
              </svg>
              <span>{label}</span>
            </button>
          ))}
        </nav>
      </div>

      {/* ================= 設定（右上の歯車） ================= */}
      {showSettings && (
        <div className="modal" role="dialog" aria-label="設定">
          <div className="sheet tall">
            <div className="sheethead">
              <h2>設定</h2>
              <button className="iconbtn" onClick={() => setShowSettings(false)} aria-label="閉じる">
                ✕
              </button>
            </div>
            <h3 className="sectitle">TABの音</h3>
            <section className="card">
              <div className="seg instseg" role="group" aria-label="TABの音">
                {(['bright', 'soft'] as const).map((k) => (
                  <button
                    key={k}
                    className={tone === k ? 'on' : ''}
                    onClick={() => {
                      setPluckTone(k);
                      setTone(k);
                      const base = instrumentOf(project) === 'bass' ? [33, 40, 45, 40] : [52, 57, 64, 59];
                      base.forEach((p, i) => pluck(p, i * 0.28, 0.5, 0.75));
                      prewarmPlucks(project.notes.map((n) => n.pitch));
                    }}
                  >
                    {k === 'bright' ? 'ジャキジャキ' : 'やわらかい'}
                  </button>
                ))}
              </div>
              <p className="hint">押すと試しに鳴ります。ジャキジャキ＝前からの明るい音、やわらかい＝丸くこもった音。</p>
            </section>

            <h3 className="sectitle">楽器とチューニング</h3>
            <section className="card">
              <div className="seg instseg" role="group" aria-label="楽器">
                {(['guitar', 'bass'] as Instrument[]).map((k) => (
                  <button
                    key={k}
                    className={instrumentOf(project) === k ? 'on' : ''}
                    onClick={() => {
                      switchInstrument(k);
                      setMsg(k === 'bass' ? 'ベースにしました。今の音もベース用にするときは「弦・フレットを決め直す」を押してください' : 'ギターにしました');
                    }}
                  >
                    {k === 'guitar' ? 'ギター' : 'ベース'}
                  </button>
                ))}
              </div>
              <label className="field">
                <span>チューニング</span>
                <select value={tuningPresets.findIndex((t) => t.tuning.join() === project.tuning.join())} onChange={(e) => patch({ tuning: tuningPresets[+e.target.value].tuning.slice() })}>
                  {tuningPresets.findIndex((t) => t.tuning.join() === project.tuning.join()) < 0 && <option value={-1}>読み込んだチューニング</option>}
                  {tuningPresets.map((t, i) => (
                    <option key={i} value={i}>
                      {t.name}
                    </option>
                  ))}
                </select>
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
              <button className="sub wide" onClick={reassignAll} disabled={!project.notes.length}>
                弦・フレットを決め直す
              </button>
            </section>

            <h3 className="sectitle">テンポと小節線</h3>
            <section className="card">
              <div className="grid2">
                <label className="field">
                  <span>テンポ（BPM）</span>
                  <input type="number" inputMode="decimal" min={30} max={300} step="any" value={Math.round(project.bpm * 100) / 100} onChange={(e) => patch({ bpm: Math.max(30, Math.min(300, +e.target.value || 120)) })} />
                </label>
                <label className="field">
                  <span>拍子</span>
                  <select value={project.timeSig.join('/')} onChange={(e) => patch({ timeSig: e.target.value.split('/').map(Number) as [number, number] })}>
                    {['4/4', '3/4', '6/8', '2/4', '12/8'].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="field">
                <span>1小節目の頭（{fmt2(project.offset)}）</span>
                <div className="row wrap">
                  <button className="sub small" onClick={() => patch({ offset: time })}>
                    今の再生位置にする
                  </button>
                  <button className="sub small" onClick={() => patch({ offset: Math.max(0, project.offset - beatLen) })}>
                    ◀ 1拍
                  </button>
                  <button className="sub small" onClick={() => patch({ offset: project.offset + beatLen })}>
                    1拍 ▶
                  </button>
                </div>
              </div>
              <div className="row wrap">
                <button className="sub" onClick={autoTempo} disabled={project.notes.length < 8}>
                  自動で合わせる
                </button>
                <button
                  className="sub"
                  onClick={() => {
                    setShowSettings(false);
                    void alignToAudio();
                  }}
                  disabled={project.notes.length < 4 || !audioUrl}
                >
                  TAB譜を音源に合わせる
                </button>
                <button className="ghost small" onClick={() => void estimate()} disabled={!project.notes.length}>
                  テンポだけ推定
                </button>
                {altBpm && (
                  <button
                    className="ghost small"
                    onClick={() => {
                      patch({ bpm: altBpm });
                      setAltBpm(null);
                    }}
                  >
                    候補 {altBpm.toFixed(1)} にする
                  </button>
                )}
              </div>
            </section>

            <h3 className="sectitle">表示</h3>
            <section className="card">
              <div className="seg instseg" role="group" aria-label="明るさ">
                <button className={!dark ? 'on' : ''} onClick={() => setDark(false)}>
                  ☀ ライト
                </button>
                <button className={dark ? 'on' : ''} onClick={() => setDark(true)}>
                  ☾ ダーク
                </button>
              </div>
            </section>

            <h3 className="sectitle">その他</h3>
            <section className="card tiles">
              <button className="tile" onClick={() => setShowTuner(true)}>
                <span className="ticon">◎</span>
                <span className="ttext">
                  <b>チューナー</b>
                </span>
                <span className="chev">›</span>
              </button>
              <button
                className="tile"
                onClick={() => {
                  setShowSettings(false);
                  setShowHelp(true);
                }}
              >
                <span className="ticon">?</span>
                <span className="ttext">
                  <b>ヘルプ</b>
                </span>
                <span className="chev">›</span>
              </button>
            </section>
          </div>
        </div>
      )}

      {showTuner && (
        <div className="modal" role="dialog" aria-label="チューナー">
          <div className="sheet tall">
            <div className="sheethead">
              <h2>チューナー</h2>
              <button className="iconbtn" onClick={() => setShowTuner(false)} aria-label="閉じる">
                ✕
              </button>
            </div>
            <Tuner tuning={project.tuning.map((m) => m + project.capo)} />
          </div>
        </div>
      )}

      {showHelp && (
        <HelpPage
          onClose={() => setShowHelp(false)}
          onReplayGuide={() => {
            setShowHelp(false);
            setOnboard(true);
          }}
          extra={
            <button className="sub" onClick={() => void saveNotebook()}>
              Colabのノートブックを保存
            </button>
          }
        />
      )}

      {showImport && <ImportSheet onClose={() => setShowImport(false)} onScore={onImported} onMidi={(f) => { setShowImport(false); void onFile(f); }} />}

      {importChoice && (
        <div className="modal" role="dialog" aria-label="パートを選ぶ">
          <div className="sheet">
            <h2>どのパートを使いますか？</h2>
            <ul className="songlist">
              {importChoice.score.tracks.map((t, i) =>
                t.isDrum || !t.notes.length ? null : (
                  <li key={i}>
                    <button className="songrow" onClick={() => applyImported(importChoice.score, i, importChoice.name)}>
                      <span className="songicon" aria-hidden>
                        {t.instrument === 'bass' ? 'B' : 'G'}
                      </span>
                      <span className="ttext">
                        <b>{t.name}</b>
                        <small>
                          {t.notes.length}音・{t.instrument === 'bass' ? `ベース${t.tuning.length}弦` : `${t.tuning.length}弦`}
                        </small>
                      </span>
                    </button>
                  </li>
                ),
              )}
            </ul>
            <button className="ghost wide" onClick={() => setImportChoice(null)}>
              やめる
            </button>
          </div>
        </div>
      )}

      {midiChoice && (
        <div className="modal" role="dialog" aria-label="トラックを選ぶ">
          <div className="sheet">
            <h2>どのトラックを使いますか？</h2>
            <ul className="songlist">
              {midiChoice.tracks.map((t, i) => (
                <li key={i}>
                  <button className="songrow" onClick={() => applyMidi(midiChoice.bpm, midiChoice.timeSig, t.notes, t.name || 'MIDI')}>
                    <span className="ttext">
                      <b>{t.name || `トラック${i + 1}`}</b>
                      <small>{t.notes.length}音</small>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <button className="ghost wide" onClick={() => setMidiChoice(null)}>
              やめる
            </button>
          </div>
        </div>
      )}

      {chordEdit !== null && project.chords?.[chordEdit] && (
        <ChordEditSheet
          span={project.chords[chordEdit]}
          onPick={(name) => setChordAt(chordEdit, name)}
          onDelete={() => setChordAt(chordEdit, null)}
          onClose={() => setChordEdit(null)}
          onPlay={() => {
            seek(project.chords![chordEdit].start);
          }}
        />
      )}

      {onboard && <Onboarding onDone={finishOnboarding} />}

      {msg && (
        <div className="toast" role="status" onClick={() => setMsg('')}>
          {msg}
        </div>
      )}
    </div>
  );
}

/** コードを直すシート：候補・ルート・種類から選ぶ */
function ChordEditSheet({ span, onPick, onDelete, onClose, onPlay }: { span: ChordChartSpan; onPick: (name: string) => void; onDelete: () => void; onClose: () => void; onPlay: () => void }) {
  const cur = span.chord ?? parseChordName(span.name);
  const [root, setRoot] = useState<number>(cur?.root ?? 0);
  const [q, setQ] = useState<string>(cur?.q ?? '');
  const flats = /b/.test(span.name.slice(1, 2)) || [span.name, ...span.alts].some((n) => /^[A-G]b/.test(n));
  const NAMES = flats ? ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] : ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
  const picked = chordLabel({ root, q }, flats ? 'flat' : 'mixed');
  return (
    <div className="modal" role="dialog" aria-label="コードを直す">
      <div className="sheet">
        <div className="sheethead">
          <h2>コードを直す</h2>
          <button className="iconbtn" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </div>
        <div className="row between">
          <span>
            今：<b className="big">{span.name}</b>
            {span.conf < 0.3 && span.name !== 'N.C.' && <span className="muted small">（自信なし）</span>}
          </span>
          <button className="sub small" onClick={onPlay}>
            ▶ ここから聴く
          </button>
        </div>
        {span.alts.length > 0 && (
          <>
            <span className="lbl">ほかの候補</span>
            <div className="row wrap">
              {span.alts.map((a) => (
                <button key={a} className="chip" onClick={() => onPick(a)}>
                  {a}
                </button>
              ))}
            </div>
          </>
        )}
        <span className="lbl">自分で選ぶ</span>
        <div className="rootgrid">
          {NAMES.map((n, i) => (
            <button key={n} className={root === i ? 'on' : ''} onClick={() => setRoot(i)}>
              {n}
            </button>
          ))}
        </div>
        <div className="row wrap">
          {QUALITIES.map((x) => (
            <button key={x.q} className={q === x.q ? 'chip on' : 'chip'} onClick={() => setQ(x.q)}>
              {x.q === '' ? 'メジャー' : x.q}
            </button>
          ))}
        </div>
        <button className="primary wide" onClick={() => onPick(picked)}>
          {picked} にする
        </button>
        <div className="row">
          <button className="ghost small grow" onClick={() => onPick('N.C.')}>
            N.C.（休み）
          </button>
          <button className="ghost small grow" onClick={onDelete}>
            前のコードとつなげる
          </button>
        </div>
      </div>
    </div>
  );
}
