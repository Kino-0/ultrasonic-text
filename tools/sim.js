// モデム本体を HTML から取り出して Node 上で通信路シミュレーションを行う
//   node tools/sim.js [all|clean|awgn|room|motion|clock|false|packet|long]
//   対象の HTML は既定でリポジトリ直下の ultrasonic-text.html(環境変数 HTML で変更可)
// 乱数は固定シードの線形合同法なので、同じ HTML なら毎回同じ結果になる。
// 送信はアプリと同じくパケット形式(バージョン1)。成否はメッセージ単位(全パケットがそろい CRC-32 が一致)で数える。
const fs = require('fs');
const path = require('path');
const HTML = process.env.HTML || path.join(__dirname, '..', 'ultrasonic-text.html');
const html = fs.readFileSync(HTML, 'utf8');
const src = html.match(/<script id="modem-core">([\s\S]*?)<\/script>/)[1];
const Modem = new Function(src + '\nreturn Modem;')();
const FS = Modem.FS;

let seed = 1;
const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => { const u = rand() || 1e-12, v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

/** 時間軸の伸縮(受信側クロックが (1+ε(t)) 倍速い/移動によるドップラー)。windowed-sinc 補間 */
function warp(x, epsAt) {
  const out = []; let t = 0; const HW = 24;
  for (let m = 0; t < x.length - 1; m++) {
    const i0 = Math.floor(t); let s = 0;
    for (let k = i0 - HW + 1; k <= i0 + HW; k++) {
      if (k < 0 || k >= x.length) continue;
      const d = t - k, w = 0.5 + 0.5 * Math.cos(Math.PI * d / HW);
      s += x[k] * (d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d)) * w;
    }
    out.push(s); t += 1 / (1 + epsAt(m / FS));
  }
  return Float64Array.from(out);
}
function convolve(x, taps) {
  const maxD = Math.max(...taps.map(t => t[0]));
  const y = new Float64Array(x.length + maxD);
  for (const [d, g] of taps) for (let i = 0; i < x.length; i++) y[i + d] += g * x[i];
  return y;
}
/** 指数減衰する拡散残響(振幅の時定数 rt 秒) */
function reverbTaps(rt, level) {
  const taps = [];
  for (let d = 48; d < rt * 3 * FS; d += 7) taps.push([d, level * gauss() * Math.exp(-d / (rt * FS)) * 0.25]);
  return taps;
}
const tapsDb = taps => 10 * Math.log10(taps.reduce((a, t) => a + t[1] ** 2, 0));

/** 送信フレームの列。raw なら旧形式(バージョン0)の1フレーム、そうでなければパケットに分けた全フレーム */
function txFrames(bytes, mode, prof, { raw = false, id = Math.floor(rand() * 65536) } = {}) {
  if (raw) return [Modem.buildFrame(bytes, mode, prof, 0)];
  return Modem.packetize(bytes, id).map(p => Modem.buildFrame(p, mode, prof));
}
/** フレームを PKT_GAP の無音でつなぐ */
function concatFrames(frames, gap = Modem.PKT_GAP) {
  const out = new Float32Array(frames.reduce((a, f) => a + f.length, 0) + gap * (frames.length - 1));
  let o = 0;
  for (const f of frames) { out.set(f, o); o += f.length + gap; }
  return out;
}

/**
 * 1回の送受信。bytes を送り、受信器のイベントを集める。
 *   frames: 送るフレーム列(省略時は bytes をパケットに分けて作る)/ raw: 旧形式の1フレームで送る
 *   drop: 無音に置き換える(=失われる)フレームの番号 / tail: 末尾に足す無音(秒)
 * ok は「'message' が届き、CRC-32 が一致し、本文が送信内容と同じ」。
 */
function runOnce({ bytes, mode, prof = 0, snr = 99, eps = 0, epsAt = null, taps = null, thr = 0.45,
  raw = false, frames = null, drop = [], gap = Modem.PKT_GAP, tail = 0.6 }) {
  const frs = frames || txFrames(bytes, mode, prof, { raw });
  let p = 0; const off = Modem.L + Modem.GAP, f0 = frs[0];   // 信号電力は最初のフレームの OFDM 部分で測る
  for (let i = off; i < f0.length; i++) p += f0[i] * f0[i];
  p /= (f0.length - off);
  const x = concatFrames(frs.map((f, k) => (drop.includes(k) ? new Float32Array(f.length) : f)), gap);
  let y = epsAt ? warp(x, epsAt) : eps ? warp(x, () => eps) : Float64Array.from(x);
  if (taps) y = convolve(y, taps);
  const pre = Math.floor((0.3 + 0.3 * rand()) * FS), post = Math.floor(tail * FS);
  const total = new Float32Array(pre + y.length + post);
  const bwFrac = 1875 / (FS / 2);                  // 白色雑音のうち使用帯域に入る割合
  const sigma = snr >= 99 ? 0 : Math.sqrt(p / (Math.pow(10, snr / 10) * bwFrac));
  for (let i = 0; i < total.length; i++) total[i] = (i >= pre && i < pre + y.length ? y[i - pre] : 0) + sigma * gauss();
  const events = [];
  const rx = new Modem.Receiver(ev => { if (ev.type !== 'rho' && ev.type !== 'progress') events.push(ev); });
  rx.threshold = thr;
  for (let i = 0; i < total.length; i += 2048) rx.push(total.subarray(i, i + 2048), i);
  const frameEvs = events.filter(e => e.type === 'frame');
  const fr = frameEvs[frameEvs.length - 1];        // 品質の表示用(最後のフレーム)
  const msg = events.find(e => e.type === 'message');
  const ok = !!(msg && msg.ok && msg.prof === prof && bytes && Buffer.from(msg.bytes).equals(Buffer.from(bytes)));
  const pkts = events.filter(e => e.type === 'packet' && !e.dup).length;
  return { ok, fr, msg, events, pkts, nFrames: frs.length };
}

const enc = s => new TextEncoder().encode(s);
const randBytes = n => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
module.exports = { Modem, runOnce, txFrames, concatFrames, reverbTaps, randBytes, enc, gauss, rand, FS, tapsDb };
if (require.main !== module) return;

const which = process.argv[2] || 'all';
const PN = ['長', '短'];
const trials = (n, fn) => { let ok = 0; for (let i = 0; i < n; i++) if (fn()) ok++; return `${ok}/${n}`; };

if (which === 'all' || which === 'clean') {
  console.log('== クリーン(雑音なし)');
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [];
    for (const n of [1, 15, 100, 1023]) {
      const r = runOnce({ bytes: n === 15 ? enc('こんにちは') : randBytes(n), mode, prof });
      row.push(`${n}B${r.nFrames > 1 ? `(${r.nFrames}パケット)` : ''}:${r.ok ? 'OK' : 'NG'}(MER${r.fr ? r.fr.mer.toFixed(0) : '-'})`);
    }
    console.log(`${PN[prof]} mode${mode}: ${row.join(' ')}`);
  }
}
if (which === 'all' || which === 'awgn') {
  console.log('== AWGN 帯域内SNR vs 成功率(100バイト, 各20回)');
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [0, 3, 6, 9, 12].map(snr => `${snr}dB:${trials(20, () => runOnce({ bytes: randBytes(100), mode, prof, snr }).ok)}`);
    console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
  }
}
if (which === 'all' || which === 'room') {
  console.log('== 室内模擬(反射+拡散残響) + クロック差 + 雑音(200バイト, 各8回)');
  const disc = [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2]];
  for (const [lvl, rt] of [[0.2, 0.03], [0.35, 0.04]]) {
    const room = [...disc, ...reverbTaps(rt, lvl)];
    console.log(`-- 拡散残響/直接波 = ${tapsDb(room.slice(4)).toFixed(1)} dB, 振幅減衰 ${rt * 1000} ms`);
    for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
      const row = [[20, 0], [15, 60e-6], [12, -100e-6]].map(([snr, eps]) =>
        `${snr}dB/${(eps * 1e6).toFixed(0)}ppm:${trials(8, () => runOnce({ bytes: randBytes(200), mode, prof, snr, eps, taps: room }).ok)}`);
      console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
    }
  }
}
if (which === 'all' || which === 'motion') {
  console.log('== 移動・手の揺れ(300バイト=2パケット 標準, 18dB, 軽い残響, 各6回)');
  const taps = [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.15)];
  const cases = [['静止+100ppm', () => 100e-6], ['揺れ±50ppm@1Hz', t => 50e-6 * Math.sin(2 * Math.PI * t)],
    ['揺れ±100ppm@1Hz', t => 100e-6 * Math.sin(2 * Math.PI * t)], ['移動 300ppm(10cm/s)', () => 300e-6], ['移動 600ppm(20cm/s)', () => -600e-6]];
  for (let prof = 0; prof < 2; prof++) {
    const row = cases.map(([name, fn]) => `${name}:${trials(6, () => runOnce({ bytes: randBytes(300), mode: 1, prof, snr: 18, epsAt: fn, taps }).ok)}`);
    console.log(`${PN[prof]}: ${row.join('  ')}`);
  }
}
if (which === 'all' || which === 'clock') {
  // 送信側はパケット(最大237バイト)で送るが、受信側は旧形式の最長フレームも受け付けるので、それで追従を確かめる
  console.log('== クロック差 + 最長フレーム(旧形式 v0 の1フレーム 1023バイト, 15dB)');
  for (let prof = 0; prof < 2; prof++) {
    const row = [];
    for (const eps of [-200e-6, 100e-6]) for (const mode of [0, 1, 2]) {
      const r = runOnce({ bytes: randBytes(1023), mode, prof, snr: 15, eps, raw: true });
      row.push(`${(eps * 1e6).toFixed(0)}ppm/m${mode}:${r.ok ? 'OK' : 'NG'}(推定${r.fr ? r.fr.ppm.toFixed(0) : '-'})`);
    }
    console.log(`${PN[prof]}: ${row.join(' ')}`);
  }
}
if (which === 'all' || which === 'false') {
  console.log('== 誤検出(雑音のみ60秒)');
  let syncs = 0, maxRho = 0;
  const rx = new Modem.Receiver(ev => { if (ev.type === 'sync') syncs++; if (ev.type === 'rho') maxRho = Math.max(maxRho, ev.value); });
  const buf = new Float32Array(2048);
  for (let i = 0; i < 60 * FS; i += 2048) { for (let k = 0; k < 2048; k++) buf[k] = 0.01 * gauss(); rx.push(buf, i); }
  console.log(`同期検出=${syncs} 雑音時の最大ρ=${maxRho.toFixed(3)}`);
}
if (which === 'all' || which === 'packet') {
  console.log('== パケット分割と組み立て(機能確認)');
  let pass = 0, fail = 0;
  const check = (name, cond, info = '') => { if (cond) pass++; else fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? ' ' + info : ''}`); };
  const types = r => r.events.map(e => e.type).filter(t => t !== 'sync' && t !== 'header' && t !== 'packet').join(',');

  check('CRC-32 の検査値 "123456789" = 0xCBF43926', Modem.crc32(enc('123456789')) === 0xcbf43926);
  // 分割: 最後以外は 6+231 バイト、最後は残り。並べ直すと元に戻る
  let splitOk = true;
  for (const n of [1, 226, 227, 228, 231, 1000, 5000]) {
    const msg = randBytes(n), pk = Modem.packetize(msg, 0xbeef), cnt = Modem.messagePackets(n);
    const parsed = pk.map(Modem.parsePacket);
    const joined = Buffer.concat(parsed.map(q => Buffer.from(q.data)));
    const good = pk.length === cnt && pk.slice(0, -1).every(q => q.length === Modem.PKT_HDR + Modem.PKT_DATA)
      && parsed.every((q, i) => q.id === 0xbeef && q.seq === i && q.total === cnt)
      && joined.length === n + 4 && joined.subarray(0, n).equals(Buffer.from(msg)) && joined.readUInt32BE(n) === Modem.crc32(msg)
      && concatFrames(pk.map(q => Modem.buildFrame(q, 1, 0))).length === Modem.messageSamples(n, 1, 0);
    if (!good) { splitOk = false; console.log(`  分割の不一致: ${n} バイト`); }
  }
  check('分割・ヘッダ・CRC-32 の位置・所要サンプル数(1〜5000バイト)', splitOk);
  check(`最大長 ${Modem.MAX_MSG} バイト = ${Modem.MAX_PKTS} パケット、それを超えると拒否`,
    Modem.messagePackets(Modem.MAX_MSG) === Modem.MAX_PKTS && (() => { try { Modem.packetize(new Uint8Array(Modem.MAX_MSG + 1), 0); return false; } catch (e) { return true; } })());

  // 雑音なしの通信路で、境目の長さを全組み合わせで送る(227B=1パケットちょうど、228B=最後のパケットが1バイト)
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [1, 227, 228, 1000].map(n => { const r = runOnce({ bytes: randBytes(n), mode, prof }); return `${n}B/${r.nFrames}pkt:${r.ok ? 'OK' : 'NG'}`; });
    check(`クリーン ${PN[prof]} ${Modem.MODES[mode].name}`, row.every(x => x.endsWith('OK')), row.join(' '));
  }
  {
    const msg = randBytes(500), r = runOnce({ bytes: msg, mode: 1, raw: true });
    check('旧形式(v0)の1フレームも1メッセージとして受信', r.ok && r.msg.ver === 0, types(r));
  }
  {
    const pk = Modem.packetize(enc('バージョン2の後に続くメッセージ'), 7);
    const frames = [Modem.buildFrame(pk[0], 1, 0, 2), Modem.buildFrame(pk[0], 1, 0)];
    const r = runOnce({ bytes: enc('バージョン2の後に続くメッセージ'), mode: 1, frames });
    const err = r.events.find(e => e.type === 'error');
    check('未対応のバージョン(v2)はヘッダで止め、直後のフレームは受信', r.ok && err && /バージョン/.test(err.reason) && r.events.filter(e => e.type === 'frame').length === 1, types(r));
  }
  {
    const msg = randBytes(1000), r = runOnce({ bytes: msg, mode: 1, drop: [2] });
    const inc = r.events.find(e => e.type === 'incomplete');
    check('途中のパケットが欠けたら、最後のパケットの時点で欠落を報告', !r.msg && inc && inc.missing.join() === '2' && /最後/.test(inc.reason), types(r));
  }
  {
    const msg = randBytes(1000), r = runOnce({ bytes: msg, mode: 1, drop: [4], tail: 8 });
    const inc = r.events.find(e => e.type === 'incomplete');
    check('最後のパケットが欠けたら、時間切れで欠落を報告', !r.msg && inc && inc.missing.join() === '4' && /時間切れ/.test(inc.reason), types(r));
  }
  {
    const a = randBytes(600), b = randBytes(300);
    const frames = [...txFrames(a, 1, 1), ...txFrames(b, 1, 1)];   // a は3パケット、b は2パケット
    const r = runOnce({ bytes: b, mode: 1, prof: 1, frames, drop: [2] });
    const inc = r.events.find(e => e.type === 'incomplete');
    check('最後が欠けたまま次のメッセージが来たら、前のメッセージの欠落を報告して次を受信',
      r.ok && inc && inc.missing.join() === '2' && r.events.indexOf(inc) < r.events.indexOf(r.msg), types(r));
  }
  {
    const msg = randBytes(700), pk = Modem.packetize(msg, 0x4242);
    pk[1][Modem.PKT_HDR + 10] ^= 0x01;                     // データを1ビット変える(CRC-16 は改ざん後の内容で付く)
    const r = runOnce({ bytes: msg, mode: 1, frames: pk.map(q => Modem.buildFrame(q, 1, 0)) });
    check('パケットの CRC-16 が通っても、メッセージ全体の CRC-32 で誤りを検出', r.msg && !r.msg.ok && r.events.every(e => e.type !== 'frame' || e.ok), types(r));
  }
  {
    const msg = randBytes(400), pk = Modem.packetize(msg, 0x0101);
    const r = runOnce({ bytes: msg, mode: 2, frames: [pk[0], pk[0], pk[1]].map(q => Modem.buildFrame(q, 2, 0)) });
    check('同じパケットが重複しても1つとして扱う', r.ok && r.events.some(e => e.type === 'packet' && e.dup), types(r));
  }
  for (const gap of [0, 240, 1200]) {
    const msg = randBytes(1500), r = runOnce({ bytes: msg, mode: 2, prof: 0, gap, snr: 20, taps: [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.2)] });
    check(`パケット間の無音 ${gap} サンプルでも次のチャープを見落とさない(高速・残響あり)`, r.ok, `${r.pkts}/${r.nFrames} パケット`);
  }
  console.log(`packet: ${pass} 合格 / ${fail} 不合格`);
  if (fail) process.exitCode = 1;
}
if (which === 'all' || which === 'long') {
  // メッセージ全体の成功には全パケットの成功が必要なので、パケット単位の成功数も表示する
  const fmtR = rs => `${rs.filter(r => r.ok).length}/${rs.length}(パケット ${rs.reduce((a, r) => a + r.pkts, 0)}/${rs.reduce((a, r) => a + r.nFrames, 0)})`;
  const runN = (n, opt) => Array.from({ length: n }, () => runOnce({ bytes: randBytes(opt.len), ...opt }));
  console.log('== 長いメッセージ: AWGN(2000バイト=9パケット, 各5回)');
  const snrs = [[3, 6], [6, 9], [9, 12]];
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = snrs[mode].map(snr => `${snr}dB:${fmtR(runN(5, { len: 2000, mode, prof, snr }))}`);
    console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
  }
  console.log('== 長いメッセージ: 室内(拡散残響 約 −6dB)+ クロック差 + 雑音(1000バイト=5パケット, 各4回)');
  const room = [[0, 1], [37, 0.55], [130, -0.35], [260, 0.2], ...reverbTaps(0.03, 0.2)];
  for (let prof = 0; prof < 2; prof++) for (let mode = 0; mode < 3; mode++) {
    const row = [[15, 60e-6], [12, -150e-6]].map(([snr, eps]) => `${snr}dB/${(eps * 1e6).toFixed(0)}ppm:${fmtR(runN(4, { len: 1000, mode, prof, snr, eps, taps: room }))}`);
    console.log(`${PN[prof]} ${Modem.MODES[mode].name}: ${row.join('  ')}`);
  }
  console.log('== 長いメッセージ: 手の揺れ(1000バイト=5パケット 標準, 18dB, 軽い残響, 各4回)');
  const taps = [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.15)];
  for (let prof = 0; prof < 2; prof++) {
    const row = [['揺れ±50ppm@1Hz', t => 50e-6 * Math.sin(2 * Math.PI * t)], ['揺れ±100ppm@1Hz', t => 100e-6 * Math.sin(2 * Math.PI * t)]]
      .map(([name, epsAt]) => `${name}:${fmtR(runN(4, { len: 1000, mode: 1, prof, snr: 18, epsAt, taps }))}`);
    console.log(`${PN[prof]}: ${row.join('  ')}`);
  }
}
