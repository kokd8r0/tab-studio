// Basic Pitch のモデル（model.json + 重み .bin）を1つのTSファイルに埋め込む。
// アーティファクトのホスティングで .bin が配信できない可能性を避けるため。
import fs from 'node:fs';
const dir = 'node_modules/@spotify/basic-pitch/model/';
const json = JSON.parse(fs.readFileSync(dir + 'model.json', 'utf8'));
const bin = fs.readFileSync(dir + 'group1-shard1of1.bin');
const out = `// 自動生成ファイル（scripts/embed-model.mjs）。手で編集しない。\n` +
  `export const MODEL_TOPOLOGY: any = ${JSON.stringify(json.modelTopology)};\n` +
  `export const MODEL_WEIGHT_SPECS: any[] = ${JSON.stringify(json.weightsManifest.flatMap((m) => m.weights))};\n` +
  `export const MODEL_FORMAT = ${JSON.stringify(json.format ?? 'graph-model')};\n` +
  `export const MODEL_GENERATED_BY = ${JSON.stringify(json.generatedBy ?? '')};\n` +
  `export const MODEL_CONVERTED_BY = ${JSON.stringify(json.convertedBy ?? '')};\n` +
  `export const MODEL_SIGNATURE: any = ${JSON.stringify(json.signature ?? null)};\n` +
  `export const MODEL_WEIGHTS_B64 = "${bin.toString('base64')}";\n`;
fs.writeFileSync('src/core/audio/modelEmbedded.ts', out);
console.log('embedded model:', (out.length / 1024).toFixed(0), 'KB');
