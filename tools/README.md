# tools/ — 検証用スクリプト

| ファイル | 内容 | 必要なもの |
|---|---|---|
| `sim.js` | モデム本体を Node 上で動かし、通信路(雑音・残響・時計のずれ・手の揺れ)を模擬して成功率を測る | Node.js 18 以上 |
| `e2e.js` | ヘッドレス Chromium でページを実際に開き、送信から受信までを画面操作で確かめる | Node.js 18 以上、Playwright、Chromium |

どちらもリポジトリ直下の `ultrasonic-text.html` を対象にします。
設計の経緯やテスト結果の読み方は [`docs/DESIGN.md`](../docs/DESIGN.md) を参照してください。

## sim.js(通信路シミュレーション)

`ultrasonic-text.html` の `<script id="modem-core">` を取り出して Node で実行します。
モデム部分は DOM や Web Audio に依存していないので、ブラウザなしで同じコードを試せます。

```sh
node tools/sim.js            # 全項目(約2分)
node tools/sim.js clean      # 項目を1つだけ実行
HTML=path/to/other.html node tools/sim.js awgn   # 別の HTML を試す
```

| 項目 | 内容 | 試行 |
|---|---|---|
| `clean` | 雑音なし。シンボル長2種 × モード3種 × 1 / 15 / 100 / 1023 バイト | 各1回 |
| `awgn` | 白色雑音のみ。帯域内 SNR 0 / 3 / 6 / 9 / 12 dB、100 バイト | 各20回 |
| `room` | 離散反射 + 指数減衰する拡散残響(直接波比 約 −6 dB と 約 0 dB)+ 時計のずれ + 雑音、200 バイト | 各8回 |
| `motion` | 手の揺れ(±50 / ±100 ppm、1Hz)と移動(300 / 600 ppm)、標準モード、300 バイト | 各6回 |
| `clock` | 時計のずれ −200 / +100 ppm で最長 1023 バイト。推定した ppm も表示 | 各1回 |
| `false` | 雑音だけを60秒流し、誤って同期を検出しないか | 1回 |

出力の見方:

- `3dB:18/20` は「帯域内 SNR 3dB で20回中18回、本文まで正しく受信できた」という意味です。
- `MER` は差動検波後の変調誤差比です。QPSK では、位相がまったくランダムでも約 7dB になるため、
  7〜9dB は「ほぼ崩れている」と読んでください。
- SNR は「使用帯域 1875Hz に入る雑音」に対する信号電力の比です。白色雑音の強さはこの定義から逆算しています。

乱数は固定シードなので、同じ HTML なら毎回同じ結果になります。
ただし、実行する項目の組み合わせによって乱数の使われ方が変わります。
そのため、`all` で流したときと単独で流したときとでは数値が少しずれます。

ほかのスクリプトから部品として使うこともできます。

```js
const { Modem, runOnce, reverbTaps, randBytes } = require('./tools/sim.js');
const r = runOnce({ bytes: randBytes(200), mode: 1, prof: 0, snr: 12, eps: 100e-6, taps: [[0, 1], ...reverbTaps(0.03, 0.2)] });
console.log(r.ok, r.fr && r.fr.mer);
```

`runOnce` の引数は次のとおりです。

- `mode`: 0=堅牢 / 1=標準 / 2=高速
- `prof`: 0=長シンボル / 1=短シンボル
- `snr`: 帯域内 SNR(dB)。99 以上なら雑音なし
- `eps`: 時計のずれ(一定)
- `epsAt`: 時刻 → ずれ の関数(揺れや移動)
- `taps`: `[遅延サンプル, 振幅]` の配列(残響)
- `thr`: 同期しきい値

## e2e.js(ブラウザでの送受信テスト)

本物の Chromium で、Web Audio・AudioWorklet・画面操作まで含めて確かめます。
音はスピーカーに出さず、ページ内でつないだ経路で受信器に戻します。

準備:

```sh
npm install playwright          # まだ入っていない場合
npx playwright install chromium
```

実行(HTTP サーバはリポジトリ直下で起動します):

```sh
python3 -m http.server 8765 &   # E2E_URL を変えれば別ポートでも可
node tools/e2e.js digital                     # デジタルループバック(18通り)
node tools/e2e.js acoustic 0.05 0.005         # 擬似音響経路: 減衰 0.05、雑音振幅 0.005(帯域内 SNR 約15dB)
node tools/e2e.js acoustic 0.05 0.01          # 同、雑音を2倍(SNR 約10dB)
node tools/e2e.js guard                       # 自己受信 OFF で自分の送信を無視するか
node tools/e2e.js abort                       # 送信中止
node tools/e2e.js digital out.png             # 最後の引数が *.png なら、終了時の画面を保存
E2E_URL=http://localhost:8000/ultrasonic-text.html node tools/e2e.js digital
```

| シナリオ | 内容 | 合格条件 |
|---|---|---|
| `digital` | シンボル長2種 × モード3種 × 3文(日本語・絵文字を含む) | 最新のログが「受信」で、本文が送信文と一致 |
| `acoustic` | 遅延37ms → 19.1kHz 以上を −8dB → 反射(4ms, 9ms)と拡散残響(時定数40ms)→ 減衰 → 白色雑音を加算 | 同上 |
| `guard` | デジタルループバック ON・自己受信 OFF で送信 | 送信ログ以外が増えない |
| `abort` | 300文字を送信し、1.5秒後に中止 | 送信状態が解除され、ボタンが「送信」に戻る |

各行には「送信完了から受信ログが出るまでの遅延」と、受信器が出した品質の値(SNR・MER・同期相関・時計のずれ)も表示します。

### 注意

- **ダミーマイクのビープ**: `--use-fake-device-for-media-stream` のダミーマイクは、周期的にビープ(矩形波)を鳴らします。
  その倍音が 18〜20kHz 帯に入るため、`acoustic` では受信開始直後にマイクを切り離しています
  (残したいときは `KEEP_MIC=1`)。`digital` ではマイクをつないだままです。
  このため、デジタルループバックでも SNR が「60超」と「27dB 前後」を行き来することがあります。
- **実時間で動く**: 音声は実時間で処理されるので、`digital` / `acoustic` は1回20秒前後かかります。
  重い処理と同時に動かすと音が途切れ、失敗が混じることがあります。
- **結果は毎回少し変わる**: `acoustic` の残響はブラウザ内の `Math.random()` で毎回作り直します。
  境界付近の条件(例: 短シンボル+高速で SNR 15dB)では、実行ごとに成否が入れ替わります。
- テストはページのグローバル変数 `S`・`els`・`receiver` を直接読み書きします。
  UI のスクリプトでこれらの名前を変えたときは、`e2e.js` も合わせて直してください。
- シンボル長・モードの選択ボタンは `display: none` のラジオボタンです。
  そのため Playwright の `check()` ではなく、`checked` を設定してから `input` イベントを送っています。
