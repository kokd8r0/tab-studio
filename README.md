# TAB Studio

音源（MP3・M4A・WAV）からギターのTAB譜を作る、自分用のwebアプリです。
解析はすべてブラウザ（iPhone）の中で行い、曲をサーバーに送りません。

**サイト：** https://kokd8r0.github.io/tab-studio/

## できること

- 音源の読み込み・再生・解析範囲の指定
- AI（Spotify Basic Pitch）による音符の検出（音の高さ・タイミング・長さ）
- 弦・フレットの自動割り当て（動的計画法で、手の移動が少ない押さえ方を選ぶ）
- TAB譜の表示・編集（フレット・弦・タイミング・長さ、元に戻す／やり直す）
- TAB譜の再生（速さ 50/75/100%、くり返し、原曲と重ねる）
- PDF・MusicXML・作業ファイル（.json）の書き出し
- 歌やドラム入りの曲用：Google Colab でギターだけを抜き出すノートブック（`colab/`）

## 開発

```sh
npm install
npm run dev     # 開発用サーバー
npm test        # テスト
npm run build   # dist/ に公開用ファイルを作る
```

## 使っているオープンソース

| 名前 | ライセンス |
| --- | --- |
| [Basic Pitch](https://github.com/spotify/basic-pitch-ts)（Spotify） | Apache-2.0 |
| [TensorFlow.js](https://github.com/tensorflow/tfjs) | Apache-2.0 |
| [React](https://github.com/facebook/react) | MIT |
| [@tonejs/midi](https://github.com/Tonejs/Midi) | MIT |
| [jsPDF](https://github.com/parallax/jsPDF) | MIT |
| [Demucs](https://github.com/facebookresearch/demucs)（Colabノートブックで使用） | MIT |

Basic Pitch のモデルは `scripts/embed-model.mjs` でアプリに埋め込んでいます。
