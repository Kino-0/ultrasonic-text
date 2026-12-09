// モデム本体を HTML から取り出して Node 上で通信路シミュレーションを行う
//   node tools/sim.js [all|clean|awgn|room|motion|clock|false]
//   対象の HTML は既定でリポジトリ直下の ultrasonic-text.html(環境変数 HTML で変更可)
// 乱数は固定シードの線形合同法なので、同じ HTML なら毎回同じ結果になる。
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

function runOnce({ bytes, mode, prof = 0, snr = 99, eps = 0, epsAt = null, taps = null, thr = 0.45 }) {
  const x = Modem.buildFrame(bytes, mode, prof);
  let p = 0; const off = Modem.L + Modem.GAP;
  for (let i = off; i < x.length; i++) p += x[i] * x[i];
  p /= (x.length - off);
  let y = epsAt ? warp(x, epsAt) : eps ? warp(x, () => eps) : Float64Array.from(x);
  if (taps) y = convolve(y, taps);
  const pre = Math.floor((0.3 + 0.3 * rand()) * FS), post = Math.floor(0.6 * FS);
  const total = new Float32Array(pre + y.length + post);
  const bwFrac = 1875 / (FS / 2);                  // 白色雑音のうち使用帯域に入る割合
  const sigma = snr >= 99 ? 0 : Math.sqrt(p / (Math.pow(10, snr / 10) * bwFrac));
  for (let i = 0; i < total.length; i++) total[i] = (i >= pre && i < pre + y.length ? y[i - pre] : 0) + sigma * gauss();
  const events = [];
  const rx = new Modem.Receiver(ev => { if (ev.type !== 'rho' && ev.type !== 'progress') events.push(ev); });
  rx.threshold = thr;
  for (let i = 0; i < total.length; i += 2048) rx.push(total.subarray(i, i + 2048), i);
  const fr = events.find(e => e.type === 'frame');
  const ok = !!(fr && fr.ok && fr.prof === prof && Buffer.from(fr.bytes).equals(Buffer.from(bytes)));
  return { ok, fr, events };
}

const enc = s => new TextEncoder().encode(s);
const randBytes = n => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
module.exports = { Modem, runOnce, reverbTaps, randBytes, enc, gauss, rand, FS, tapsDb };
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
      row.push(`${n}B:${r.ok ? 'OK' : 'NG'}(MER${r.fr ? r.fr.mer.toFixed(0) : '-'})`);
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
  console.log('== 移動・手の揺れ(300バイト 標準, 18dB, 軽い残響, 各6回)');
  const taps = [[0, 1], [37, 0.5], ...reverbTaps(0.03, 0.15)];
  const cases = [['静止+100ppm', () => 100e-6], ['揺れ±50ppm@1Hz', t => 50e-6 * Math.sin(2 * Math.PI * t)],
    ['揺れ±100ppm@1Hz', t => 100e-6 * Math.sin(2 * Math.PI * t)], ['移動 300ppm(10cm/s)', () => 300e-6], ['移動 600ppm(20cm/s)', () => -600e-6]];
  for (let prof = 0; prof < 2; prof++) {
    const row = cases.map(([name, fn]) => `${name}:${trials(6, () => runOnce({ bytes: randBytes(300), mode: 1, prof, snr: 18, epsAt: fn, taps }).ok)}`);
    console.log(`${PN[prof]}: ${row.join('  ')}`);
  }
}
if (which === 'all' || which === 'clock') {
  console.log('== クロック差 + 最長フレーム(1023バイト, 15dB)');
  for (let prof = 0; prof < 2; prof++) {
    const row = [];
    for (const eps of [-200e-6, 100e-6]) for (const mode of [0, 1, 2]) {
      const r = runOnce({ bytes: randBytes(1023), mode, prof, snr: 15, eps });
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
