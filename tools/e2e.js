// ヘッドレスChromiumで、シンボル長×モードの全組み合わせを送受信して検証する
//   node tools/e2e.js digital                  デジタルループバック
//   node tools/e2e.js acoustic [atten] [noise]   擬似音響チャネル(遅延+高域減衰+残響+雑音)
//   node tools/e2e.js long                     デジタルループバックで長文(約1.8KB = 8パケット)
//   node tools/e2e.js long-acoustic [atten] [noise]   擬似音響チャネルで長文
//   node tools/e2e.js guard                    自己受信OFFで自分の送信を無視するか
//   node tools/e2e.js abort                    送信中止(残りのパケットが再生されないこと)
//   最後の引数を *.png にすると、終了時の画面を保存する
// 事前にリポジトリ直下で HTTP サーバを起動しておく(例: python3 -m http.server 8765)。
// URL は環境変数 E2E_URL で変更できる。
const { chromium } = require('playwright');
const URL = process.env.E2E_URL || 'http://localhost:8765/ultrasonic-text.html';
const scenario = process.argv[2] || 'digital';
// 音の経路: digital(デジタルループバック)か acoustic(擬似音響経路)。long / long-acoustic は長文を送る
const channel = scenario === 'long' ? 'digital' : scenario === 'long-acoustic' ? 'acoustic' : scenario;

const TEXTS = scenario.startsWith('long')
  // 行番号入りにして、パケットの順番の取り違えも本文の不一致で分かるようにする
  ? [Array.from({ length: 30 }, (_, i) => `${i + 1}行目: 超音波パケット通信の試験です。ABC`).join('\n')]
  : [
    'こんにちは、超音波通信のテストです。Hello!',
    'A',
    '日本語テキスト🎵 123 — 句読点、「かぎ括弧」も。',
  ];

(async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(URL);

  const pick = (name, v) => page.evaluate(([name, v]) => {
    const r = document.querySelector(`input[name=${name}][value="${v}"]`);
    r.checked = true; r.dispatchEvent(new Event('input', { bubbles: true }));
  }, [name, v]);
  const lastLog = () => page.evaluate(() => {
    const li = document.querySelector('#log li');
    return { cls: li.className, msg: li.querySelector('.msg').textContent, meta: li.querySelector('.meta')?.textContent || '' };
  });
  const logCount = () => page.evaluate(() => document.querySelectorAll('#log li').length);

  if (channel === 'digital' || channel === 'guard' || channel === 'abort') {
    if (scenario !== 'guard') await page.check('#digiLoop');
  } else {
    await page.click('#rxBtn'); await page.waitForTimeout(300); await page.click('#rxBtn');
    await page.evaluate(opts => {
      const ctx = S.ctx;
      const delay = ctx.createDelay(1); delay.delayTime.value = 0.037;
      const shelf = ctx.createBiquadFilter(); shelf.type = 'highshelf'; shelf.frequency.value = 19100; shelf.gain.value = -8;
      const atten = ctx.createGain(); atten.gain.value = opts.atten;
      // 残響: 直接波 + 反射(4ms, 9ms) + 指数減衰拡散音(時定数40ms)
      const len = Math.round(0.4 * ctx.sampleRate);
      const ir = ctx.createBuffer(1, len, ctx.sampleRate), d = ir.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (0.04 * ctx.sampleRate)) * 0.03;
      d[0] = 1; d[192] += 0.5; d[432] -= 0.35;
      const conv = ctx.createConvolver(); conv.normalize = false; conv.buffer = ir;
      S.txOut.connect(delay).connect(shelf).connect(conv).connect(atten).connect(S.rxIn);
      const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), nd = nb.getChannelData(0);
      for (let i = 0; i < nd.length; i++) nd[i] = (Math.random() * 2 - 1) * opts.noise;
      const ns = ctx.createBufferSource(); ns.buffer = nb; ns.loop = true; ns.connect(S.rxIn); ns.start();
    }, { atten: +(process.argv[3] || 0.05), noise: +(process.argv[4] || 0.02) });
  }

  await page.click('#rxBtn');
  await page.waitForTimeout(500);
  // Chromium のダミーマイクは周期的にビープ(矩形波)を出し、その倍音が18〜20kHz帯に入るため切り離す
  if (channel === 'acoustic' && !process.env.KEEP_MIC) await page.evaluate(() => { if (S.micSrc) S.micSrc.disconnect(); });
  // 受信器のイベントを記録する(abort で、中止後に同期が増えないことを確かめる)
  await page.evaluate(() => {
    const orig = receiver.onEvent;
    window.__ev = [];
    receiver.onEvent = ev => { if (ev.type !== 'rho' && ev.type !== 'progress') window.__ev.push(ev.type); orig(ev); };
  });

  if (scenario === 'guard') {
    // 自己受信OFF + デジタルループバックON → 何も受信しないこと
    await page.check('#digiLoop');
    await page.uncheck('#selfRx');
    const n0 = await logCount();
    await page.fill('#txText', 'guard test');
    await page.click('#sendBtn');
    await page.waitForFunction(() => !S.sending, null, { timeout: 60000, polling: 100 });
    await page.waitForTimeout(800);
    const n1 = await logCount();
    const l = await lastLog();
    console.log(n1 === n0 + 1 && l.cls.includes('tx') ? 'PASS guard (自己受信を無視)' : `FAIL guard ${JSON.stringify(l)}`);
  } else if (scenario === 'abort') {
    // 堅牢・長シンボルで 900 バイト = 4 パケット(約12秒)。1パケット目の途中で中止する
    await pick('prof', 0); await pick('mode', 0);
    await page.fill('#txText', 'あ'.repeat(300));
    await page.click('#sendBtn');
    await page.waitForTimeout(1500);
    await page.click('#sendBtn');                // 送信中止
    await page.waitForTimeout(11000);            // 残りの3パケットが鳴っていれば同期が増え、最後に「パケット欠落」が出る
    const st = await page.evaluate(() => ({ sending: !!S.sending, rx: receiver.state, btn: els.sendBtn.textContent,
      syncs: window.__ev.filter(t => t === 'sync').length, events: window.__ev.join(',') }));
    const items = await page.evaluate(() => [...document.querySelectorAll('#log li')].slice(0, 3).map(li => li.className + ':' + li.querySelector('.msg').textContent.slice(0, 20) + ' ' + (li.querySelector('.meta')?.textContent || '').slice(0, 40)));
    console.log(!st.sending && st.btn === '送信' && st.syncs === 1 ? 'PASS abort' : 'FAIL abort', JSON.stringify(st), JSON.stringify(items));
  } else {
    let ok = 0, n = 0;
    for (let prof = 0; prof < 2; prof++) {
      for (let mode = 0; mode < 3; mode++) {
        await pick('prof', prof); await pick('mode', mode);
        for (const t of TEXTS) {
          n++;
          await page.fill('#txText', t);
          const info = await page.textContent('#txInfo');
          await page.click('#sendBtn');
          const t0 = Date.now();
          await page.waitForFunction(() => !S.sending, null, { timeout: 120000, polling: 50 });
          const tEnd = Date.now();
          // 受信ログが出るまでの遅延(送信終了から)
          await page.waitForFunction(() => { const li = document.querySelector('#log li'); return li && !li.className.includes('tx'); }, null, { timeout: 3000, polling: 20 }).catch(() => {});
          const lat = Date.now() - tEnd;
          // 複数パケットでは途中のパケットのエラーが先にログに出るので、組み立ての結果(受信 / パケット欠落)が出るまで待つ
          await page.waitForFunction(() => !S.rxMsg && receiver.state === 'search', null, { timeout: 8000, polling: 50 }).catch(() => {});
          const l = await lastLog();
          const pass = l.cls.includes('rx') && l.msg === t;
          if (pass) ok++;
          console.log(pass ? 'PASS' : 'FAIL', `prof${prof} mode${mode}`, `[${info}]`, `tx ${(tEnd - t0)}ms 遅延${lat}ms`, pass ? '' : JSON.stringify(l.msg.slice(0, 80)), '|', l.meta);
        }
      }
    }
    console.log(`${scenario}: ${ok}/${n}`);
  }
  const shot = process.argv[process.argv.length - 1];
  if (shot.endsWith('.png')) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: shot, fullPage: true });
  }
  if (errors.length) console.log('ERRORS:', errors);
  await browser.close();
})();
