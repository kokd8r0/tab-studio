// 初めて開いたときの案内（5ステップ）と、いつでも開けるヘルプ
import { useState, type ReactNode } from 'react';

export const ONBOARD_KEY = 'tab-studio-onboarded-v1';

const STEPS: { icon: string; title: string; body: string }[] = [
  { icon: '🎸', title: 'TAB Studioへようこそ！', body: '音源からギターやベースのTAB譜を作ったり、持っているTAB譜を読み込んだりして、再生しながら練習できるアプリです。' },
  { icon: '♪', title: 'まずは曲を読み込もう', body: '音声ファイルや、スマホで撮った動画から読み込めます。TAB譜を持っているときは、テキスト・Guitar Pro・MusicXML・写真/PDFからも読み込めます。' },
  { icon: '✎', title: 'TAB譜を確認しよう', body: '「解析する」を押すと、AIが音を拾ってTAB譜にします。ちがう音は数字をタップして直せます。赤い枠はAIが迷った音です。' },
  { icon: '▶', title: '実際に弾いてみよう', body: 'TAB譜の音・原曲・両方を選んで再生できます。速さを落としたり、小節をくり返したり、メトロノームに合わせたりできます。' },
  { icon: '⤓', title: '自分の曲を保存しよう', body: '作った曲はこの端末に自動で保存されます。PDFやMusicXMLに書き出したり、作業ファイルで別の端末に移したりもできます。' },
];

export function Onboarding({ onDone }: { onDone: () => void }) {
  const [i, setI] = useState(0);
  const s = STEPS[i];
  const last = i === STEPS.length - 1;
  return (
    <div className="modal onbmodal" role="dialog" aria-label="はじめてガイド">
      <div className="sheet onb">
        <div className="row between">
          <span className="muted small">
            {i + 1} / {STEPS.length}
          </span>
          <button className="linkbtn" onClick={onDone}>
            スキップ
          </button>
        </div>
        <div className="onbicon" aria-hidden>
          {s.icon}
        </div>
        <h2>{s.title}</h2>
        <p>{s.body}</p>
        <div className="dots" aria-hidden>
          {STEPS.map((_, k) => (
            <span key={k} className={k === i ? 'on' : ''} />
          ))}
        </div>
        <div className="row onbbtns">
          {i > 0 && (
            <button className="sub" onClick={() => setI(i - 1)}>
              もどる
            </button>
          )}
          <button className="primary grow" onClick={() => (last ? onDone() : setI(i + 1))}>
            {last ? 'TAB Studioを始める' : '次へ'}
          </button>
        </div>
      </div>
    </div>
  );
}

const SECTIONS: { title: string; sub: string; body: ReactNode }[] = [
  {
    title: 'TAB Studioの基本',
    sub: 'できること・画面の見方',
    body: (
      <>
        <p>下のタブで画面を切り替えます。</p>
        <ul>
          <li>
            <b>ホーム</b>：新しい曲を作る・TAB譜を読み込む・最近の曲
          </li>
          <li>
            <b>制作</b>：音源の読み込み → 解析 → TAB譜の編集
          </li>
          <li>
            <b>練習</b>：TAB譜／コード譜・再生・くり返し・メトロノーム・パートの音量・チューナー
          </li>
          <li>
            <b>ライブラリ</b>：保存した曲と書き出し
          </li>
        </ul>
        <p>右上の ⚙ で楽器・チューニング・テンポなど、？ でこのヘルプが開きます。</p>
      </>
    ),
  },
  {
    title: '音源の読み込み',
    sub: '音声・動画・パート分けしたZIP',
    body: (
      <>
        <p>MP3・M4A・WAV などの音声と、MOV・MP4 の動画（音だけ取り出します）が読み込めます。</p>
        <p>
          歌やドラムが入った曲は、先にパートに分けると精度が上がります。Google Colab（無料）で「ボーカル・ドラム・ベース・ギター・ピアノ・その他」に分けられます。下の「Colabのノートブックを保存」で保存して、Colab
          でアップロードして上から順に ▶ を押すと <code>曲名_stems.zip</code> ができます。そのZIPを解凍せずに読み込んでください。
        </p>
      </>
    ),
  },
  {
    title: 'TAB譜の読み込み',
    sub: 'テキスト・Guitar Pro・MusicXML・写真',
    body: (
      <>
        <ul>
          <li>
            <b>テキスト</b>：ネットの e|--3--5--| のようなTAB譜を貼り付けます。縦線で区切った1マスを1小節として、数字の位置からリズムを決めます。
          </li>
          <li>
            <b>Guitar Pro（.gp .gp3〜5 .gpx）・MusicXML</b>：リズムもそのまま読み込みます。パートが複数あれば選べます。くり返し記号は展開しません。
          </li>
          <li>
            <b>写真・PDF</b>：Claude が画像を読んでTAB譜に書き起こします。claude.ai の中で開いたときだけ使え、見ている人の Claude の利用分を使います。読み間違いがあるので、聴きながら直してください。
          </li>
        </ul>
        <p>読み込んだTAB譜も、編集・再生・練習がそのままできます。音源と組み合わせると、TAB譜を音源に自動で合わせます（先にTAB譜・あとから音源、どちらの順でもOK）。テンポのちがいや前の余白、テンポの揺れにも合わせます。ずれていたら「合わせる前に戻す」で戻せて、⚙ の「TAB譜を音源に合わせる」でもう一度試せます。パートに分けた音源なら、TAB譜の楽器のパートで合わせるので確実です。</p>
      </>
    ),
  },
  {
    title: '音源の解析',
    sub: '範囲・設定・単音モード',
    body: (
      <>
        <p>「解析する」でAI（Spotify の Basic Pitch）が音を拾い、弦とフレットを自動で決めます。範囲を決めるとその部分だけ、「曲全体」なら自動で区切って最後まで解析します（数分かかります）。</p>
        <ul>
          <li>
            <b>音の拾いやすさ</b>：多めにすると小さな音も拾いますが、まちがいも増えます。
          </li>
          <li>
            <b>単音モード</b>：同時に鳴る音を1つだけにします。ベースのときは自動でオンになります。
          </li>
          <li>設定を変えたあとは「この設定で作り直す」ですぐ作り直せます（AIを動かし直しません）。</li>
        </ul>
      </>
    ),
  },
  {
    title: 'コード譜',
    sub: '音源からコード進行と押さえ方',
    body: (
      <>
        <p>「制作」の解析画面か、「練習」の「コード譜」から作れます。拍ごとの響きからコードを当てて、小節ごとの表にします。今のコードと次のコードの押さえ方も出ます（ベースはルート・5度・オクターブの形）。</p>
        <ul>
          <li>パートに分けた音源だと、歌とドラムを抜いて判断するので精度が上がります。</li>
          <li>メジャー・マイナー・セブンスはだいたい当たります。テンションの多いコードや細かく変わる所は苦手です。</li>
          <li>
            <b className="red">赤</b>は自信のないコードです。タップすると、ほかの候補や自分で選んだコードに直せます。
          </li>
          <li>小節線がずれているときは、⚙ の「テンポと小節線」で合わせてから作り直してください。カポを付けると、押さえ方はカポから数えた形になります。</li>
        </ul>
      </>
    ),
  },
  {
    title: 'TAB譜の編集',
    sub: '音の修正・追加・範囲選択',
    body: (
      <ul>
        <li>数字をタップすると、下に編集パネルが出ます。フレット・弦・タイミング・長さを直したり、消したりできます。</li>
        <li>
          手で直した音は<b className="blue">青</b>になり、自動の決め直しでも変わりません。<b className="red">赤い枠</b>はAIの自信がない音で、「要確認」で順番に見直せます。
        </li>
        <li>「＋ 音」を押してから弦をタップすると、音を書き足せます。</li>
        <li>「範囲」を押して譜面をなぞると、まとめてずらす・拍に合わせる・消す・くり返し練習ができます。</li>
      </ul>
    ),
  },
  {
    title: '再生と練習',
    sub: '速さ・くり返し・メトロノーム',
    body: (
      <ul>
        <li>下の再生バーで「TAB（TAB譜の音）・原曲・両方」を選びます。速さは押すたびに 50% → 75% → 100%。</li>
        <li>オレンジの線のつまみを動かすと、そこから再生できます。</li>
        <li>「くり返し」で小節を決めてループ。段階練習にすると 50% → 75% → 100% と速くなります。</li>
        <li>「隠して弾く」にすると、まだ弾いていない数字が「?」になります。</li>
        <li>パートを読み込んだときは「パートの音量」で、ギターだけ消す・ドラムだけ流すなどができます。</li>
      </ul>
    ),
  },
  {
    title: '楽器とチューニング',
    sub: 'ギター・ベース・カポ・テンポ',
    body: (
      <ul>
        <li>⚙ で ギター／ベース（4弦・5弦）、チューニング、カポを選べます。変えたら編集画面の「…」→「弦・フレットを決め直す」で今の音も合わせます。</li>
        <li>テンポと「1小節目の頭」を合わせると、小節線が曲に合います。「自動で合わせる」でも推定できます。</li>
        <li>⚙ にチューナーもあります（マイクを使います）。</li>
      </ul>
    ),
  },
  {
    title: '保存と書き出し',
    sub: 'PDF・MusicXML・音声・作業ファイル',
    body: (
      <ul>
        <li>編集した内容は、この端末（このブラウザ）に自動で保存されます。ライブラリから開けます。</li>
        <li>PDF・MusicXML（楽譜ソフト用）・音声・パートごとの音声に書き出せます。</li>
        <li>別の端末に移すときは「作業ファイル（.json）」を保存して、移した先で読み込みます。</li>
      </ul>
    ),
  },
  {
    title: 'うまくいかないとき',
    sub: '読み込めない・音がちがう・音が出ない',
    body: (
      <ul>
        <li>
          <b>音が出ない</b>：iPhoneの消音スイッチ（マナーモード）を切って、音量を上げてください。
        </li>
        <li>
          <b>解析結果がちがう</b>：パートに分けた音で解析する、範囲を短くする、「音の拾いやすさ」を変える、を試してください。
        </li>
        <li>
          <b>大きい動画が読み込めない</b>：iPhoneでは数百MBの動画は止まることがあります。短く切るか、音声だけにしてから読み込んでください。
        </li>
        <li>
          <b>保存した曲が見つからない</b>：曲は開いたブラウザごとに保存されます。別の端末やブラウザでは、作業ファイルで移してください。
        </li>
        <li>
          <b>写真の読み取りが使えない</b>：claude.ai の中で開いているか確かめてください。許可を断ったときは、ページを開き直すともう一度聞かれます。
        </li>
      </ul>
    ),
  },
];

export function HelpPage({ onClose, onReplayGuide, extra }: { onClose: () => void; onReplayGuide: () => void; extra?: ReactNode }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="modal" role="dialog" aria-label="ヘルプ">
      <div className="sheet tall helpsheet">
        <div className="sheethead">
          <h2>ヘルプ</h2>
          <button className="iconbtn" onClick={onClose} aria-label="閉じる">
            ✕
          </button>
        </div>
        <ul className="helplist">
          {SECTIONS.map((s, i) => (
            <li key={s.title} className={open === i ? 'open' : ''}>
              <button className="helphead" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
                <span className="hnum">{String(i + 1).padStart(2, '0')}</span>
                <span className="ttext">
                  <b>{s.title}</b>
                  <small>{s.sub}</small>
                </span>
                <span className="chev">{open === i ? '⌃' : '›'}</span>
              </button>
              {open === i && (
                <div className="helpbody">
                  {s.body}
                  {i === 1 && extra}
                </div>
              )}
            </li>
          ))}
        </ul>
        <button className="sub wide" onClick={onReplayGuide}>
          はじめてガイドをもう一度見る
        </button>
      </div>
    </div>
  );
}
