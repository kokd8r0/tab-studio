"""TAB_Studio_separate_and_transcribe.ipynb を作るスクリプト。

使い方:  python3 colab/build_notebook.py
（ノートブックを直したいときは、このファイルを編集してから実行し直す）
"""

import json
import pathlib

OUT = pathlib.Path(__file__).with_name("TAB_Studio_separate_and_transcribe.ipynb")

cells = []


def md(text: str) -> None:
    cells.append({"cell_type": "markdown", "metadata": {}, "source": text.strip("\n").splitlines(True)})


def code(text: str) -> None:
    cells.append(
        {
            "cell_type": "code",
            "metadata": {"cellView": "form"},
            "execution_count": None,
            "outputs": [],
            "source": text.strip("\n").splitlines(True),
        }
    )


# ---------------------------------------------------------------------------
md(r"""
# TAB Studio 用：ギターの音だけ取り出して MIDI にする（Google Colab）

このノートブックは、曲の音声ファイルから

1. **ギターの音だけを取り出し**（AI「Demucs」の `htdemucs_6s` モデル。ボーカル・ドラム・ベース・ピアノ・ギター・その他 の6つに分けます）
2. その**ギターの音を MIDI（音符のデータ）に変換**します（AI「Basic Pitch」）

できあがるファイルは2つです。

| ファイル | 中身 | TAB Studio での使い方 |
|---|---|---|
| `guitar.mid` | 検出した音符（いちばん早い） | アプリで **MIDIを読み込む** → すぐ TAB になる |
| `guitar.wav` | ギターだけの音 | アプリで **音声として読み込む** → アプリが解析する（しきい値を自分で調整したいとき） |

iPhone のアプリ内だけで解析するより、**ほかの楽器が混ざらない分だいぶ正確**になります。

---

## 使い方（はじめての人向け）

**0. GPU（速い計算装置）を使う設定にする**（最初に1回だけ）
- 上のメニューの **「ランタイム」→「ランタイムのタイプを変更」** を押す
- **「ハードウェア アクセラレータ」で「T4 GPU」** を選んで **「保存」**
- （GPU が選べない・使用上限に達したときは CPU のままでも動きます。3分の曲で10分以上かかることがあります）

**1. 下のセルを上から順番に ▶（再生ボタン）で実行する**
- セルの左にある **▶ を押す** → 終わると左に **緑のチェック ✓** が付きます。付いてから次へ進んでください
- 「警告: このノートブックは Google が作成したものではありません」と出たら **「このまま実行」** を押します
- 途中で赤い文字（WARNING など）が出ても、最後に「完了」と表示されれば問題ありません

**2. 最後のセルでファイルがダウンロードされます**
- パソコン：ブラウザの「ダウンロード」フォルダ
- iPhone（Safari）：ダウンロードの確認が出たら「ダウンロード」→ **「ファイル」アプリの「ダウンロード」** フォルダ

> うまくいかないときは、メニューの **「ランタイム」→「ランタイムを接続解除して削除」** をしてから、もう一度 ① から実行してください。
""")

# ---------------------------------------------------------------------------
md(r"""
## ① 準備（必要なソフトのインストール）
1〜3分かかります。最初に1回だけ実行すれば OK です（ランタイムを削除したらもう一度）。
""")
code(r"""
#@title ① 準備（▶ を押す）
# GPU が使えるか確認（使えなければ CPU で動く）
import shutil, subprocess
gpu = subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True) if shutil.which("nvidia-smi") else None
print("GPU:", gpu.stdout.strip() if gpu and gpu.returncode == 0 else "なし（CPUで動きます。時間がかかります）")

# Demucs（音を楽器ごとに分けるAI）をインストール
#   4.1.0 は torchaudio に頼らないので、Colab の新しい環境でも動きやすい。だめなら 4.0.1 を入れる
!pip install -q demucs==4.1.0 || pip install -q demucs==4.0.1

# Basic Pitch（音を MIDI にするAI）をインストール
#   普通に pip install basic-pitch すると「古い TensorFlow（2.15以下）」を入れようとして、
#   Colab の Python 3.11 / 3.12 では失敗しやすい。そこで本体だけ入れて（--no-deps）、
#   必要な部品を自分で入れ、計算は ONNX Runtime（軽い実行エンジン）で行う。
!pip install -q --no-deps basic-pitch==0.4.0
#   resampy が古い部品 pkg_resources を使うので、それが入っている setuptools（81未満）も入れる
!pip install -q "resampy<0.4.3" "setuptools<81" mir_eval pretty_midi onnxruntime librosa soundfile

print("\n【完了】準備ができました。次の ② に進んでください。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ② 曲のファイルをアップロード
▶ を押すと **「ファイルを選択」** ボタンが出るので、曲のファイル（MP3 / M4A / WAV など）を1つ選びます。
""")
code(r"""
#@title ② 曲をアップロード（▶ を押して「ファイルを選択」）
import os, subprocess
from google.colab import files

WORK = "/content/work"
os.makedirs(WORK, exist_ok=True)

uploaded = files.upload()
if not uploaded:
    raise SystemExit("ファイルが選ばれませんでした。もう一度 ▶ を押してください。")
SRC = os.path.join("/content", list(uploaded.keys())[0])

# どんな形式でも扱えるように、44.1kHz・ステレオの WAV に変換しておく（ffmpeg という変換ソフトを使用）
INPUT_WAV = os.path.join(WORK, "input.wav")
r = subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", SRC, "-ac", "2", "-ar", "44100", INPUT_WAV],
                   capture_output=True, text=True)
if r.returncode != 0:
    raise SystemExit("このファイルは読み込めませんでした:\n" + r.stderr)

import soundfile as sf
info = sf.info(INPUT_WAV)
print(f"読み込みOK: {os.path.basename(SRC)}（長さ {info.duration:.1f} 秒）")
TRIM_START = 0.0  # ③ で切り出したときに変わる
print("\n【完了】次へ。曲の一部だけにしたいときは ③、全部なら ③ をとばして ④ へ。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ③（任意）使う範囲を切り出す
曲の一部だけ（例：イントロやギターソロ）にしたいときだけ実行します。
右側の欄に **開始（秒）** と **終了（秒）** を入れてから ▶ を押してください。
長い曲で ④ が「メモリ不足」で止まったときにも使えます。

> **注意：** 切り出すと、できあがる MIDI の 0 秒 ＝ ここで入れた「開始」の位置になります。
> アプリで元の曲に重ねたいときは、アプリ側で開始位置（オフセット）をその秒数に合わせてください。
""")
code(r"""
#@title ③ 範囲を切り出す（任意）
開始_秒 = 0  #@param {type:"number"}
終了_秒 = 60  #@param {type:"number"}

import shutil, subprocess
full = os.path.join(WORK, "input_full.wav")
if not os.path.exists(full):
    shutil.copy(INPUT_WAV, full)  # 元の音を残しておく（何度でも切り出し直せるように）
if 終了_秒 <= 開始_秒:
    raise SystemExit("終了は開始より後にしてください。")
r = subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", str(開始_秒), "-to", str(終了_秒),
                    "-i", full, "-ac", "2", "-ar", "44100", INPUT_WAV], capture_output=True, text=True)
if r.returncode != 0:
    raise SystemExit("切り出しに失敗しました:\n" + r.stderr)
TRIM_START = float(開始_秒)
print(f"{開始_秒} 秒〜{終了_秒} 秒を切り出しました（長さ {sf.info(INPUT_WAV).duration:.1f} 秒）")
print("\n【完了】次の ④ に進んでください。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ④ ギターの音だけを取り出す（Demucs `htdemucs_6s`）
GPU なら3分の曲で1〜2分くらいです（初回は AI モデルのダウンロードに少し時間がかかります）。
""")
code(r"""
#@title ④ ギターを分離する（▶ を押す）
import numpy as np, torch, soundfile as sf
from demucs.pretrained import get_model
from demucs.apply import apply_model

device = "cuda" if torch.cuda.is_available() else "cpu"
print("計算に使う装置:", "GPU" if device == "cuda" else "CPU（時間がかかります）")

# 6つの楽器に分けられるモデルを読み込む（drums, bass, other, vocals, guitar, piano）
model = get_model("htdemucs_6s")
model.eval()
print("このモデルが分けるパート:", model.sources)

# 音を読み込む → [チャンネル, サンプル] の形にする
wav, sr = sf.read(INPUT_WAV, dtype="float32", always_2d=True)
assert sr == model.samplerate, f"サンプリング周波数が違います: {sr}"
mix = torch.from_numpy(wav.T.copy())

# 音量をそろえてから AI に通し、あとで元に戻す（Demucs の公式の手順と同じ）
ref = mix.mean(0)
mean, std = ref.mean(), ref.std() + 1e-8
with torch.no_grad():
    out = apply_model(model, ((mix - mean) / std)[None], device=device,
                      shifts=1, split=True, overlap=0.25, progress=True)[0]
out = out * std + mean

# ギターのパートだけ取り出して WAV に保存
guitar = out[model.sources.index("guitar")].cpu().numpy().T  # [サンプル, チャンネル]
peak = float(np.abs(guitar).max())
if peak > 0.99:
    guitar = guitar * (0.99 / peak)  # 音割れしないように少しだけ小さく
GUITAR_WAV = os.path.join(WORK, "guitar.wav")
sf.write(GUITAR_WAV, guitar, model.samplerate, subtype="PCM_16")

# GPU のメモリを空ける（次の ⑤ のため）
del out, mix, model
if device == "cuda":
    torch.cuda.empty_cache()

loud = float(np.sqrt(np.mean(guitar ** 2)))
print(f"\nguitar.wav を作りました（音の大きさの目安 {loud:.4f}）")
if loud < 0.003:
    print("※ ギターの音がほとんど見つかりませんでした。ギターが入っていない曲か、別の楽器として分けられた可能性があります。")
print("【完了】次の ⑤ に進んでください。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ⑤ ギターの音を MIDI に変換する（Basic Pitch）
右側の欄で検出の細かさを変えられます（わからなければそのままで OK）。
- **onset_しきい値**：大きくすると音の数が減る（余計な音が多いとき 0.6 など）
- **frame_しきい値**：大きくすると音が短く切れやすくなる
- **最短の音_ミリ秒**：これより短い音は捨てる
""")
code(r"""
#@title ⑤ MIDI に変換する（▶ を押す）
onset_しきい値 = 0.5  #@param {type:"slider", min:0.1, max:0.9, step:0.05}
frame_しきい値 = 0.3  #@param {type:"slider", min:0.1, max:0.9, step:0.05}
最短の音_ミリ秒 = 60  #@param {type:"number"}

import sys
# TensorFlow を使わせず ONNX Runtime で動かす（Colab の新しい TensorFlow と basic-pitch の相性問題を避ける）
if "basic_pitch" not in sys.modules:
    sys.modules["tensorflow"] = None
    sys.modules["tflite_runtime"] = None
import librosa, numpy as np
from basic_pitch import FilenameSuffix, build_icassp_2022_model_path
from basic_pitch.inference import predict

# テンポ（BPM）をざっくり推定して MIDI に書いておく（アプリで小節線を引くときの目安。違っていたらアプリで直す）
y, ysr = librosa.load(INPUT_WAV, sr=22050, mono=True)
tempo = float(np.atleast_1d(librosa.beat.beat_track(y=y, sr=ysr)[0])[0])
if not (60 <= tempo <= 200):  # 変な値（短すぎる音源などで起きる）なら 120 にしておく
    tempo = 120.0
print(f"推定テンポ: {tempo:.1f} BPM（目安）")

model_output, midi_data, note_events = predict(
    GUITAR_WAV,
    build_icassp_2022_model_path(FilenameSuffix.onnx),
    onset_threshold=onset_しきい値,
    frame_threshold=frame_しきい値,
    minimum_note_length=最短の音_ミリ秒,
    minimum_frequency=70,     # 約 C#2（ドロップDの6弦開放 D2=73Hz まで拾う）
    maximum_frequency=1400,   # 約 F6（ギターの最高音よりすこし上）
    midi_tempo=tempo,
)
for inst in midi_data.instruments:
    inst.name = "Guitar"
GUITAR_MID = os.path.join(WORK, "guitar.mid")
midi_data.write(GUITAR_MID)

notes = sorted(n.pitch for inst in midi_data.instruments for n in inst.notes)
print(f"\nguitar.mid を作りました：{len(notes)} 個の音")
if notes:
    print(f"いちばん低い音 MIDI {notes[0]} / いちばん高い音 MIDI {notes[-1]}")
if TRIM_START:
    print(f"※ ③で切り出したので、MIDI の 0 秒 = 元の曲の {TRIM_START} 秒です。")
print("【完了】次の ⑥ でダウンロードしてください。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ⑥ ダウンロード
- まず **guitar.mid**（小さいのですぐ終わります）→ アプリで「MIDIを読み込む」
- 必要なら **guitar.wav** も（3分で約30MB）→ アプリで音声として読み込んで解析・再生
  - ブラウザが「複数のファイルのダウンロード」を止めることがあるので、セルを分けてあります
""")
code(r"""
#@title ⑥-1 guitar.mid をダウンロード
files.download(GUITAR_MID)
""")
code(r"""
#@title ⑥-2 guitar.wav をダウンロード（任意）
files.download(GUITAR_WAV)
""")

md(r"""
---
### 困ったとき
- **「セッションがクラッシュしました」/ メモリ不足**：③ で範囲を短く（60秒くらい）してから ④ をやり直す
- **GPU の使用上限に達した**：CPU のままでも動きます（遅いだけ）。①からやり直してください
- **別の曲をやりたい**：② からやり直せば OK（① はやり直さなくてよい）
- **ギター以外の音が混ざる / 音が多すぎる**：⑤ の onset_しきい値 を 0.6〜0.7 に上げて ⑤ だけやり直す
""")

nb = {
    "nbformat": 4,
    "nbformat_minor": 5,
    "metadata": {
        "accelerator": "GPU",
        "colab": {"provenance": [], "gpuType": "T4", "name": "TAB_Studio_separate_and_transcribe.ipynb"},
        "kernelspec": {"display_name": "Python 3", "name": "python3"},
        "language_info": {"name": "python"},
    },
    "cells": cells,
}
# nbformat 4.5 ではセルごとに id が必要
for i, c in enumerate(nb["cells"]):
    c["id"] = f"cell-{i:02d}"

OUT.write_text(json.dumps(nb, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
print("wrote", OUT)
