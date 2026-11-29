// プロジェクトの保存・読み込み（JSON ファイル）。
// 形式: { "format": "tab-studio", "version": 1, "project": { ...Project } }

import { MAX_FRET, defaultTuningFor, type Instrument, type Project, type TabNote } from '../types';

export const PROJECT_FORMAT = 'tab-studio';
export const PROJECT_VERSION = 1;

/** プロジェクトを保存用の JSON 文字列にする */
export function serializeProject(p: Project): string {
  return JSON.stringify({ format: PROJECT_FORMAT, version: PROJECT_VERSION, project: p });
}

/** 読み込みに失敗したときのエラー。message は日本語で、そのまま画面に出してよい */
export class ProjectParseError extends Error {
  constructor(message: string, public readonly problems: string[] = []) {
    super(message);
    this.name = 'ProjectParseError';
  }
}

function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isInt = (v: unknown): v is number => isNum(v) && Number.isInteger(v);

/**
 * JSON 文字列からプロジェクトを読み込む。
 * - 形式が違う・値がおかしいときは ProjectParseError（どこが悪いかを日本語で説明）
 * - 書かれていない項目は、ふつうの値で補う（タイトル「無題」、bpm 120、4/4、標準チューニング など）
 * - instrument（'guitar' | 'bass'）がなければギター扱い（古いファイルもそのまま読める）
 * - 包み（format/version）のない Project そのままの JSON も受け付ける
 */
export function parseProject(text: string): Project {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new ProjectParseError(
      `ファイルを JSON として読めませんでした（壊れているか、TAB Studio のファイルではありません）: ${(e as Error).message}`,
    );
  }
  if (!isObj(data)) throw new ProjectParseError('TAB Studio のプロジェクトファイルではありません（中身がオブジェクトではありません）');

  let raw: unknown;
  if ('format' in data) {
    if (data.format !== PROJECT_FORMAT) {
      throw new ProjectParseError(`TAB Studio のファイルではありません（format が "${String(data.format)}" です）`);
    }
    if (!isInt(data.version) || data.version < 1) {
      throw new ProjectParseError('ファイルのバージョン番号がおかしいです');
    }
    if (data.version > PROJECT_VERSION) {
      throw new ProjectParseError(
        `このファイルは新しいバージョン（v${data.version}）の TAB Studio で作られています。アプリを更新してください`,
      );
    }
    raw = data.project;
  } else {
    raw = data; // 包みなしの Project
  }
  if (!isObj(raw)) throw new ProjectParseError('プロジェクトのデータが見つかりません');

  const problems: string[] = [];
  const bad = (msg: string) => problems.push(msg);
  const now = Date.now();

  // ── 基本情報
  const title = raw.title === undefined ? '無題' : typeof raw.title === 'string' ? raw.title : (bad('title（曲名）が文字列ではありません'), '無題');
  let artist: string | undefined;
  if (raw.artist !== undefined && raw.artist !== null) {
    if (typeof raw.artist === 'string') artist = raw.artist;
    else bad('artist（アーティスト名）が文字列ではありません');
  }

  const bpm = raw.bpm === undefined ? 120 : raw.bpm;
  if (!isNum(bpm) || bpm < 20 || bpm > 400) bad(`bpm（テンポ）は 20〜400 の数にしてください（今: ${JSON.stringify(raw.bpm)}）`);

  let timeSig: [number, number] = [4, 4];
  if (raw.timeSig !== undefined) {
    const ts = raw.timeSig;
    if (
      Array.isArray(ts) && ts.length === 2 && isInt(ts[0]) && isInt(ts[1]) &&
      ts[0] >= 1 && ts[0] <= 32 && [1, 2, 4, 8, 16].includes(ts[1])
    ) {
      timeSig = [ts[0], ts[1]];
    } else {
      bad(`timeSig（拍子）は [4, 4] のような形にしてください（今: ${JSON.stringify(ts)}）`);
    }
  }

  // 楽器（なければギター）
  let instrument: Instrument | undefined;
  if (raw.instrument !== undefined && raw.instrument !== null) {
    if (raw.instrument === 'guitar' || raw.instrument === 'bass') instrument = raw.instrument;
    else bad(`instrument（楽器）は "guitar" か "bass" にしてください（今: ${JSON.stringify(raw.instrument)}）`);
  }

  // チューニング：配列の長さ = 弦の数（4〜7本）。なければ楽器の標準チューニング
  let tuning = defaultTuningFor(instrument);
  if (raw.tuning !== undefined) {
    const t = raw.tuning;
    if (Array.isArray(t) && t.length >= 4 && t.length <= 7 && t.every((v) => isInt(v) && v >= 0 && v <= 127)) tuning = t.slice() as number[];
    else bad('tuning（チューニング）は 0〜127 の整数 4〜7 個の配列にしてください（1弦から順に）');
  }
  const nStrings = tuning.length;

  const capo = raw.capo === undefined ? 0 : raw.capo;
  if (!isInt(capo) || capo < 0 || capo > 24) bad(`capo（カポ）は 0〜24 の整数にしてください（今: ${JSON.stringify(raw.capo)}）`);

  const offset = raw.offset === undefined ? 0 : raw.offset;
  if (!isNum(offset)) bad('offset（1拍目の位置）が数ではありません');

  let range: Project['range'];
  if (raw.range !== undefined && raw.range !== null) {
    const r = raw.range;
    if (isObj(r) && isNum(r.start) && isNum(r.end) && r.end >= r.start) range = { start: r.start, end: r.end };
    else bad('range（解析範囲）は { start, end } の形にしてください');
  }

  let audioName: string | undefined;
  if (raw.audioName !== undefined && raw.audioName !== null) {
    if (typeof raw.audioName === 'string') audioName = raw.audioName;
    else bad('audioName が文字列ではありません');
  }

  // ── 音
  const notes: TabNote[] = [];
  if (!Array.isArray(raw.notes)) {
    bad('notes（音のリスト）がありません');
  } else {
    raw.notes.forEach((n, i) => {
      const where = `${i + 1}番目の音`;
      if (!isObj(n)) return bad(`${where}の形がおかしいです`);
      const errs: string[] = [];
      if (!isInt(n.pitch) || n.pitch < 0 || n.pitch > 127) errs.push('pitch は 0〜127 の整数');
      if (!isNum(n.start) || n.start < 0) errs.push('start は 0 以上の数');
      if (!isNum(n.duration) || n.duration <= 0) errs.push('duration は 0 より大きい数');
      if (!isInt(n.string) || n.string < 1 || n.string > nStrings) errs.push(`string は 1〜${nStrings}`);
      if (!isInt(n.fret) || n.fret < 0 || n.fret > Math.max(MAX_FRET, 24)) errs.push(`fret は 0〜${Math.max(MAX_FRET, 24)}`);
      if (n.velocity !== undefined && !isNum(n.velocity)) errs.push('velocity は 0〜1 の数');
      if (errs.length) return bad(`${where}: ${errs.join('、')}にしてください`);
      const note: TabNote = {
        id: typeof n.id === 'string' && n.id ? n.id : newId(),
        pitch: n.pitch as number,
        start: n.start as number,
        duration: n.duration as number,
        velocity: isNum(n.velocity) ? Math.min(1, Math.max(0, n.velocity)) : 0.8,
        string: n.string as number,
        fret: n.fret as number,
      };
      if (n.locked === true) note.locked = true;
      if (isNum(n.confidence)) note.confidence = Math.min(1, Math.max(0, n.confidence));
      notes.push(note);
    });
  }

  if (problems.length) {
    const shown = problems.slice(0, 5);
    const more = problems.length > 5 ? `\n…ほか ${problems.length - 5} 件` : '';
    throw new ProjectParseError(`プロジェクトファイルを読み込めませんでした:\n・${shown.join('\n・')}${more}`, problems);
  }

  const project: Project = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId(),
    title,
    createdAt: isNum(raw.createdAt) ? raw.createdAt : now,
    updatedAt: isNum(raw.updatedAt) ? raw.updatedAt : now,
    bpm: bpm as number,
    timeSig,
    tuning,
    capo: capo as number,
    offset: offset as number,
    notes,
  };
  if (instrument !== undefined) project.instrument = instrument;
  if (artist !== undefined) project.artist = artist;
  if (audioName !== undefined) project.audioName = audioName;
  if (range) project.range = range;
  return project;
}
