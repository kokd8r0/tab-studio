"""TAB_Studio_separate_and_transcribe.ipynb を作るスクリプト。

使い方:  python3 colab/build_notebook.py
（ノートブックを直したいときは、このファイルを編集してから実行し直す）
実行すると colab/ のノートブックと、アプリが配る public/colab-notebook.json（同じ中身）の両方を書き出す。
"""

import json
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / "TAB_Studio_separate_and_transcribe.ipynb"
# アプリの「Colab で使う」ボタンが配るコピー（中身はまったく同じにする）
PUBLIC_COPY = HERE.parent / "public" / "colab-notebook.json"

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
# TAB Studio 用：曲を楽器ごとに分けて MIDI にする（Google Colab）

このノートブックは、曲の音声ファイル（または動画ファイル）から

1. **6つのパートに分け**（AI「Demucs」の `htdemucs_6s` モデル）
   - ボーカル・ドラム・ベース・ギター・ピアノ・その他
2. 音の高さがあるパート（ギター・ベース・ピアノ・ボーカル・その他）を **MIDI（音符のデータ）に変換**し（AI「Basic Pitch」）
3. ぜんぶを **1つの ZIP ファイル** にまとめてダウンロードします

| ZIP の中のファイル | 中身 | TAB Studio での使い方 |
|---|---|---|
| `manifest.json` | 目次（曲名・パートの一覧・音が入っていないパート） | アプリが自動で読む |
| `guitar.wav` など | 各パートだけの音（モノラル・32kHz・16ビット） | パートごとに音量を変えて再生・解析 |
| `guitar.mid` など | 各パートから検出した音符（ドラムは作りません） | すぐ TAB になる（いちばん早い） |

- **ZIP はそのままアプリで読み込めます**（展開しなくてよい）
- 音がほとんど入っていないパート（例：ピアノのない曲のピアノ）は **音声を入れず、目次に「無音」と書くだけ**にします
- iPhone のアプリ内だけで解析するより、**ほかの楽器が混ざらない分だいぶ正確**になります

**ファイルの大きさの目安：** 1パート **1分あたり約 3.8MB**（3分の曲で6パートぜんぶ入ると約 70MB。無音のパートの分は小さくなります）。
> なぜモノラル・32kHz？ … 普通の CD 音質（ステレオ 44.1kHz）だと1パート1分で約 10MB、6パート×4分で 240MB にもなり、iPhone では重すぎます。
> アプリは解析のときどうせモノラル 22.05kHz にするので、32kHz モノラルでも音質は十分です。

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
- ③ は **やりたいときだけ**（曲の一部だけにしたいとき）。とばしても OK

**2. ⑥ のセルで ZIP がダウンロードされます**
- パソコン：ブラウザの「ダウンロード」フォルダ
- iPhone（Safari）：ダウンロードの確認が出たら「ダウンロード」→ **「ファイル」アプリの「ダウンロード」** フォルダ
- アプリで **その ZIP をそのまま選ぶ**（「ファイル」アプリで展開してしまったときは、中の WAV / MIDI をまとめて選んでも OK）
- ギターだけほしいとき（前のやり方）は ⑦ で `guitar.mid` / `guitar.wav` だけをダウンロードできます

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
▶ を押すと **「ファイルを選択」** ボタンが出るので、曲のファイルを1つ選びます。
- 音声：MP3 / M4A / WAV / FLAC など
- **動画もそのまま使えます**：MP4 / MOV（iPhone で撮ったもの）など → 中の音だけを自動で取り出します（ffmpeg という変換ソフトを使用）
- 大きい動画はアップロードに時間がかかります。音だけのファイルのほうが速いです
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
SRC_NAME = list(uploaded.keys())[0]          # 元のファイル名（manifest.json に書く）
SRC = os.path.join("/content", SRC_NAME)
TITLE = os.path.splitext(SRC_NAME)[0]        # 曲名 ＝ ファイル名から拡張子を取ったもの

# どんな形式でも扱えるように、44.1kHz・ステレオの WAV に変換しておく
#   -vn ＝ 動画の映像は捨てて音だけ使う
INPUT_WAV = os.path.join(WORK, "input.wav")
full = os.path.join(WORK, "input_full.wav")
if os.path.exists(full):
    os.remove(full)  # 前の曲で ③ を使った残りを消す
r = subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", SRC, "-vn", "-ac", "2", "-ar", "44100", INPUT_WAV],
                   capture_output=True, text=True)
if r.returncode != 0:
    raise SystemExit("このファイルは読み込めませんでした（音が入っていない動画かもしれません）:\n" + r.stderr)

import soundfile as sf
info = sf.info(INPUT_WAV)
print(f"読み込みOK: {SRC_NAME}（長さ {info.duration:.1f} 秒）")
TRIM_START = 0.0  # ③ で切り出したときに変わる
print("\n【完了】次へ。曲の一部だけにしたいときは ③、全部なら ③ をとばして ④ へ。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ③（任意）使う範囲を切り出す
曲の一部だけ（例：イントロやギターソロ）にしたいときだけ実行します。
右側の欄に **開始（秒）** と **終了（秒）** を入れてから ▶ を押してください。
長い曲で ④ が「メモリ不足」で止まったときや、ZIP が大きすぎるときにも使えます。

> **注意：** 切り出すと、できあがる音声・MIDI の 0 秒 ＝ ここで入れた「開始」の位置になります。
> （manifest.json の `trimStartSec` にその秒数を書いておきます）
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
## ④ 6つのパートに分ける（Demucs `htdemucs_6s`）
GPU なら3分の曲で1〜2分くらいです（初回は AI モデルのダウンロードに少し時間がかかります）。

- 各パートを **モノラル・32kHz・16ビットの WAV** で保存します（1分あたり約 3.8MB）
- **無音のしきい値**：パートのいちばん大きいところの音量がこれより小さいと「無音」として音声を保存しません。
  入っているはずのパートが「無音」になったら小さく（0.002 など）、雑音だけのパートが残るなら大きく（0.01 など）して ④ をやり直します
""")
code(r"""
#@title ④ パートに分ける（▶ を押す）
無音のしきい値 = 0.005  #@param {type:"number"}

import os, shutil
import numpy as np, torch, soundfile as sf
from scipy.signal import resample_poly
from demucs.pretrained import get_model
from demucs.apply import apply_model

# パートの名前（英語 → 日本語）。manifest.json にはこの順番で並べる
STEM_LABELS = {"vocals": "ボーカル", "drums": "ドラム", "bass": "ベース",
               "guitar": "ギター", "piano": "ピアノ", "other": "その他"}
STEM_SR = 32000  # 保存するサンプリング周波数。ステレオ 44.1kHz だと大きすぎるので モノラル 32kHz にする

device = "cuda" if torch.cuda.is_available() else "cpu"
print("計算に使う装置:", "GPU" if device == "cuda" else "CPU（時間がかかります）")

# 6つの楽器に分けられるモデルを読み込む（drums, bass, other, vocals, guitar, piano）
model = get_model("htdemucs_6s")
model.eval()
print("このモデルが分けるパート:", model.sources)

# 音を読み込む → [チャンネル, サンプル] の形にする
wav, sr = sf.read(INPUT_WAV, dtype="float32", always_2d=True)
assert sr == model.samplerate, f"サンプリング周波数が違います: {sr}"
DURATION_SEC = wav.shape[0] / sr
mix = torch.from_numpy(wav.T.copy())

# 音量をそろえてから AI に通し、あとで元に戻す（Demucs の公式の手順と同じ）
ref = mix.mean(0)
mean, std = ref.mean(), ref.std() + 1e-8
with torch.no_grad():
    out = apply_model(model, ((mix - mean) / std)[None], device=device,
                      shifts=1, split=True, overlap=0.25, progress=True)[0]
out = (out * std + mean).cpu().numpy()  # [パート, チャンネル, サンプル]
sources = list(model.sources)

# GPU のメモリを空ける（次の ⑤ のため）
del mix, model, wav
if device == "cuda":
    torch.cuda.empty_cache()

# モノラルにして 44.1kHz → 32kHz に変換
mono = {}
for i, name in enumerate(sources):
    mono[name] = resample_poly(out[i].mean(axis=0), STEM_SR, sr).astype(np.float32)
del out

# 音割れしないように、全パート「同じ倍率」で小さくする（パート同士の音量バランスは変えない）
peak = max(float(np.abs(x).max()) for x in mono.values())
GAIN = min(1.0, 0.99 / peak) if peak > 0 else 1.0


def loud_part_rms(x, rate):
    # 0.5 秒ごとの音量（RMS）を計算して、大きいほうから 1% のところの値を返す
    # （ギターがイントロだけ、のような曲でも「無音」と間違えないように、曲全体の平均では決めない）
    n = int(rate * 0.5)
    k = len(x) // n
    if k == 0:
        return float(np.sqrt(np.mean(x ** 2))) if len(x) else 0.0
    frames = np.sqrt(np.mean(x[: k * n].reshape(k, n) ** 2, axis=1))
    return float(np.percentile(frames, 99))


# 前の結果を消してから保存し直す
STEM_DIR = os.path.join(WORK, "stems")
shutil.rmtree(STEM_DIR, ignore_errors=True)
os.makedirs(STEM_DIR)

STEMS = []  # manifest.json の stems になる
for name, label in STEM_LABELS.items():
    if name not in mono:
        continue
    x = mono[name] * GAIN
    rms = float(np.sqrt(np.mean(x ** 2))) if len(x) else 0.0
    loud = loud_part_rms(x, STEM_SR)
    silent = loud < 無音のしきい値
    wav_name = None
    if not silent:
        wav_name = f"{name}.wav"
        sf.write(os.path.join(STEM_DIR, wav_name), x, STEM_SR, subtype="PCM_16")
    STEMS.append({"name": name, "label": label, "file": wav_name, "midi": None,
                  "silent": silent, "rms": round(rms, 5), "loudRms": round(loud, 5)})
    mb = os.path.getsize(os.path.join(STEM_DIR, wav_name)) / 1e6 if wav_name else 0
    print(f"{label:　<5} {'無音（保存しない）' if silent else f'{wav_name}（{mb:.1f}MB）'}  音量の目安 {loud:.4f}")
del mono

GUITAR_WAV = os.path.join(STEM_DIR, "guitar.wav")
if not os.path.exists(GUITAR_WAV):
    print("\n※ ギターの音がほとんど見つかりませんでした。ギターが「その他」や「ピアノ」に入っている可能性があります。")
print("\n【完了】次の ⑤ に進んでください（MIDI がいらなければ ⑥ へ）。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ⑤ 音の高さがあるパートを MIDI に変換する（Basic Pitch）
チェックを外したパートは MIDI を作りません（ドラムは音の高さがないので作りません）。
1パートあたり数十秒〜1分くらいかかります。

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
ギター = True  #@param {type:"boolean"}
ベース = True  #@param {type:"boolean"}
ピアノ = True  #@param {type:"boolean"}
ボーカル = True  #@param {type:"boolean"}
その他 = True  #@param {type:"boolean"}

import sys, os
# TensorFlow を使わせず ONNX Runtime で動かす（Colab の新しい TensorFlow と basic-pitch の相性問題を避ける）
if "basic_pitch" not in sys.modules:
    sys.modules["tensorflow"] = None
    sys.modules["tflite_runtime"] = None
import librosa, numpy as np
from basic_pitch import FilenameSuffix, build_icassp_2022_model_path
from basic_pitch.inference import predict

# パートごとの設定：拾う音の高さの範囲（Hz）と、MIDI に書く楽器（General MIDI の番号、0 から数える）
MIDI_SETTINGS = {
    "guitar": dict(on=ギター, fmin=70, fmax=1400, program=27, inst="Guitar"),   # 約C#2〜F6（ドロップDの D2=73Hz まで）
    "bass":   dict(on=ベース, fmin=30, fmax=500, program=33, inst="Bass"),      # 約B0〜B4（5弦ベースの B0=31Hz まで）
    "piano":  dict(on=ピアノ, fmin=None, fmax=None, program=0, inst="Piano"),   # Basic Pitch の範囲ぜんぶ（A0〜）
    "vocals": dict(on=ボーカル, fmin=70, fmax=1100, program=53, inst="Vocals"),
    "other":  dict(on=その他, fmin=None, fmax=None, program=48, inst="Other"),
}

# テンポ（BPM）をざっくり推定して MIDI に書いておく（アプリで小節線を引くときの目安。違っていたらアプリで直す）
y, ysr = librosa.load(INPUT_WAV, sr=22050, mono=True)
TEMPO_BPM = float(np.atleast_1d(librosa.beat.beat_track(y=y, sr=ysr)[0])[0])
if not (60 <= TEMPO_BPM <= 200):  # 変な値（短すぎる音源などで起きる）なら 120 にしておく
    TEMPO_BPM = 120.0
print(f"推定テンポ: {TEMPO_BPM:.1f} BPM（目安）\n")

model_path = build_icassp_2022_model_path(FilenameSuffix.onnx)
for s in STEMS:
    # 前の結果を消す（やり直したとき用）
    s["midi"] = None
    old = os.path.join(STEM_DIR, f"{s['name']}.mid")
    if os.path.exists(old):
        os.remove(old)
    cfg = MIDI_SETTINGS.get(s["name"])
    if cfg is None or not cfg["on"] or s["silent"]:
        continue
    print(f"{s['label']} を変換中…")
    _, midi_data, _ = predict(
        os.path.join(STEM_DIR, s["file"]),
        model_path,
        onset_threshold=onset_しきい値,
        frame_threshold=frame_しきい値,
        minimum_note_length=最短の音_ミリ秒,
        minimum_frequency=cfg["fmin"],
        maximum_frequency=cfg["fmax"],
        midi_tempo=TEMPO_BPM,
    )
    for inst in midi_data.instruments:
        inst.name = cfg["inst"]
        inst.program = cfg["program"]
    s["midi"] = f"{s['name']}.mid"
    midi_data.write(os.path.join(STEM_DIR, s["midi"]))
    notes = sorted(n.pitch for inst in midi_data.instruments for n in inst.notes)
    rng = f"（MIDI {notes[0]}〜{notes[-1]}）" if notes else ""
    print(f"  → {s['midi']}：{len(notes)} 個の音{rng}")

if TRIM_START:
    print(f"\n※ ③で切り出したので、MIDI の 0 秒 = 元の曲の {TRIM_START} 秒です。")
print("\n【完了】次の ⑥ でダウンロードしてください。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ⑥ ZIP にまとめてダウンロード
音声（WAV）・MIDI・目次（`manifest.json`）を **1つの ZIP**（`曲名_stems.zip`）にまとめてダウンロードします。
- 圧縮はしません（WAV はもともとほとんど小さくならないので、そのまま入れたほうがアプリで速く読めます）
- アプリでこの ZIP をそのまま読み込んでください
- 大きすぎてダウンロードできないときは、③ で範囲を短くするか、⑦ でギターだけをダウンロードしてください
""")
code(r"""
#@title ⑥ ZIP にまとめてダウンロード（▶ を押す）
import os, re, json, zipfile

manifest = {
    "format": "tab-studio-stems",
    "version": 1,
    "title": TITLE,
    "sourceName": SRC_NAME,
    "sampleRate": STEM_SR,
    "durationSec": round(DURATION_SEC, 3),
    "trimStartSec": TRIM_START,                       # ③ で切り出した開始位置（秒）。切り出していなければ 0
    "tempoBpm": round(globals().get("TEMPO_BPM", 0.0), 2) or None,  # ⑤ をとばしたときは null
    "model": "htdemucs_6s",
    "stems": STEMS,
}

# ファイル名に使えない文字を「_」にする
safe = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", TITLE).strip() or "song"
ZIP_PATH = os.path.join(WORK, f"{safe}_stems.zip")
with zipfile.ZipFile(ZIP_PATH, "w", compression=zipfile.ZIP_STORED) as z:  # STORED ＝ 圧縮しない
    z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
    for s in STEMS:
        for key in ("file", "midi"):
            if s[key]:
                z.write(os.path.join(STEM_DIR, s[key]), s[key])

with zipfile.ZipFile(ZIP_PATH) as z:
    print("ZIP の中身:", ", ".join(z.namelist()))
print(f"{os.path.basename(ZIP_PATH)}（{os.path.getsize(ZIP_PATH) / 1e6:.1f}MB）をダウンロードします…")
files.download(ZIP_PATH)
print("\n【完了】アプリでこの ZIP を読み込んでください。")
""")

# ---------------------------------------------------------------------------
md(r"""
## ⑦（任意）ギターだけダウンロード
前のバージョンと同じように、ギターのファイルだけがほしいときに使います。
- **guitar.mid**（小さいのですぐ終わります）→ アプリで「MIDIを読み込む」
- **guitar.wav**（1分で約 3.8MB）→ アプリで音声として読み込んで解析・再生
  - ブラウザが「複数のファイルのダウンロード」を止めることがあるので、セルを分けてあります
""")
code(r"""
#@title ⑦-1 guitar.mid をダウンロード（任意）
GUITAR_MID = os.path.join(STEM_DIR, "guitar.mid")
if os.path.exists(GUITAR_MID):
    files.download(GUITAR_MID)
else:
    print("guitar.mid がありません（⑤ をまだ実行していないか、ギターが無音でした）。")
""")
code(r"""
#@title ⑦-2 guitar.wav をダウンロード（任意）
GUITAR_WAV = os.path.join(STEM_DIR, "guitar.wav")
if os.path.exists(GUITAR_WAV):
    files.download(GUITAR_WAV)
else:
    print("guitar.wav がありません（ギターが無音でした。④ の無音のしきい値を小さくしてやり直せます）。")
""")

md(r"""
---
### 困ったとき
- **「セッションがクラッシュしました」/ メモリ不足**：③ で範囲を短く（60秒くらい）してから ④ をやり直す
- **GPU の使用上限に達した**：CPU のままでも動きます（遅いだけ）。①からやり直してください
- **別の曲をやりたい**：② からやり直せば OK（① はやり直さなくてよい）
- **動画が読み込めない**：音が入っていない動画かもしれません。iPhone なら「写真」アプリから書き出した MP4 / MOV を使ってください
- **ギターなのに「無音」になる / ギターが「その他」や「ピアノ」に入る**：`htdemucs_6s` はギターとピアノの分け方が少し苦手です。
  ④ の **無音のしきい値** を 0.002 くらいに下げてやり直すか、アプリで「その他」のパートも聞いてみてください
- **ギター以外の音が混ざる / 音が多すぎる**：⑤ の onset_しきい値 を 0.6〜0.7 に上げて ⑤ と ⑥ だけやり直す
- **ZIP が大きすぎて iPhone でダウンロード・読み込みできない**：③ で範囲を短くするか、⑦ でギターだけをダウンロードする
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

text = json.dumps(nb, ensure_ascii=False, indent=1) + "\n"
OUT.write_text(text, encoding="utf-8")
print("wrote", OUT)
if PUBLIC_COPY.parent.is_dir():
    PUBLIC_COPY.write_text(text, encoding="utf-8")
    print("wrote", PUBLIC_COPY)
