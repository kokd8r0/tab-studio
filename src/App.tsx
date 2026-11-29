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

type Panel = 'none' | 'library';
type Listen = 'tab' | 'audio' | 'both';
type MainTab = 'source' | 'tab' | 'settings' | 'save';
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
  const [tab, setTab] = useState<MainTab>('source');
  const engineRef = useRef<{ stop: () => void } | null>(null);
  const [pxPerSec, setPxPerSec] = useState(120);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [addMode, setAddMode] = useState(false);
  const [busy, setBusy] = useState<{ ratio: number; label: string } | null>(null);
  const [msg, setMsg] = useState<string>('');
  const [panel, setPanel] = useState<Panel>('none');
  const [library, setLibrary] = useState<Project[]>([]);
  const [sens, setSens] = useState(0.5);
  const [minMs, setMinMs] = useState(60);
  // 単音モード：null ＝ 自動（ベースのときだけオン）
  const [monoPref, setMonoPref] = useState<boolean | null>(null);
  const [speed, setSpeed] = useState(1);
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
    if (pkg.tempoBpm && !keepProject) setProject((q) => ({ ...q, bpm: pkg.tempoBpm! }));
    setMsg(
      `${tracks.length}つのパートを読み込みました（${tracks.map((t) => t.label).join('・')}）。音量はTABタブの「パートの音量」で変えられます` +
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
        setTab('tab');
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
      setMsg(decoded ? `動画から音を取り出しました（${fmt(decoded.duration)}）。範囲を決めて「解析する」を押してください` : '音源を読み込みました。範囲を決めて「解析する」を押してください');
    } catch (e) {
      setMsg('読み込めませんでした：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const applyMidi = (bpm: number, timeSig: [number, number], notes: NoteEvent[], fname: string) => {
    const tab = assignTab(mono ? toMono(notes) : notes, { tuning: project.tuning, capo: project.capo });
    setProject((p) => ({ ...p, bpm: Math.round(bpm) || p.bpm, timeSig, offset: 0, notes: tab, updatedAt: Date.now(), title: p.notes.length || p.audioName ? p.title : fname.replace(/\.[^.]+$/, '') }));
    setPast((h) => [...h, project.notes]);
    setMidiChoice(null);
    setMsg(`MIDIから ${tab.length} 音を読み込み、TAB譜にしました`);
    setTab('tab');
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
        setTab('tab');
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
      setTab('tab');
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
    setPast([]);
    setFuture([]);
    setSelectedId(null);
    const blob = await loadAudio(p.id);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioBlobRef.current = blob ?? null;
    decodedRef.current = null;
    rawRef.current = null;
    setAudioUrl(blob ? URL.createObjectURL(blob) : null);
    setPanel('none');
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
    setTab(p.notes.length ? 'tab' : 'source');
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
    setPanel('none');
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
  const chordList = useMemo(() => (showChords && project.notes.length ? chordTimeline(project.notes).filter((c) => c.end - c.start >= 0.15) : []), [project.notes, showChords]);

  const songLen = Math.max(duration, ...project.notes.map((n) => n.start + n.duration), 0);
  const steps: { key: MainTab; label: string; done: boolean }[] = [
    { key: 'source', label: '音源', done: !!audioUrl || project.notes.length > 0 },
    { key: 'source', label: '解析', done: project.notes.length > 0 },
    { key: 'tab', label: '直す', done: project.notes.some((n) => n.locked) },
    { key: 'tab', label: '練習', done: practiced },
  ];

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <svg viewBox="0 0 40 40" width="30" height="30" aria-hidden>
            <path d="M20 3c9 0 16 5 16 13 0 9-9 19-16 21C13 35 4 25 4 16 4 8 11 3 20 3z" fill="var(--pick)" />
            {[14, 19, 24].map((y) => (
              <line key={y} x1="11" x2="29" y1={y} y2={y} stroke="#fff" strokeWidth="1.6" />
            ))}
          </svg>
          <div>
            <input className="title" value={project.title} onChange={(e) => patch({ title: e.target.value })} aria-label="曲名" />
            <div className="chips">
              <span className="chip-s">{project.audioName ? '♪ 音源あり' : '音源なし'}</span>
              <span className="chip-s">♩={Math.round(project.bpm)}</span>
              <span className="chip-s">{project.timeSig.join('/')}</span>
              {project.capo > 0 && <span className="chip-s">カポ{project.capo}</span>}
              {instrumentOf(project) === 'bass' && <span className="chip-s">ベース{project.tuning.length}弦</span>}
            </div>
          </div>
        </div>
        <nav className="topnav">
          <button className="ghost small" onClick={() => setPanel(panel === 'library' ? 'none' : 'library')}>
            保存した曲
          </button>
          <button className="ghost icon" onClick={() => setDark(!dark)} aria-label="明るさ切り替え" title="明るさ切り替え">
            {dark ? '☀' : '☾'}
          </button>
        </nav>
      </header>

      <ol className="progsteps" aria-label="進み具合">
        {steps.map((st, i) => (
          <li key={st.label} className={st.done ? 'done' : ''}>
            <button onClick={() => setTab(st.key)}>
              <span className="dot">{st.done ? '✓' : i + 1}</span>
              {st.label}
            </button>
          </li>
        ))}
      </ol>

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

      {/* ================= TAB（主役） ================= */}
      {tab === 'tab' && (
        <main className="pane">
          <div className="tabbar-top">
            <div className="row tools">
              <button className="ghost small" onClick={undo} disabled={!past.length}>
                ↶ 戻す
              </button>
              <button className="ghost small" onClick={redo} disabled={!future.length}>
                ↷ やり直す
              </button>
              <button className="ghost small" onClick={() => setPxPerSec((z) => Math.max(30, z / 1.4))}>
                縮小
              </button>
              <button className="ghost small" onClick={() => setPxPerSec((z) => Math.min(600, z * 1.4))}>
                拡大
              </button>
            </div>
            <div className="row tools">
              <button className={addMode ? 'toggle on small' : 'toggle small'} onClick={() => { setAddMode(!addMode); setSelMode(false); setSelRange(null); }} aria-pressed={addMode}>
                {addMode ? '追加中：弦をタップ' : '＋ 音を追加'}
              </button>
              <button
                className={selMode ? 'toggle on small' : 'toggle small'}
                onClick={() => {
                  setSelMode(!selMode);
                  setAddMode(false);
                  setSelectedId(null);
                  if (selMode) setSelRange(null);
                }}
                aria-pressed={selMode}
              >
                {selMode ? '範囲：なぞる／タップ' : '範囲を選ぶ'}
              </button>
              <button className="doubt small" onClick={gotoDoubtful} disabled={!doubtfulNotes.length}>
                要確認 {doubtfulNotes.length} ▶
              </button>
            </div>
          </div>
          <div className="tabwrap" style={{ minHeight: tabHeight(project.tuning.length) }}>
            <TabView project={project} duration={songLen} pxPerSec={pxPerSec} playhead={time} playing={playing} selectedId={selectedId} addMode={addMode} dark={dark} isDoubtful={isDoubtful} loop={loopRegion} focusTime={focusTime} onSelect={setSelectedId} onAdd={addNote} onSeek={seek} onScrubStart={scrubStart} onScrub={scrub} onScrubEnd={scrubEnd} chords={chordList} hideAhead={hideAhead} selMode={selMode} selRange={selRange} onSelRange={(r) => { setSelRange(r); setSelectedId(null); }} barRangeAt={(t) => { const b = barAt(t); return { start: barStart(b), end: barStart(b + 1) }; }} />
          </div>
          {!project.notes.length ? (
            <div className="empty">
              <p>ここにTAB譜ができます。</p>
              <button className="primary" onClick={() => setTab('source')}>
                音源を読み込んで解析する
              </button>
              <p className="muted small">または「＋ 音を追加」で弦をタップして書き込めます。</p>
            </div>
          ) : (
            <p className="hint muted small">
              数字をタップ＝その音を直す／オレンジの線のつまみを左右に動かす（または上の帯をタップ）＝そこから再生。<span className="legend blue">青</span>＝手で直した音、<span className="legend red">赤い枠</span>＝AIの自信がない音
            </p>
          )}

          {showBoard && project.notes.length > 0 && (
            <Fretboard
              notes={boardNotes}
              strings={project.tuning.length}
              capo={project.capo}
              highlightId={selectedId}
              title={selected ? '選んだ音の場所' : playing ? '今鳴っている音' : boardNotes.length ? `${fmt(time)} の音` : '再生すると、鳴っている音がここに出ます'}
            />
          )}

          {stems && (
            <section className="card mixer">
              <h2>パートの音量</h2>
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
              <p className="muted small">下の再生バーで「原曲」を選ぶと、この組み合わせで流れます。変えると音を混ぜ直すので、少しだけ待ちます。</p>
            </section>
          )}

          <section className="card practice">
            <div className="row between">
              <h2>くり返し練習</h2>
              <label className="switch">
                <input type="checkbox" checked={loopOn} onChange={(e) => setLoopOn(e.target.checked)} />
                <span>{loopOn ? 'オン' : 'オフ'}</span>
              </label>
            </div>
            <div className={loopOn ? 'loopbox' : 'loopbox off'}>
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
              <button
                className="ghost small"
                onClick={() => {
                  const b = barAt(time);
                  setLoopBars({ from: b, to: Math.min(lastBar, b + 1) });
                  setLoopOn(true);
                }}
              >
                今いる小節から2小節
              </button>
              <label className="check">
                <input type="checkbox" checked={stepUp} onChange={(e) => setStepUp(e.target.checked)} /> 段階練習（1周目50% → 2周目75% → 3周目から100%）
              </label>
            </div>
          </section>

          <section className="card practice">
            <h2>練習のしかた</h2>
            <div className="optlist">
              <label className="check">
                <input type="checkbox" checked={metroOn} onChange={(e) => setMetroOn(e.target.checked)} /> メトロノーム（1拍目は高い音）
              </label>
              <label className={metroOn ? 'check' : 'check off'}>
                <input type="checkbox" checked={countIn} disabled={!metroOn} onChange={(e) => setCountIn(e.target.checked)} /> 始める前に1小節カウントする
              </label>
              {metroOn && (
                <label className="volrow">
                  <span className="lbl">クリックの大きさ</span>
                  <input type="range" min={0.2} max={2} step={0.1} value={metroVol} onChange={(e) => setMetroVol(+e.target.value)} />
                </label>
              )}
              <label className="check">
                <input type="checkbox" checked={hideAhead} onChange={(e) => setHideAhead(e.target.checked)} /> 隠して弾く（まだ弾いていない数字を「?」にする）
              </label>
              <label className="check">
                <input type="checkbox" checked={showBoard} onChange={(e) => setShowBoard(e.target.checked)} /> 指板図を出す
              </label>
              <label className="check">
                <input type="checkbox" checked={showChords} onChange={(e) => setShowChords(e.target.checked)} /> コード名を出す（和音の上に C・Am など）
              </label>
            </div>
          </section>

          <div className="row wrap below">
            <button className="ghost small" onClick={reassignAll} disabled={!project.notes.length}>
              弦・フレットを決め直す
            </button>
          </div>
        </main>
      )}

      {/* ================= 音源と解析 ================= */}
      {tab === 'source' && (
        <main className="pane">
          <section className="card">
            <div className="row between">
              <h2>
                <span className="step">1</span>音源
              </h2>
              <button onClick={() => fileRef.current?.click()}>ファイルを選ぶ</button>
            </div>
            <p className="muted small">{project.audioName ? `♪ ${project.audioName}（${fmt(duration)}）` : 'MP3・M4A・WAV（音源）、MOV・MP4（動画→音だけ取り出します）、Colabで分けたパートのZIP、MIDI、保存した .json が読み込めます'}</p>
            {audioUrl && (
              <>
                <div className="seekwrap">
                  <div className="rangeband" style={{ left: `${(range.start / (duration || 1)) * 100}%`, width: `${((range.end - range.start) / (duration || 1)) * 100}%` }} />
                  <input type="range" min={0} max={duration || 0} step={0.01} value={Math.min(time, duration || 0)} onChange={(e) => seek(+e.target.value)} aria-label="再生位置" />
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
                <p className="muted small">下の再生バーで「原曲」を選んで聴きながら、範囲の頭と終わりで押してください。「曲全体」を押すと、自動で区切って最後までまとめて解析します（数分かかります）。</p>
              </>
            )}
          </section>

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
                <div className="row">
                  <button className="primary" disabled={!audioUrl || !!busy} onClick={() => void analyze()}>
                    {project.range ? '範囲を解析' : '解析する'}
                  </button>
                  <button disabled={!audioUrl || !!busy} onClick={() => void analyze(true)}>
                    曲全体
                  </button>
                </div>
              )}
            </div>
            {stems && (
              <div className="partsel">
                <span className="lbl">譜面にするパート</span>
                <div className="row wrap">
                  {[{ name: 'mix', label: '全部の音' }, ...stems.filter((t) => t.name !== 'drums')].map((t) => (
                    <button key={t.name} className={analyzePart === t.name ? 'chip on' : 'chip'} onClick={() => setAnalyzePart(t.name)}>
                      {t.label}
                    </button>
                  ))}
                </div>
                {analyzePart === 'bass' && <p className="muted small">ベースは、ベース用のTAB譜（4弦）にします。</p>}
                {(analyzePart === 'vocals' || analyzePart === 'piano') && <p className="muted small">メロディをギターで弾けるTAB譜にします（ピアノの和音は、ギターで押さえられる音だけ残ります）。</p>}
              </div>
            )}
            <div className="sliders">
              <label>
                <span>音の拾いやすさ</span>
                <input type="range" min={0.25} max={0.8} step={0.05} value={1.05 - sens} onChange={(e) => setSens(+(1.05 - +e.target.value).toFixed(2))} />
                <span className="ends">
                  <span>少なめ（確かな音だけ）</span>
                  <span>多め（小さな音も）</span>
                </span>
              </label>
              <label>
                <span>
                  短すぎる音を消す <b>{minMs}ms</b>
                </span>
                <input type="range" min={20} max={200} step={10} value={minMs} onChange={(e) => setMinMs(+e.target.value)} />
                <span className="ends">
                  <span>ほぼ消さない</span>
                  <span>たくさん消す</span>
                </span>
              </label>
            </div>
            <div className="monorow">
              <label className="toggle">
                <input type="checkbox" checked={mono} onChange={(e) => setMonoPref(e.target.checked)} />
                <span>
                  <b>単音モード</b>（同時に鳴る音を1つだけにする）
                </span>
              </label>
              <p className="muted small">
                {monoPref === null ? (monoAuto ? 'ベースなので自動でオンにしています。' : '和音を弾かないパート（ベース・メロディ）向け。ベースのときは自動でオンになります。') : 'ベースのときは自動でオン、それ以外はオフが目安です。'}
                {monoPref !== null && (
                  <button className="linkbtn" onClick={() => setMonoPref(null)}>
                    自動にもどす
                  </button>
                )}
              </p>
              {mono && !rawRef.current && project.notes.length > 0 && !busy && (
                <button className="rebuild" onClick={() => applyMonoToCurrent()}>
                  今のTAB譜を単音にする
                </button>
              )}
            </div>
            {rawRef.current && (rawRef.current.sens !== sens || rawRef.current.minMs !== minMs || rawRef.current.mono !== mono) && !busy && (
              <button className="rebuild" onClick={() => void rebuild()}>
                この設定でTAB譜を作り直す（すぐ終わります）
              </button>
            )}
            {busy && (
              <div className="progress" role="status">
                <div className="bar" style={{ width: `${Math.round(busy.ratio * 100)}%` }} />
                <span>{busy.label}</span>
              </div>
            )}
            <p className="muted small">鳴り続けている音を弾き直しと間違えた音や、倍音のまちがいは自動で取り除きます。歌やドラムが入った曲は、Colabでパートに分けてから読み込むと精度が上がります（下の「使い方」）。</p>
          </section>

          <section className="card help">
            <details>
              <summary>使い方とColabで曲をパートに分ける方法</summary>
              <ol>
                <li>「ファイルを選ぶ」で曲を読み込み、範囲を決めて「範囲を解析」（または「曲全体」）。AI（Spotify の Basic Pitch）が音を見つけ、弦とフレットを自動で決めます。</li>
                <li>「TAB」タブで数字をタップすると直せます。手で直した音は青くなり、「決め直す」をしても変わりません。赤い枠の音はAIの自信がない音なので、「要確認 ▶」で順番に見直せます。</li>
                <li>下の再生バーで「TAB／原曲／両方」を選んで再生。「くり返し練習」で小節を決めてループできます。</li>
                <li>「設定」でテンポと「1小節目の頭」を合わせると、小節線が曲に合います。</li>
              </ol>
              <p>
                <b>歌やドラム入りの曲は</b>、Google Colab（無料）で ボーカル・ドラム・ベース・ギター・ピアノ・その他 の6つのパートに分けられます。下のボタンでノートブックを保存し、
                <a href="https://colab.research.google.com/" target="_blank" rel="noreferrer">
                  colab.research.google.com
                </a>{' '}
                の「アップロード」で開きます。▶を上から順に押すと <code>曲名_stems.zip</code> ができるので、そのZIPをこのアプリでそのまま開いてください（解凍しなくてOK）。パートごとの音量を変えたり、ベースやボーカルのパートを譜面にしたりできます。
              </p>
              <button
                onClick={async () => {
                  try {
                    const txt = await (await fetch('./colab-notebook.json')).text();
                    const r = await saveFile('TAB_Studio_パート分け.ipynb', new Blob([txt], { type: 'application/x-ipynb+json' }));
                    setMsg(r.status === 'zipped' ? `「${r.filename}」を保存しました。ファイルアプリでZIPをタップして出てきた .ipynb を、Colabでアップロードしてください` : saveMessage(r));
                  } catch {
                    setMsg('保存できませんでした');
                  }
                }}
              >
                Colabのノートブックを保存
              </button>
            </details>
          </section>
        </main>
      )}

      {/* ================= 設定 ================= */}
      {tab === 'settings' && (
        <main className="pane">
          <section className="card">
            <h2>リズムと設定</h2>
            <div className="grid2">
              <label className="field">
                <span>テンポ（BPM）</span>
                <div className="row">
                  <input type="number" inputMode="decimal" min={30} max={300} step="any" value={Math.round(project.bpm * 100) / 100} onChange={(e) => patch({ bpm: Math.max(30, Math.min(300, +e.target.value || 120)) })} />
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
                <div className="row wrap">
                  <span className="tnum">{fmt2(project.offset)}</span>
                  <button className="ghost small" onClick={() => patch({ offset: time })}>
                    今の位置にする
                  </button>
                </div>
                <div className="row nudge">
                  <button className="ghost small" onClick={() => patch({ offset: Math.max(0, project.offset - beatLen) })}>
                    ◀ 1拍
                  </button>
                  <button className="ghost small" onClick={() => patch({ offset: project.offset + beatLen })}>
                    1拍 ▶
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
                <span>楽器</span>
                <div className="seg instseg" role="group" aria-label="楽器">
                  {(['guitar', 'bass'] as Instrument[]).map((k) => (
                    <button
                      key={k}
                      className={instrumentOf(project) === k ? 'on' : ''}
                      onClick={() => {
                        switchInstrument(k);
                        setMsg(k === 'bass' ? 'ベースのTAB譜にしました。TABタブの「弦・フレットを決め直す」で今の音もベース用になります' : 'ギターのTAB譜にしました');
                      }}
                    >
                      {k === 'guitar' ? 'ギター（6弦）' : 'ベース'}
                    </button>
                  ))}
                </div>
              </label>
              <label className="field span2">
                <span>チューニング</span>
                <select value={tuningPresets.findIndex((t) => t.tuning.join() === project.tuning.join())} onChange={(e) => patch({ tuning: tuningPresets[+e.target.value].tuning.slice() })}>
                  {tuningPresets.map((t, i) => (
                    <option key={i} value={i}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <button className="autotempo" onClick={autoTempo} disabled={project.notes.length < 8}>
              テンポと1小節目の頭を自動で合わせる
            </button>
            {altBpm && (
              <button
                className="ghost small"
                onClick={() => {
                  patch({ bpm: altBpm });
                  setAltBpm(null);
                }}
              >
                もう一つの候補：テンポ {altBpm.toFixed(1)} にする
              </button>
            )}
            <p className="muted small">解析した音のリズムから推定します。違ったら上で直してください。カポやチューニングを変えたら、TABタブの「弦・フレットを決め直す」を押してください。</p>
          </section>
          <Tuner tuning={project.tuning.map((m) => m + project.capo)} />
        </main>
      )}

      {/* ================= 保存 ================= */}
      {tab === 'save' && (
        <main className="pane">
          <section className="card">
            <h2>保存・書き出し</h2>
            <div className="row wrap">
              <button onClick={() => void doExport('pdf')} disabled={!project.notes.length}>
                PDF
              </button>
              <button onClick={() => void doExport('xml')} disabled={!project.notes.length}>
                MusicXML
              </button>
              <button onClick={() => void doExport('json')}>作業ファイル（.json）</button>
              <button onClick={() => void saveAudioOnly()} disabled={!audioBlobRef.current}>
                {stems ? '今の音量で混ぜた音を保存' : '音声だけを保存'}
              </button>
              <button className="ghost" onClick={() => void copyXml()} disabled={!project.notes.length}>
                MusicXMLをコピー
              </button>
            </div>
            {stems && (
              <div className="stemsave">
                <span className="lbl">パートごとに保存</span>
                <div className="row wrap">
                  <button className="small" onClick={() => void saveAllStems()}>
                    全部まとめて（ZIP）
                  </button>
                  {stems.map((t) => (
                    <button key={t.name} className="small" onClick={() => void saveStem(t)}>
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <p className="muted small">編集内容はこの端末に自動で保存されます（右上の「保存した曲」）。別の端末に移すときは作業ファイルを使います。</p>
          </section>
        </main>
      )}

      {/* ================= 範囲をまとめて直すパネル ================= */}
      {selRange && tab === 'tab' && (
        <div className="editsheet" role="dialog" aria-label="選んだ範囲を直す">
          <div className="row between">
            <div>
              <b className="big">
                {barAt(selRange.start + 1e-3)}〜{Math.max(barAt(selRange.start + 1e-3), barAt(selRange.end - 1e-3))}小節目
              </b>
              <span className="muted small"> {selCount}音</span>
            </div>
            <button className="ghost icon" onClick={() => setSelRange(null)} aria-label="選ぶのをやめる">
              ✕
            </button>
          </div>
          <div className="row wrap rangeacts">
            <button className="ok small" onClick={loopSelection}>
              この範囲をくり返す
            </button>
            <button className="small" onClick={reassignRange} disabled={!selCount}>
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
      {selected && !selRange && tab === 'tab' && (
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
            <button className="ghost icon" onClick={() => setSelectedId(null)} aria-label="閉じる">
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
                <button onClick={() => setFret(Math.max(0, selected.fret - 1))} aria-label="フレットを下げる">−</button>
                <input type="number" inputMode="numeric" min={0} max={maxFret} value={selected.fret} onChange={(e) => setFret(Math.max(0, Math.min(maxFret, Math.round(+e.target.value || 0))))} aria-label="フレット" />
                <button onClick={() => setFret(Math.min(maxFret, selected.fret + 1))} aria-label="フレットを上げる">＋</button>
              </div>
            </div>
            <div className="grp">
              <span className="lbl">弦</span>
              <div className="strings">
                {project.tuning.map((_, i) => i + 1).map((s) => (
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
            <button className="small" onClick={() => stretch(-beat / 4)}>
              短く
            </button>
            <button className="small" onClick={() => stretch(beat / 4)}>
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

      {/* ================= 下に固定の再生バー＋タブ ================= */}
      <div className="dock">
        <div className="transport">
          <button className="startbtn" onClick={playFromStart} aria-label="最初から再生">
            <span>⏮</span>
            <small>最初から</small>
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
        <nav className="tabs" aria-label="画面切り替え">
          {(
            [
              ['source', '音源'],
              ['tab', 'TAB'],
              ['settings', '設定'],
              ['save', '保存'],
            ] as [MainTab, string][]
          ).map(([k, label]) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </nav>
      </div>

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
