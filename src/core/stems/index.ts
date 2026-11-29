// パート（ステム）分けした音の読み込みの入口。UI からはここだけ import すればよい。
//   いちばん手軽なのは loadStems(files)：ZIP 1つでも、WAV / MIDI を何個か選んだのでも読める。

export { readZip, isZipFile, decodeZipName, mimeFromName } from './zip';
export {
  loadStems,
  loadStemsZip,
  parseStemsZip,
  stemsFromFiles,
  inferStemName,
  stemLabel,
  isPitchedStem,
  isStemAudioName,
  isStemMidiName,
  STEM_LABELS,
  STEM_ORDER,
  PITCHED_STEMS,
  MANIFEST_FORMAT,
} from './manifest';
export type { StemName, StemTrack, StemsPackage } from './manifest';
