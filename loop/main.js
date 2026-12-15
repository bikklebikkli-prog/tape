// LOOP: 4本のテープループで重ね・ずらし・崩しながら演奏し、その場で録る(スケッチ用)
// 素材は FIELD の棚から。録った音は FIELD の棚に戻す(書き出しは FIELD の「渡す」)
import {
  materials, getPeaks, getTake, getSetting, putSetting, loadRegion, nextLoopCode, shelveRecording, recoverRecordings, storageFree, MAX_LOOP, STEMS
} from './lib/library.js';
import { tapeAuto, tapeProfile } from '../field/lib/chain.js';
import { shortCode } from '../field/lib/names.js';
import { resample } from '../field/lib/dsp/util.js';

export const VERSION = 'loop-0.3.0';
const $ = (id) => document.getElementById(id);
const COLORS = ['#E8913A', '#F2D04B', '#8FBF7A', '#C9A8F0'];
const TAPES = [['pico', '極小カセット'], ['micro', 'マイクロカセット'], ['answer', '留守電テープ'], ['c90', 'すり切れC90']];
const W_REF = Math.PI; // 速度1のとき、リールは1秒に半回転
const PAN = [-0.35, -0.15, 0.15, 0.35]; // パンの初期値: L1・L2 は少し左、L3・L4 は少し右
const REC_MAX = 600;   // 秒。1回の録音の最長

const blankDeck = (i = 0) => ({ src: null, name: '', seconds: 0, speedSet: 1, vol: 0.8, pan: PAN[i] ?? 0, mute: false, degrade: 0, tape: 'c90', gen: 0 });
const S = {
  decks: [0, 1, 2, 3].map((i) => blankDeck(i)), stopped: false, master: 0.9, fb: 0.7, absorb: -1, stemsPre: false, stemsShelf: true,
  started: false, ctx: null, node: null, eng: { pos: [0, 0, 0, 0], speed: [0, 0, 0, 0], peak: [0, 0, 0, 0], dirty: [false, false, false, false] },
  angle: [[0, 0], [0, 0], [0, 0], [0, 0]], rec: null, pick: null
};
window.__loop = { S, VERSION };

function toast(t, ms = 2600) { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), ms); }
const errText = (e) => (e && (e.message || e.name)) || String(e);
const send = (m, tr) => { if (S.node) S.node.port.postMessage(m, tr || []); };

// ---------- 保存(アプリを閉じても戻る) ----------
let saveT = 0;
function autoState() { return { decks: S.decks, master: S.master, fb: S.fb, absorb: -1, stemsPre: S.stemsPre, stemsShelf: S.stemsShelf, rate: S.ctx ? S.ctx.sampleRate : 0 }; }
function saveNow() { clearTimeout(saveT); return putSetting('loop:auto', autoState()).catch(() => {}); }
addEventListener('pagehide', () => { releaseAll(); persistDirty(false); saveNow(); });
addEventListener('blur', () => releaseAll());
function saveState() {
  clearTimeout(saveT);
  saveT = setTimeout(() => putSetting('loop:auto', autoState()).catch(() => {}), 400);
}
async function stateDir() { return (await navigator.storage.getDirectory()).getDirectoryHandle('loop-state', { create: true }); }
async function writeBuf(name, L, R) {
  const x = new Float32Array(L.length * 2);
  for (let i = 0; i < L.length; i++) { x[i * 2] = L[i]; x[i * 2 + 1] = R[i]; }
  const w = await (await (await stateDir()).getFileHandle(name, { create: true })).createWritable();
  await w.write(x); await w.close();
}
async function readBuf(name, rate) {
  try {
    const f = await (await (await stateDir()).getFileHandle(name)).getFile();
    const x = new Float32Array(await f.arrayBuffer()), n = x.length / 2;
    let L = new Float32Array(n), R = new Float32Array(n);
    for (let i = 0; i < n; i++) { L[i] = x[i * 2]; R[i] = x[i * 2 + 1]; }
    // 保存したときと音の速さ(サンプリング周波数)が違えば合わせる
    if (rate && S.ctx && Math.abs(rate - S.ctx.sampleRate) > 1) [L, R] = resample([L, R], rate / S.ctx.sampleRate);
    return L.length > 4 ? { L, R } : null;
  } catch (e) { return null; }
}
async function removeBuf(name) { try { await (await stateDir()).removeEntry(name); } catch (e) { /* 無ければよい */ } }
// 吸い込みで中身が変わったループを書き残す
const dumpWait = new Map();
const loadSeq = [0, 0, 0, 0]; // デッキの中身を替えるたびに増やす(古い写しを書き残さないため)
function dump(i, clear) {
  const len = (S.eng.len && S.eng.len[i]) || 0;
  if (!len) return Promise.resolve(null);
  // 入れ物はこちらで用意して渡す(音の処理の側で大きな配列を作らないため)
  const L = new Float32Array(len), R = new Float32Array(len);
  return new Promise((res) => { const id = Math.random(); dumpWait.set(id, res); send({ type: 'dump', i, id, clear: !!clear, L, R }, [L.buffer, R.buffer]); setTimeout(() => { if (dumpWait.has(id)) { dumpWait.delete(id); res(null); } }, 5000); });
}
let persistQ = Promise.resolve(), persistWarned = false;
function persistDirty(force) {
  // 書き残しは1列に並べて、ひとつずつ
  persistQ = persistQ.then(async () => {
    for (let i = 0; i < 4; i++) {
      if (!S.decks[i].src || (!force && !(S.eng.dirty && S.eng.dirty[i]))) continue;
      const seq = loadSeq[i], d = await dump(i, true);
      if (!d || seq !== loadSeq[i]) continue; // 途中で素材が替わった
      try { await writeBuf('auto_' + i + '.f32', d.L, d.R); }
      catch (e) {
        send({ type: 'set', i, key: 'dirty', value: true }); // 次にもう一度
        if (!persistWarned) { persistWarned = true; toast('吸い込んだ音を書き残せません(空き容量を確認してください)', 5000); }
      }
    }
  }).catch(() => {});
  return persistQ;
}

// ---------- 音 ----------
async function startAudio() {
  const ctx = new AudioContext({ latencyHint: 'playback' }); // Bluetooth イヤホン向けに、遅れより安定を優先
  await ctx.audioWorklet.addModule(new URL('./lib/engine-worklet.js', import.meta.url));
  const node = new AudioWorkletNode(ctx, 'loop-engine', { numberOfInputs: 0, outputChannelCount: [2] });
  node.connect(ctx.destination);
  node.port.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'state') { S.eng = m; kick(); }
    else if (m.type === 'dump') { const r = dumpWait.get(m.id); if (r) { dumpWait.delete(m.id); r(m.data); } }
  };
  S.ctx = ctx; S.node = node;
  if (ctx.state !== 'running') await ctx.resume();
  // 電話・ほかのアプリ・Bluetooth の切り替えで止まったら、戻ったときに鳴らし直す
  ctx.onstatechange = () => { if (ctx.state !== 'running' && ctx.state !== 'closed' && !document.hidden) ctx.resume().catch(() => {}); };
  document.addEventListener('pointerdown', () => { if (ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {}); }, true);
  send({ type: 'master', value: { master: S.master, fb: S.fb, absorb: S.absorb, absorbOn: S.absorb >= 0, stemsPre: S.stemsPre } });
}
function pushDeck(i) {
  const d = S.decks[i];
  send({ type: 'set', i, key: 'speedSet', value: d.speedSet });
  send({ type: 'set', i, key: 'vol', value: d.vol });
  send({ type: 'set', i, key: 'pan', value: d.pan ?? PAN[i] });
  send({ type: 'set', i, key: 'mute', value: d.mute });
  send({ type: 'set', i, key: 'inMix', value: true });
  if (S.stopped) send({ type: 'gesture', i, mode: 'hold' }); // 全体が止まっているあいだに入れた素材も止めておく
  pushTape(i);
}
function pushTape(i) {
  const d = S.decks[i], a = tapeAuto(d.tape, d.degrade);
  send({ type: 'tape', i, degrade: d.degrade / 100, value: Object.assign(a, { hp: tapeProfile(d.tape).hp }) });
}
function pushMaster() { send({ type: 'master', value: { master: S.master, fb: S.fb, absorb: S.absorb, absorbOn: S.absorb >= 0, stemsPre: S.stemsPre } }); saveState(); }

// ---------- 卓のチャンネルを描く ----------
// 1本 = 名前ラベル(長押しで素材・テープ) / 見るだけのテープ窓 / 速さ・劣化のツマミ / M・吸 / フェーダー
const SNAPS = [-1, 0, 1];
const VOL_DEF = 0.8;
const volOf = (p) => 1.2 * p * p;                  // フェーダーの位置 → 音量(耳で自然に変わるよう2乗)
const posOf = (v) => Math.sqrt(Math.max(0, v) / 1.2);
const A0 = -135, A1 = 135;                         // ツマミの回る範囲(度)
const KNOB = {
  spd: { min: -2, max: 2, perPx: 4 / 260, home: 1, mid: 0 },
  deg: { min: 0, max: 100, perPx: 100 / 200, home: 0, mid: 0 },
  pan: { min: -1, max: 1, perPx: 2 / 200, home: 0, mid: 0 }
};
function knobSvg(color) {
  return '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="28" fill="#2A2724" stroke="#0E0D0C" stroke-width="2"/>' +
    '<path class="track" d="' + arcPath(A0, A1) + '" fill="none" stroke="#45403A" stroke-width="5" stroke-linecap="round"/>' +
    '<path class="arc" d="" fill="none" stroke="' + color + '" stroke-width="5" stroke-linecap="round"/>' +
    '<line class="ptr" x1="32" y1="32" x2="32" y2="12" stroke="#EDE6D6" stroke-width="4" stroke-linecap="round"/></svg>';
}
function arcPath(a, b) {
  if (Math.abs(b - a) < 0.5) return '';
  const R = 23, p = (d) => [32 + R * Math.sin((d * Math.PI) / 180), 32 - R * Math.cos((d * Math.PI) / 180)];
  const [x0, y0] = p(Math.min(a, b)), [x1, y1] = p(Math.max(a, b));
  return 'M' + x0.toFixed(1) + ' ' + y0.toFixed(1) + ' A' + R + ' ' + R + ' 0 ' + (Math.abs(b - a) > 180 ? 1 : 0) + ' 1 ' + x1.toFixed(1) + ' ' + y1.toFixed(1);
}
function deckHtml(i) {
  const n = 'L' + (i + 1);
  return '<div class="deck" id="d' + i + '" style="--lc:' + COLORS[i] + '">' +
    '<div class="label" role="button" tabindex="0" aria-label="' + n + '(長押しで素材とテープ)"><b>' + n + '</b><span class="nm">—</span><span class="tally"></span></div>' +
    '<div class="win"><svg viewBox="0 0 160 36" preserveAspectRatio="xMidYMid meet" aria-hidden="true">' +
      [18, 52].map((cx) => '<g class="reel"><circle cx="' + cx + '" cy="18" r="16" fill="#0E0D0C"/><circle class="pack" cx="' + cx + '" cy="18" r="11" fill="#4A3628"/>' +
        '<g class="spokes"><circle cx="' + cx + '" cy="18" r="5" fill="#EDE6D6"/>' + [0, 120, 240].map((a) => '<rect x="' + (cx - 1.5) + '" y="10" width="3" height="5" fill="#EDE6D6" transform="rotate(' + a + ' ' + cx + ' 18)"/>').join('') + '</g></g>').join('') +
      '<rect x="74" y="15" width="80" height="6" rx="2" fill="#3A3630"/><rect class="pf" x="74" y="15" width="0" height="6" rx="2" fill="' + COLORS[i] + '"/><rect class="ph" x="74" y="10" width="2" height="16" fill="#EDE6D6"/>' +
    '</svg><button class="key main load" data-a="load" hidden>＋ 素材</button></div>' +
    '<div class="body"><div class="ctrl">' +
      '<div class="knob" data-k="spd" role="slider" tabindex="0" aria-label="' + n + ' 速さ(上下か左右に引く、ダブルタップで×1)">' + knobSvg(COLORS[i]) + '<span class="kt"><small>速さ ↕</small><b class="kv mono"></b></span></div>' +
      '<div class="knob" data-k="deg" role="slider" tabindex="0" aria-label="' + n + ' 劣化(ダブルタップで0)">' + knobSvg('#C8B98A') + '<span class="kt"><small>劣化 ↕</small><b class="kv mono"></b></span></div>' +
      '<div class="knob sm" data-k="pan" role="slider" tabindex="0" aria-label="' + n + ' パン(ダブルタップで中央)">' + knobSvg('#9FB7C8') + '<span class="kt"><small>パン ↕</small><b class="kv mono"></b></span></div>' +
      '<div class="row"><button class="key mute" data-a="mute" aria-pressed="false" aria-label="' + n + ' ミュート">M</button>' +
      '<button class="key abs" data-a="abs" aria-pressed="false" aria-label="押しているあいだ ' + n + ' にほかの音を吸い込む">吸う<small>押す間</small></button></div>' +
    '</div><div class="fader" role="slider" tabindex="0" aria-label="' + n + ' 音量(ダブルタップで標準)"><div class="slot"></div><div class="unity"></div><div class="cap"></div></div></div>' +
  '</div>';
}
function drawKnob(el, k, v) {
  const K = KNOB[k], u = (v - K.min) / (K.max - K.min), ang = A0 + u * (A1 - A0);
  const mid = A0 + ((K.mid - K.min) / (K.max - K.min)) * (A1 - A0);
  el.querySelector('.arc').setAttribute('d', arcPath(mid, ang));
  el.querySelector('.ptr').setAttribute('transform', 'rotate(' + ang.toFixed(1) + ' 32 32)');
}
function drawDeck(i) {
  const d = S.decks[i], el = $('d' + i);
  el.querySelector('.nm').textContent = d.src ? d.name || '(メモなし)' : '空';
  el.querySelector('.tally').textContent = d.gen ? '世代' + d.gen : '';
  el.querySelector('.load').hidden = !!d.src;
  el.querySelector('.win svg').style.visibility = d.src ? 'visible' : 'hidden';
  const ks = el.querySelector('[data-k="spd"]'), kd = el.querySelector('[data-k="deg"]');
  drawKnob(ks, 'spd', d.speedSet); drawKnob(kd, 'deg', d.degrade);
  ks.querySelector('.kv').textContent = d.speedSet === 0 ? '停止' : (d.speedSet < 0 ? '◀' : '▶') + Math.abs(d.speedSet).toFixed(2);
  ks.classList.toggle('snap', SNAPS.includes(d.speedSet));
  ks.setAttribute('aria-valuetext', d.speedSet.toFixed(2));
  kd.querySelector('.kv').textContent = Math.round(d.degrade);
  const kp = el.querySelector('[data-k="pan"]'), pn = d.pan ?? PAN[i];
  drawKnob(kp, 'pan', pn);
  kp.querySelector('.kv').textContent = Math.abs(pn) < 0.005 ? 'C' : (pn < 0 ? 'L' : 'R') + Math.round(Math.abs(pn) * 100);
  kp.classList.toggle('snap', Math.abs(pn) < 0.005);
  kp.setAttribute('aria-valuetext', kp.querySelector('.kv').textContent);
  kd.setAttribute('aria-valuetext', String(Math.round(d.degrade)));
  const m = el.querySelector('.mute'); m.classList.toggle('on', d.mute); m.setAttribute('aria-pressed', String(d.mute));
  const a = el.querySelector('.abs'); a.classList.toggle('on', S.absorb === i); a.setAttribute('aria-pressed', String(S.absorb === i));
  el.classList.toggle('target', S.absorb === i);
  el.classList.toggle('feeding', S.absorb >= 0 && S.absorb !== i && !!d.src && !d.mute && d.vol > 0.01);
  el.classList.toggle('muted', d.mute);
  el.classList.toggle('empty-deck', !d.src);
  const f = el.querySelector('.fader'), p = posOf(d.vol);
  f.style.setProperty('--p', p.toFixed(4)); f.style.setProperty('--u', posOf(VOL_DEF).toFixed(4));
  f.setAttribute('aria-valuetext', Math.round(d.vol * 100) + '%');
  // ラベルは劣化と世代で黄ばむ(FIELD の棚と同じ考え方)
  const y = Math.min(1, (d.degrade / 100) * 0.6 + d.gen * 0.04);
  el.querySelector('.label').style.background = 'color-mix(in srgb, #EDE6D6 ' + Math.round((1 - y) * 100) + '%, #CDB27A)';
}
function drawAll() { for (let i = 0; i < 4; i++) drawDeck(i); drawBar(); document.body.classList.toggle('absorbing', S.absorb >= 0); }

// テープ窓のリールと位置(毎フレーム)
let raf = 0, lastT = 0, lastPos = [0, 0, 0, 0];
const absTravel = [0, 0, 0, 0];
function kick() { if (!raf) raf = requestAnimationFrame(frame); }
function frame(t) {
  raf = 0;
  const dt = lastT ? Math.min(0.1, (t - lastT) / 1000) : 0; lastT = t;
  let moving = false;
  for (let i = 0; i < 4; i++) {
    const d = S.decks[i], el = $('d' + i);
    if (!d.src) continue;
    const pos = S.eng.pos[i] || 0, sp = S.eng.speed[i] || 0;
    S.angle[i][0] += sp * W_REF * dt * 57.3;
    if (Math.abs(sp) > 0.001) moving = true;
    const packs = el.querySelectorAll('.pack'), spokes = el.querySelectorAll('.spokes');
    const rL = 6 + 9 * (1 - pos), rR = 6 + 9 * pos; // 左が送り出し、右が巻き取り
    packs[0].setAttribute('r', rL.toFixed(1)); packs[1].setAttribute('r', rR.toFixed(1));
    spokes[0].setAttribute('transform', 'rotate(' + (S.angle[i][0] % 360).toFixed(1) + ' 18 18)');
    spokes[1].setAttribute('transform', 'rotate(' + (S.angle[i][0] % 360).toFixed(1) + ' 52 18)');
    el.querySelector('.pf').setAttribute('width', (80 * pos).toFixed(1));
    el.querySelector('.ph').setAttribute('x', (73 + 80 * pos).toFixed(1));
    // 吸い込みの世代: 吸っているあいだにテープが1周ぶん進んだら1つ数える(向きは問わない)
    if (S.absorb === i) {
      let dp = Math.abs(pos - lastPos[i]); if (dp > 0.5) dp = 1 - dp;
      absTravel[i] += dp;
      if (absTravel[i] >= 1) { absTravel[i] -= 1; d.gen++; drawDeck(i); saveState(); }
    }
    lastPos[i] = pos;
  }
  if (S.rec || Object.values(KG).some(Boolean)) moving = true;
  if (moving) raf = requestAnimationFrame(frame);
}

// ---------- 指の操作 ----------
const KG = {}; // 惰性で回っているツマミ
function bindDecks() {
  $('decks').innerHTML = [0, 1, 2, 3].map(deckHtml).join('');
  for (let i = 0; i < 4; i++) bindDeck(i);
}
function setSpeed(i, v, snap) {
  const d = S.decks[i], old = d.speedSet;
  v = Math.max(-2, Math.min(2, Math.round(v * 100) / 100));
  if (snap) for (const s of SNAPS) if (Math.abs(v - s) < 0.06) v = s;
  if (v !== old && SNAPS.some((s) => v === s || (old - s) * (v - s) < 0) && navigator.vibrate) navigator.vibrate(8);
  d.speedSet = v;
  send({ type: 'set', i, key: 'speedSet', value: v });
  drawDeck(i); saveState(); kick();
}
function setPan(i, v) {
  v = Math.max(-1, Math.min(1, v));
  if (Math.abs(v) < 0.04) v = 0; // 中央で吸着
  const d = S.decks[i];
  if (v === 0 && (d.pan ?? 0) !== 0 && navigator.vibrate) navigator.vibrate(8);
  d.pan = v; send({ type: 'set', i, key: 'pan', value: v }); drawDeck(i); saveState();
}
function setDegrade(i, v) {
  S.decks[i].degrade = Math.max(0, Math.min(100, Math.round(v)));
  pushTape(i); drawDeck(i); saveState();
}
// 指を離したことにする(画面が隠れた・読み込み・止めた): 吸を止め、引いている途中の操作も終える
const releasers = new Set();
function releaseAll() { for (const f of releasers) f(); heldAbs.length = 0; if (S.absorb >= 0) { S.absorb = -1; pushMaster(); drawAll(); } }
function stopInertia(i) { for (const k of ['spd', 'deg', 'pan']) if (KG[i + k]) { cancelAnimationFrame(KG[i + k]); KG[i + k] = 0; } }
// ダブルタップ: 短いタップが2回、近い場所で、間に引く操作がないとき
function tapper(home) {
  let last = null;
  return {
    reset() { last = null; },
    tap(e, t0) {
      const now = performance.now();
      if (now - t0 > 200) { last = null; return; }
      if (last && now - last.t < 320 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 20) { last = null; home(); if (navigator.vibrate) navigator.vibrate(8); return; }
      last = { t: now, x: e.clientX, y: e.clientY };
    }
  };
}
// ツマミ: 上下か左右に引く(最初に大きく動いた向きに固定)。速さだけ、速くはじくと少し惰性で回る。ダブルタップで基準に戻す
function bindKnob(el, i, k) {
  const K = KNOB[k], get = () => (k === 'spd' ? S.decks[i].speedSet : k === 'pan' ? S.decks[i].pan ?? PAN[i] : S.decks[i].degrade);
  const set = (v) => (k === 'spd' ? setSpeed(i, v, true) : k === 'pan' ? setPan(i, v) : setDegrade(i, v));
  const dt2 = tapper(() => set(K.home));
  let g = null;
  releasers.add(() => { g = null; });
  el.addEventListener('pointerdown', (e) => {
    if (g) return;
    e.preventDefault(); el.setPointerCapture(e.pointerId);
    const caught = !!KG[i + k];
    stopInertia(i); // 惰性で回っていたら止める(指で押さえた)
    if (caught) dt2.reset();
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, raw: get(), moved: false, t0: performance.now(), axis: null, lx: e.clientX, ly: e.clientY, hist: [], caught };
  });
  el.addEventListener('pointermove', (e) => {
    if (!g || g.id !== e.pointerId) return;
    const ax = e.clientX - g.x, ay = e.clientY - g.y;
    if (!g.moved) { if (Math.hypot(ax, ay) < 6) return; g.moved = true; g.axis = Math.abs(ax) > Math.abs(ay) ? 'x' : 'y'; dt2.reset(); }
    const dv = (g.axis === 'x' ? e.clientX - g.lx : -(e.clientY - g.ly)) * K.perPx;
    g.lx = e.clientX; g.ly = e.clientY;
    g.raw = Math.max(K.min, Math.min(K.max, g.raw + dv));
    const now = performance.now();
    g.hist.push([now, g.raw]); while (g.hist.length > 2 && now - g.hist[0][0] > 80) g.hist.shift();
    set(g.raw);
  });
  const end = (e) => {
    if (!g || g.id !== e.pointerId) return;
    const gg = g; g = null;
    if (e.type === 'pointercancel') return;
    if (!gg.moved) { if (!gg.caught) dt2.tap(e, gg.t0); return; }
    if (k !== 'spd' || gg.hist.length < 2) return;
    // 惰性: 最後の 80ms で 1秒あたり 6 以上の速さで回していたときだけ
    const now = performance.now(), [t0, r0] = gg.hist[0];
    if (now - gg.hist[gg.hist.length - 1][0] > 60) return; // 止めてから離した
    const vel0 = (gg.raw - r0) / Math.max(0.016, (now - t0) / 1000);
    if (Math.abs(vel0) < 6) return;
    const vmax = (K.max - K.min) * 0.75; // はじいても飛びすぎないように
    let raw = gg.raw, vel = Math.max(-vmax, Math.min(vmax, vel0)), tl = performance.now();
    const step = (t) => {
      const dt = Math.max(0, Math.min(0.05, (t - tl) / 1000)); tl = Math.max(tl, t);
      const prev = raw;
      raw = Math.max(K.min, Math.min(K.max, raw + vel * dt));
      vel *= Math.exp(-dt / 0.2);
      // ゆっくりになって吸着点を通ったら、そこで止まる
      const stopAt = Math.abs(vel) < (K.max - K.min) * 0.6 ? SNAPS.find((s) => (prev - s) * (raw - s) <= 0 && prev !== s) : undefined;
      if (stopAt !== undefined) { set(stopAt); KG[i + k] = 0; return; }
      set(raw);
      if (Math.abs(vel) > (K.max - K.min) * 0.02 && raw > K.min && raw < K.max) KG[i + k] = requestAnimationFrame(step); else KG[i + k] = 0;
    };
    KG[i + k] = requestAnimationFrame(step);
  };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end); el.addEventListener('lostpointercapture', end);
  el.addEventListener('keydown', (e) => {
    const dir = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault(); set(get() + dir * (k === 'spd' ? 0.05 : k === 'pan' ? 0.1 : 5));
  });
}
// フェーダー: つまみを上下に引く(相対。触っただけでは飛ばない)。ダブルタップで標準の音量
function bindFader(el, i) {
  let g = null;
  const setP = (p) => { const d = S.decks[i]; d.vol = volOf(Math.max(0, Math.min(1, p))); send({ type: 'set', i, key: 'vol', value: d.vol }); drawDeck(i); saveState(); };
  const dt2 = tapper(() => setP(posOf(VOL_DEF)));
  releasers.add(() => { g = null; });
  el.addEventListener('pointerdown', (e) => {
    if (g) return;
    e.preventDefault(); el.setPointerCapture(e.pointerId);
    g = { id: e.pointerId, y: e.clientY, p: posOf(S.decks[i].vol), moved: false, t0: performance.now(), h: el.querySelector('.slot').getBoundingClientRect().height || 200 };
  });
  el.addEventListener('pointermove', (e) => {
    if (!g || g.id !== e.pointerId) return;
    if (!g.moved) { if (Math.abs(e.clientY - g.y) < 4) return; g.moved = true; dt2.reset(); }
    setP(g.p - (e.clientY - g.y) / g.h);
  });
  const end = (e) => {
    if (!g || g.id !== e.pointerId) return;
    const gg = g; g = null;
    if (e.type !== 'pointercancel' && !gg.moved) dt2.tap(e, gg.t0);
  };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end); el.addEventListener('lostpointercapture', end);
  el.addEventListener('keydown', (e) => {
    const dir = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
    if (dir) { e.preventDefault(); setP(posOf(S.decks[i].vol) + dir * 0.05); }
  });
}
// 吸: 押しているあいだだけ、ほかの3本の音をこのループに重ね録りする。
// 2つ押したら後から押した方。離したら、まだ押している方に戻る
const heldAbs = [];
function setAbsorb(i, on) {
  const k = heldAbs.indexOf(i);
  if (on) {
    if (!S.decks[i].src) { toast('先に素材を入れてください'); return; }
    if (k < 0) heldAbs.push(i);
  } else if (k >= 0) heldAbs.splice(k, 1);
  else return;
  const t = heldAbs.length ? heldAbs[heldAbs.length - 1] : -1;
  if (t === S.absorb) return;
  if (t >= 0) { absTravel[t] = 0; lastPos[t] = S.eng.pos[t] || 0; }
  S.absorb = t;
  pushMaster(); drawAll(); kick();
}
function bindDeck(i) {
  const el = $('d' + i);
  bindKnob(el.querySelector('[data-k="spd"]'), i, 'spd');
  bindKnob(el.querySelector('[data-k="deg"]'), i, 'deg');
  bindKnob(el.querySelector('[data-k="pan"]'), i, 'pan');
  bindFader(el.querySelector('.fader'), i);
  // M は指を置いた瞬間に切り替える(ほかの指が画面にあっても効くように)
  const mb = el.querySelector('[data-a="mute"]');
  const toggleMute = () => { const d = S.decks[i]; d.mute = !d.mute; send({ type: 'set', i, key: 'mute', value: d.mute }); drawDeck(i); saveState(); };
  mb.addEventListener('pointerdown', (e) => { e.preventDefault(); toggleMute(); });
  mb.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMute(); } });
  const ab = el.querySelector('[data-a="abs"]');
  ab.addEventListener('pointerdown', (e) => { e.preventDefault(); try { ab.setPointerCapture(e.pointerId); } catch (x) { /* なし */ } setAbsorb(i, true); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) ab.addEventListener(ev, () => setAbsorb(i, false));
  ab.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setAbsorb(i, true); } });
  ab.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') setAbsorb(i, false); });
  const lb = el.querySelector('[data-a="load"]');
  lb.addEventListener('pointerup', (e) => { if (e.isPrimary !== false) openPick(i); });
  lb.addEventListener('keydown', (e) => { if (e.key === 'Enter') openPick(i); });
  // ラベル: 長押しで素材とテープ。空ならタップで素材を選ぶ(指が動いたら取り消し)
  const label = el.querySelector('.label');
  let lp = 0, fired = false, down = null;
  label.addEventListener('pointerdown', (e) => { fired = false; down = { x: e.clientX, y: e.clientY, id: e.pointerId }; lp = setTimeout(() => { fired = true; pressRing(e.clientX, e.clientY); openSheet(i); }, 450); });
  label.addEventListener('pointermove', (e) => { if (down && down.id === e.pointerId && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) { clearTimeout(lp); down = null; } });
  label.addEventListener('pointerup', () => { clearTimeout(lp); if (down && !fired) { if (!S.decks[i].src) openPick(i); else toast('ラベルを長押しで素材とテープ'); } down = null; });
  label.addEventListener('pointercancel', () => { clearTimeout(lp); down = null; });
  label.addEventListener('keydown', (e) => { if (e.key === 'Enter') openSheet(i); });
}
function pressRing(x, y) {
  const r = document.createElement('div');
  r.className = 'press'; r.style.left = x + 'px'; r.style.top = y + 'px';
  document.body.appendChild(r); setTimeout(() => r.remove(), 600);
}
// 引いて値を変える(相対)。タップしただけでは値は飛ばない
function relDrag(el, get, set, perPx, taps) {
  let g = null;
  el.addEventListener('pointerdown', (e) => { if (g) return; e.preventDefault(); el.setPointerCapture(e.pointerId); g = { id: e.pointerId, x: e.clientX, v: get(), moved: false }; });
  el.addEventListener('pointermove', (e) => {
    if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.x;
    if (!g.moved && Math.abs(dx) < 8) return;
    g.moved = true;
    set(g.v + dx * perPx);
  });
  const end = (e) => {
    if (!g || g.id !== e.pointerId) return;
    if (!g.moved && taps) { const r = el.getBoundingClientRect(); (e.clientX < r.left + r.width / 2 ? taps.left : taps.right)(); }
    g = null;
  };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end); el.addEventListener('lostpointercapture', end);
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault(); set(get() + (e.key === 'ArrowRight' ? 1 : -1) * perPx * 10);
  });
}

// ---------- 上のバー ----------
function drawBar() {
  const f = document.querySelector('#sess [data-s="fb"]');
  if (f) { f.querySelector('.v').textContent = Math.round(S.fb * 100) + '%'; f.querySelector('.fill').style.width = (S.fb / 0.95) * 100 + '%'; f.setAttribute('aria-valuetext', Math.round(S.fb * 100) + '%'); }
}
// 全体の再生/停止: テープが止まるように減速して止まり、再生で走り出す
function setTransport(stop) {
  S.stopped = stop;
  for (let i = 0; i < 4; i++) send({ type: 'gesture', i, mode: stop ? 'hold' : 'run' });
  const b = $('b-play');
  b.classList.toggle('stopped', stop);
  b.querySelector('.lbl').textContent = stop ? '再生' : '停止';
  b.setAttribute('aria-label', stop ? '全体を再生' : '全体を止める');
  kick();
}
function bindBar() {
  $('b-play').addEventListener('pointerdown', (e) => { e.preventDefault(); setTransport(!S.stopped); });
  $('b-play').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTransport(!S.stopped); } });
  $('b-menu').onclick = () => { if ($('sess').hidden) openSess(); else $('sess').hidden = true; };
  // REC: タップで始める。止めるのは長押し(演奏中にうっかり止めないように)
  const rec = $('b-rec');
  let hold = 0, swallow = false;
  rec.addEventListener('pointerdown', () => {
    swallow = false;
    if (!S.rec) return;
    rec.classList.add('holding');
    hold = setTimeout(() => { rec.classList.remove('holding'); swallow = true; stopRec(); }, 600);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) rec.addEventListener(ev, () => { clearTimeout(hold); rec.classList.remove('holding'); });
  rec.addEventListener('click', () => {
    if (swallow) { swallow = false; return; } // 長押しで止めた指を離したときのクリックで、また録り始めない
    if (!S.rec) startRec(); else if (!S.rec.stopping) toast('止めるときは REC を長押し');
  });
  // 演奏中のうっかりで FIELD に移って音が止まらないよう、鳴っているときは2回タップで移る
  let backAt = -1e9;
  $('b-field').addEventListener('click', (e) => {
    if (S.rec) { e.preventDefault(); toast('録音中は移れません(REC 長押しで止めてから)'); return; }
    const moving = S.started && S.eng.speed.some((v, k) => Math.abs(v) > 0.01 && S.decks[k].src && !S.decks[k].mute);
    if (moving && performance.now() - backAt > 2000) { e.preventDefault(); backAt = performance.now(); toast('もう一度タップで FIELD へ(音が止まります)', 2000); return; }
    e.preventDefault();
    const href = $('b-field').href;
    Promise.race([Promise.all([persistDirty(false), saveNow()]), new Promise((r) => setTimeout(r, 3000))]).then(() => { location.href = href; });
  });
}

// ---------- 録音: 全体 + ステム4本を FIELD の棚へ ----------
let recStarting = false;
async function startRec() {
  if (S.rec || recStarting) return;
  recStarting = true;
  try { await startRec2(); } finally { recStarting = false; }
}
async function startRec2() {
  if (!S.decks.some((d) => d.src)) { toast('素材を入れてから録ってください'); return; }
  const sr = S.ctx.sampleRate, perSec = sr * 2 * 4 * 5; // 5本のステレオ 32bit float
  const free = await storageFree();
  const secs = Math.min(REC_MAX, Math.floor((free - 200e6) / perSec));
  if (secs < 30) { toast('空き容量が足りません(30秒も録れません)', 4000); return; }
  if (secs < REC_MAX) toast('空き容量の都合で、録れるのは約' + Math.floor(secs / 60) + '分' + (secs % 60) + '秒です', 4000);
  const codeBase = await nextLoopCode(), base = Date.now().toString(36), createdAt = Date.now();
  const w = new Worker(new URL('./lib/rec-worker.js', import.meta.url));
  const ch = new MessageChannel();
  const used = [true].concat(S.decks.map((d) => S.stemsShelf && !!d.src));
  const names = S.decks.map((d) => d.name);
  const rec = S.rec = { w, base, codeBase, createdAt, frames: 0, used, names, max: secs * sr, sr, stopping: false, started: false };
  w.onmessage = (e) => {
    const m = e.data;
    if (S.rec !== rec) return;
    if (m.type === 'started') rec.started = true;
    else if (m.type === 'progress') rec.frames = m.frames;
    else if (m.type === 'error') { if (!rec.started) abortRec('録音を始められません: ' + m.message); else toast('録音の書き込みでエラー: ' + m.message, 5000); }
    else if (m.type === 'done') finishRec(m);
  };
  w.onerror = (e) => { if (S.rec === rec) abortRec('録音係が動きません: ' + (e.message || 'エラー')); };
  w.postMessage({ type: 'start', base, codeBase, sampleRate: sr, createdAt, stemsPre: S.stemsPre, maxFrames: S.rec.max, port: ch.port2 }, [ch.port2]);
  send({ type: 'rec', on: true, port: ch.port1 }, [ch.port1]);
  $('b-rec').classList.add('live'); $('b-time').classList.add('lit');
  holdScreen(true);
  recTick();
  kick();
}
function stopRec() {
  const rec = S.rec;
  if (!rec || rec.stopping) return;
  rec.stopping = true;
  send({ type: 'rec', on: false });
  // 録音係から「終わり」が来ないときは、書けた分を次の手順(復元)で棚に入れる
  setTimeout(() => { if (S.rec === rec) abortRec('録音の終わりを確かめられませんでした。書けた分を棚に入れます', true); }, 8000);
}
// 録音を途中でやめる(始められなかった・終わりが来なかった)。録れた分は復元の手順で棚へ
async function abortRec(msg, salvage) {
  const r = S.rec;
  if (!r) return;
  send({ type: 'rec', on: false });
  try { r.w.terminate(); } catch (e) { /* 済み */ }
  S.rec = null;
  $('b-rec').classList.remove('live', 'holding'); $('b-time').classList.remove('lit', 'warn');
  setFlip(0);
  toast(msg, 5000);
  if (salvage) setTimeout(() => recoverRecordings((b) => S.rec && S.rec.base === b).then((n) => { if (n) toast('FIELD の棚に入れました(' + shortCode(r.codeBase + '_mix').replace(/ mix$/, '') + ')', 4000); }).catch(() => {}), 500);
}
async function finishRec(m) {
  const r = S.rec;
  if (!r) return;
  send({ type: 'rec', on: false });
  r.w.terminate();
  S.rec = null;
  $('b-rec').classList.remove('live'); $('b-time').classList.remove('lit', 'warn');
  setFlip(0);
  try {
    const memo = ['ループ 全体'].concat(r.names.map((nm, k) => 'ループ L' + (k + 1) + (nm ? ' ' + nm : '')));
    // 録音の途中で素材を入れたデッキのステムも残す
    r.used = r.used.map((u, k) => u || (k > 0 && S.stemsShelf && !!S.decks[k - 1].src && m.peaks && m.peaks[k] && m.peaks[k].some((x) => x > 0)));
    await shelveRecording({ base: r.base, codeBase: r.codeBase, sampleRate: r.sr, createdAt: r.createdAt, frames: m.frames, peaks: m.peaks, used: r.used, memo });
    const ns = r.used.filter(Boolean).length - 1;
    toast('FIELD の棚に入れました: ' + shortCode(r.codeBase + '_mix').replace(/ mix$/, '') + '(全体' + (ns ? '+ステム' + ns + '本' : '') + ')— 書き出しは FIELD の「渡す」', 5000);
  } catch (e) { toast('棚に入れられませんでした(次に開いたときにもう一度試します): ' + errText(e), 6000); }
}
let lastShown = '';
function setFlip(sec) {
  const s = Math.floor(sec), txt = String(Math.floor(s / 60)).padStart(2, '0') + String(s % 60).padStart(2, '0');
  if (txt === lastShown) return;
  const spans = $('b-time').querySelectorAll('span');
  for (let k = 0; k < 4; k++) if (txt[k] !== lastShown[k]) { spans[k].textContent = txt[k]; spans[k].classList.remove('flipping'); void spans[k].offsetWidth; spans[k].classList.add('flipping'); }
  lastShown = txt;
}
function recTick() {
  if (!S.rec) return;
  const sec = S.rec.frames / S.rec.sr;
  setFlip(sec);
  $('b-time').classList.toggle('warn', sec >= REC_MAX - 60); // 残り1分
  $('rot-rec').textContent = '録音は続いています ' + Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
  setTimeout(recTick, 250);
}

// ---------- 詳細(デッキ) ----------
function openSheet(i) {
  const d = S.decks[i], sh = $('sheet');
  $('sess').hidden = true;
  sh.style.left = i < 2 ? 'auto' : '0'; sh.style.right = i < 2 ? '0' : 'auto'; // 押したチャンネルを隠さない側に
  const seg = (k, opts, cur) => '<div class="seg" data-k="' + k + '">' + opts.map(([v, t]) => '<button data-v="' + v + '" class="' + (String(cur) === String(v) ? 'on' : '') + '">' + t + '</button>').join('') + '</div>';
  sh.innerHTML = '<h2>L' + (i + 1) + ' ' + (d.src ? (d.name || '').replace(/[<>&"]/g, '') : '空') + '<button class="key" data-x="1" aria-label="閉じる">×</button></h2>' +
    '<div class="opt"><span>テープの種類(劣化のかかり方)</span>' + seg('tape', TAPES, d.tape) + '</div>' +
    '<div class="opt"><button class="key main" data-act="pick">' + (d.src ? '素材を替える' : '素材を入れる') + '</button>' +
    (d.src ? '<button class="key" data-act="reset"' + (d.gen ? '' : ' disabled') + '>元の素材に戻す</button><button class="key" data-act="clear">空にする</button>' : '') + '</div>' +
    '<button class="key close-big" data-x="1">閉じる</button>';
  sh.onclick = async (e) => {
    if (e.target.closest('[data-x]')) { sh.hidden = true; return; }
    const b = e.target.closest('.seg[data-k] button');
    if (b) {
      const k = b.parentElement.dataset.k, v = b.dataset.v;
      d[k] = v;
      pushTape(i);
      b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      saveState(); drawDeck(i); return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'pick') { sh.hidden = true; openPick(i); }
    else if (act.dataset.act === 'reset') {
      stopInertia(i); setAbsorb(i, false);
      if (S.absorb === i) { S.absorb = -1; pushMaster(); }
      await reloadFromShelf(i);
      d.gen = 0; pushDeck(i); removeBuf('auto_' + i + '.f32');
      sh.hidden = true; drawAll(); saveState();
      toast('L' + (i + 1) + ' を元の素材に戻しました');
    }
    else if (act.dataset.act === 'clear') {
      if (!confirm('L' + (i + 1) + ' を空にしますか?(吸い込んだ音も消えます)')) return;
      stopInertia(i); setAbsorb(i, false);
      Object.assign(d, blankDeck(i)); loadSeq[i]++; send({ type: 'clear', i }); removeBuf('auto_' + i + '.f32');
      if (S.absorb === i) { S.absorb = -1; pushMaster(); }
      sh.hidden = true; drawAll(); saveState();
    }
  };
  sh.hidden = false;
}

// ---------- 素材を選ぶ(FIELD の棚から) ----------
const P = { deck: 0, list: [], take: null, peaks: null, sel: [0, 0], pick: 1, filter: 'all', aud: null };
async function openPick(i) {
  P.deck = i;
  $('p-title').textContent = 'デッキ' + (i + 1) + '(L' + (i + 1) + ')に入れる素材';
  $('p-load').textContent = 'デッキ' + (i + 1) + 'に入れる';
  $('play').hidden = true; $('pick').hidden = false; $('sheet').hidden = true;
  try { P.list = (await materials()).sort((a, b) => b.createdAt - a.createdAt); } catch (e) { P.list = []; toast('FIELD の棚を読めません: ' + errText(e)); }
  drawList();
  const cur = S.decks[i].src && P.list.find((t) => t.id === S.decks[i].src.id);
  if (cur) await choose(cur.id, S.decks[i].src);
  else if (!P.take) drawWave();
}
function closePick() { stopAud(); $('pick').hidden = true; $('play').hidden = false; }
function drawList() {
  const f = P.filter, list = P.list.filter((t) => f === 'all' || (f === 'raw' && !t.worked) || (f === 'worked' && t.worked && t.mode !== 'loop') || (f === 'loop' && t.mode === 'loop'));
  $('p-empty').hidden = P.list.length > 0;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  $('p-list').innerHTML = list.map((t) => '<button class="prow-item' + (P.take && P.take.id === t.id ? ' on' : '') + '" data-id="' + t.id + '"><span class="mini" style="--st:' + (t.mode === 'loop' ? '#8FBF7A' : t.mode === 'phone' ? '#6C93B8' : '#E8913A') + '"></span>' +
    '<span class="info"><b>' + esc(shortCode(t.code)) + '</b><span>' + esc(t.memo || '(メモなし)') + (t.worked && t.mode !== 'loop' ? ' ・加工済み' : '') + '</span></span><span class="len">' + (t.frames / t.sampleRate).toFixed(1) + 's</span></button>').join('');
}
async function choose(id, region) {
  stopAud();
  P.take = await getTake(id);
  if (!P.take) return;
  P.peaks = await getPeaks(id);
  const sr = P.take.sampleRate, n = P.take.frames;
  P.sel = region && region.id === id ? [region.start, region.end] : [0, Math.min(n, MAX_LOOP * sr)];
  $('p-load').disabled = false;
  drawList(); drawWave();
}
function drawWave() {
  const w = $('p-wave');
  w.querySelectorAll('svg').forEach((x) => x.remove());
  if (!P.take) { $('p-len').textContent = '左から素材を選んでください'; $('p-sel').hidden = true; $('p-hl').hidden = $('p-hr').hidden = true; $('p-load').disabled = true; return; }
  $('p-sel').hidden = false; $('p-hl').hidden = $('p-hr').hidden = false;
  const pk = P.peaks || [], cols = 300;
  let d = '';
  for (let x = 0; x < cols; x++) {
    const a = Math.floor((x / cols) * pk.length), b = Math.max(a + 1, Math.floor(((x + 1) / cols) * pk.length));
    let m = 0; for (let k = a; k < b && k < pk.length; k++) m = Math.max(m, pk[k]);
    const h = Math.max(0.5, (m / 255) * 52);
    d += 'M' + x + ' ' + (56 - h).toFixed(1) + 'V' + (56 + h).toFixed(1);
  }
  w.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 300 112" preserveAspectRatio="none"><path d="' + d + '" stroke="#A88A6A" stroke-width="1"/></svg>');
  drawSel();
}
function drawSel() {
  const n = P.take.frames, sr = P.take.sampleRate, [a, b] = P.sel;
  $('p-sel').style.left = (a / n) * 100 + '%'; $('p-sel').style.width = ((b - a) / n) * 100 + '%';
  $('p-hl').style.left = (a / n) * 100 + '%'; $('p-hr').style.left = (b / n) * 100 + '%';
  $('p-len').textContent = ((b - a) / sr).toFixed(1) + '秒 / 最大' + MAX_LOOP + '秒';
  $('p-pick').querySelectorAll('button').forEach((x) => x.classList.toggle('on', Number(x.dataset.p) === P.pick));
}
function setSel(idx, f) {
  const n = P.take.frames, sr = P.take.sampleRate, min = Math.round(0.1 * sr), max = MAX_LOOP * sr;
  f = Math.max(0, Math.min(n, Math.round(f)));
  if (idx === 0) { P.sel[0] = Math.min(f, P.sel[1] - min); if (P.sel[1] - P.sel[0] > max) P.sel[1] = P.sel[0] + max; }
  else { P.sel[1] = Math.max(f, P.sel[0] + min); if (P.sel[1] - P.sel[0] > max) P.sel[0] = P.sel[1] - max; } // 30秒を超えたら、反対側がついてくる
  P.sel[0] = Math.max(0, P.sel[0]); P.sel[1] = Math.min(n, P.sel[1]);
  drawSel();
}
function bindPick() {
  $('p-close').onclick = closePick;
  $('p-list').addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) choose(b.dataset.id); });
  $('p-chips').addEventListener('click', (e) => { const b = e.target.closest('[data-f]'); if (!b) return; P.filter = b.dataset.f; $('p-chips').querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x === b)); drawList(); });
  $('p-pick').addEventListener('click', (e) => { const b = e.target.closest('[data-p]'); if (b) { P.pick = Number(b.dataset.p); drawSel(); } });
  document.querySelectorAll('#pick .key[data-d]').forEach((b) => { b.onclick = () => { if (P.take) setSel(P.pick, P.sel[P.pick] + Number(b.dataset.d) * P.take.sampleRate); }; });
  // つまみの帯: どこを引いても近い方が動く(相対)。下に指を離すと細かく
  const band = $('p-band');
  let g = null;
  band.addEventListener('pointerdown', (e) => {
    if (!P.take || g) return;
    band.setPointerCapture(e.pointerId);
    const r = $('p-wave').getBoundingClientRect(), n = P.take.frames;
    const xs = P.sel.map((f) => r.left + (f / n) * r.width);
    const idx = Math.abs(e.clientX - xs[0]) <= Math.abs(e.clientX - xs[1]) ? 0 : 1;
    P.pick = idx;
    g = { id: e.pointerId, idx, x: e.clientX, y: e.clientY, base: P.sel[idx], acc: 0, last: e.clientX };
    drawSel();
  });
  band.addEventListener('pointermove', (e) => {
    if (!g || g.id !== e.pointerId) return;
    const r = $('p-wave').getBoundingClientRect(), dy = e.clientY - g.y, sc = dy < 60 ? 1 : dy < 110 ? 0.25 : 0.0625;
    g.acc += (e.clientX - g.last) * sc; g.last = e.clientX;
    setSel(g.idx, g.base + (g.acc / r.width) * P.take.frames);
  });
  const end = (e) => { if (g && g.id === e.pointerId) { g = null; if (P.aud) audition(); } };
  band.addEventListener('pointerup', end); band.addEventListener('pointercancel', end);
  // 波形をタップ: 近い方のつまみをその位置へ
  $('p-wave').addEventListener('click', (e) => {
    if (!P.take) return;
    const r = $('p-wave').getBoundingClientRect(), f = ((e.clientX - r.left) / r.width) * P.take.frames;
    setSel(Math.abs(f - P.sel[0]) <= Math.abs(f - P.sel[1]) ? 0 : 1, f);
    if (P.aud) audition();
  });
  $('p-play').onclick = () => (P.aud || $('p-play').textContent === '…' ? stopAud() : audition());
  $('p-load').onclick = async () => {
    if (!P.take) return;
    const i = P.deck, t = P.take;
    $('p-load').disabled = true;
    try {
      const buf = await loadRegion(t, P.sel[0], P.sel[1], S.ctx.sampleRate);
      const d = S.decks[i];
      stopInertia(i); setAbsorb(i, false);
      d.src = { id: t.id, start: P.sel[0], end: P.sel[1] }; d.name = t.memo || t.code; d.seconds = buf.seconds; d.gen = 0;
      loadSeq[i]++;
      send({ type: 'load', i, L: buf.L, R: buf.R }, [buf.L.buffer, buf.R.buffer]);
      pushDeck(i);
      removeBuf('auto_' + i + '.f32'); // 吸い込みの記録は新しい素材で上書き
      saveState();
      closePick(); drawAll(); kick();
      toast('L' + (i + 1) + ' に入れました(' + buf.seconds.toFixed(1) + '秒)');
      getSetting('loop:hinted2').then((h) => { if (!h) { putSetting('loop:hinted2', true).catch(() => {}); setTimeout(() => toast('フェーダーとツマミは何本でも同時に触れます。吸うは押しているあいだだけ', 4500), 2600); } }).catch(() => {});
    } catch (e) { toast('読み込めません: ' + errText(e), 4000); }
    $('p-load').disabled = false;
  };
}
let audSeq = 0;
async function audition() {
  stopAud();
  if (!P.take) return;
  const my = audSeq;
  $('p-play').textContent = '…';
  try {
    const b = await loadRegion(P.take, P.sel[0], P.sel[1], S.ctx.sampleRate);
    if (my !== audSeq || $('pick').hidden) return; // 読んでいるあいだに止めた・閉じた・選び直した
    const ab = S.ctx.createBuffer(2, b.frames, S.ctx.sampleRate);
    ab.copyToChannel(b.L, 0); ab.copyToChannel(b.R, 1);
    const s = S.ctx.createBufferSource(); s.buffer = ab; s.loop = true; s.connect(S.ctx.destination); s.start();
    P.aud = { s, t0: S.ctx.currentTime, dur: b.seconds };
    $('p-play').textContent = 'STOP';
    const ph = () => {
      if (!P.aud) { $('p-ph').hidden = true; return; }
      const u = ((S.ctx.currentTime - P.aud.t0) % P.aud.dur) / P.aud.dur, n = P.take.frames;
      $('p-ph').hidden = false; $('p-ph').style.left = ((P.sel[0] + u * (P.sel[1] - P.sel[0])) / n) * 100 + '%';
      requestAnimationFrame(ph);
    };
    ph();
  } catch (e) { toast('試聴できません: ' + errText(e)); }
}
function stopAud() { audSeq++; if (P.aud) { try { P.aud.s.stop(); } catch (e) { /* 止まり済み */ } P.aud = null; } $('p-play').textContent = 'PLAY'; $('p-ph').hidden = true; }

// ---------- セッション ----------
async function openSess() {
  const sh = $('sess');
  $('sheet').hidden = true;
  let list = [];
  try { list = (await getSetting('loop:sessions')) || []; } catch (e) { list = []; }
  const stats = S.ctx && S.ctx.playoutStats ? '音切れ(バッファ不足)の回数: ' + (S.ctx.playoutStats.fallbackFramesEvents ?? '—') : '音切れの回数: このブラウザでは測れません';
  const lat = S.ctx ? '出力の遅れ: 約' + Math.round(((S.ctx.baseLatency || 0) + (S.ctx.outputLatency || 0)) * 1000) + 'ms' : '';
  sh.innerHTML = '<h2>メニュー<button class="key" data-x="1" aria-label="閉じる">×</button></h2>' +
    '<div class="strip lcd" data-s="fb" role="slider" tabindex="0" aria-label="吸い込むとき前の音を1周ごとに残す割合"><b>吸うとき前の音を残す</b><span class="v"></span><div class="fill"></div></div>' +
    '<h3>セッション</h3>' +
    '<div class="slist">' + (list.length ? list.map((s) => '<div class="srow"><button class="key" data-load="' + s.id + '">' + s.name.replace(/[<>&"]/g, '') + '</button><button class="key" data-del="' + s.id + '" aria-label="消す">✕</button></div>').join('') : '<p class="muted">保存したセッションはまだありません</p>') + '</div>' +
    '<div class="opt"><button class="key main" data-act="save"' + (list.length >= 8 ? ' disabled' : '') + '>今の状態を保存(最大8)</button></div>' +
    '<div class="opt"><span>ステムも棚に入れる</span><div class="seg" data-k="stemsShelf"><button data-v="true" class="' + (S.stemsShelf ? 'on' : '') + '">はい</button><button data-v="false" class="' + (!S.stemsShelf ? 'on' : '') + '">いいえ(全体だけ)</button></div></div>' +
    '<div class="opt"><span>ステムの録り方</span><div class="seg" data-k="stemsPre"><button data-v="false" class="' + (!S.stemsPre ? 'on' : '') + '">音量・劣化のあと</button><button data-v="true" class="' + (S.stemsPre ? 'on' : '') + '">劣化のあと・音量の前</button></div></div>' +
    '<p class="muted">' + lat + '<br>' + stats + '<br>' + VERSION + ' <button class="key" data-act="update">更新を確かめる</button></p>' +
    '<button class="key close-big" data-x="1">閉じる</button>';
  relDrag(sh.querySelector('[data-s="fb"]'), () => S.fb, (v) => { S.fb = Math.max(0, Math.min(0.95, v)); pushMaster(); drawBar(); }, 0.95 / 200);
  drawBar();
  sh.onclick = async (e) => {
    if (e.target.closest('[data-x]')) { sh.hidden = true; return; }
    const sb = e.target.closest('.seg[data-k] button');
    if (sb) { const on = sb.dataset.v === 'true'; if (sb.parentElement.dataset.k === 'stemsShelf') S.stemsShelf = on; else S.stemsPre = on; pushMaster(); openSess(); return; }
    const ld = e.target.closest('[data-load]'), del = e.target.closest('[data-del]'), act = e.target.closest('[data-act]');
    if (ld) {
      if (S.rec) { toast('録音中は読み込めません'); return; }
      if (S.decks.some((d) => d.gen > 0) && !confirm('今の4本を置き換えますか?(吸い込んだ音は消えます)')) return;
      await loadSession(list.find((s) => s.id === ld.dataset.load)); sh.hidden = true; }
    else if (del) {
      if (!confirm('このセッションを消しますか?')) return;
      for (let i = 0; i < 4; i++) removeBuf('s_' + del.dataset.del + '_' + i + '.f32');
      await putSetting('loop:sessions', list.filter((s) => s.id !== del.dataset.del)); openSess();
    } else if (act && act.dataset.act === 'save') {
      const name = (prompt('名前', 'セッション ' + (list.length + 1)) || '').trim().slice(0, 30);
      if (!name) return;
      const id = Date.now().toString(36);
      for (let i = 0; i < 4; i++) { if (!S.decks[i].src) continue; const d = await dump(i); if (d) await writeBuf('s_' + id + '_' + i + '.f32', d.L, d.R); }
      list.push({ id, name, rate: S.ctx.sampleRate, state: JSON.parse(JSON.stringify({ decks: S.decks, master: S.master, fb: S.fb, absorb: -1 })) });
      await putSetting('loop:sessions', list); toast('保存しました: ' + name); openSess();
    } else if (act && act.dataset.act === 'update') { checkUpdate(true); }
  };
  sh.hidden = false;
}
async function loadSession(s) {
  if (!s) return;
  releaseAll(); // 読み込みのあいだに、前の吸い込み先が新しい音を書き換えないように
  for (let i = 0; i < 4; i++) { loadSeq[i]++; stopInertia(i); }
  for (let i = 0; i < 4; i++) {
    const d = Object.assign(blankDeck(i), s.state.decks[i] || {});
    S.decks[i] = d;
    const buf = d.src ? await readBuf('s_' + s.id + '_' + i + '.f32', s.rate) : null;
    if (buf) { d.seconds = buf.L.length / S.ctx.sampleRate; send({ type: 'load', i, L: buf.L, R: buf.R }, [buf.L.buffer, buf.R.buffer]); }
    else if (d.src) await reloadFromShelf(i);
    else send({ type: 'clear', i });
    pushDeck(i);
    await removeBuf('auto_' + i + '.f32');
  }
  S.master = 0.9; S.fb = Math.min(0.95, s.state.fb ?? 0.7); S.absorb = -1;
  pushMaster(); drawAll(); saveState(); persistDirty(true);
  toast('読み込みました: ' + s.name);
}
async function reloadFromShelf(i) {
  const d = S.decks[i];
  try {
    const t = await getTake(d.src.id);
    if (!t) throw new Error('棚に見つかりません');
    const buf = await loadRegion(t, d.src.start, d.src.end, S.ctx.sampleRate);
    d.seconds = buf.seconds; loadSeq[i]++;
    send({ type: 'load', i, L: buf.L, R: buf.R }, [buf.L.buffer, buf.R.buffer]);
  } catch (e) {
    toast('L' + (i + 1) + ' の素材を読めません(' + errText(e) + ')', 4000);
    Object.assign(d, blankDeck(i)); loadSeq[i]++;
    send({ type: 'clear', i });
  }
}

// ---------- 画面を消さない・更新 ----------
let wake = null;
async function holdScreen(on) {
  try {
    if (on && !wake && 'wakeLock' in navigator) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
    else if (!on && wake) { await wake.release(); wake = null; }
  } catch (e) { /* 電池が少ないときなど */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { releaseAll(); persistDirty(false); saveNow(); }
  else if (S.started) { holdScreen(true); if (S.ctx && S.ctx.state !== 'running') S.ctx.resume().catch(() => {}); }
});
setInterval(() => { if (S.started && !S.rec) persistDirty(false); }, 15000);
async function checkUpdate(manual) {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) return;
  await reg.update().catch(() => {});
  if (reg.waiting) {
    if (S.rec) { toast('録音が終わってから更新します'); return; }
    await persistDirty(true);
    reg.waiting.postMessage('skip');
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
  } else if (manual) toast('最新です(' + VERSION + ')');
}

// ---------- 起動 ----------
async function boot() {
  bindDecks(); bindBar(); bindPick();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    const st = await getSetting('loop:auto');
    if (st) {
      S.autoRate = st.rate || 0;
      S.decks = (st.decks || []).slice(0, 4).map((d, i) => Object.assign(blankDeck(i), d));
      while (S.decks.length < 4) S.decks.push(blankDeck(S.decks.length));
      S.master = 0.9; S.fb = st.fb ?? 0.7; S.absorb = -1; S.stemsPre = !!st.stemsPre; S.stemsShelf = st.stemsShelf !== false;
    }
  } catch (e) { $('start-note').textContent = 'FIELD のデータを読めません: ' + errText(e); }
  drawAll();
  $('start-go').onclick = async () => {
    $('start-go').disabled = true;
    try {
      await startAudio();
      // 前の状態を戻す(吸い込んだ音があればそれを、なければ棚から)
      for (let i = 0; i < 4; i++) {
        const d = S.decks[i];
        if (!d.src) continue;
        const buf = await readBuf('auto_' + i + '.f32', S.autoRate);
        if (buf) { d.seconds = buf.L.length / S.ctx.sampleRate; loadSeq[i]++; send({ type: 'load', i, L: buf.L, R: buf.R }, [buf.L.buffer, buf.R.buffer]); }
        else await reloadFromShelf(i);
      }
      for (let i = 0; i < 4; i++) pushDeck(i);
      pushMaster();
      S.started = true;
      $('start').hidden = true;
      holdScreen(true);
      drawAll(); kick();
      // 落ちて残った録音があれば棚へ
      const n = await recoverRecordings((base) => S.rec && S.rec.base === base);
      if (n) toast('前回の録音を FIELD の棚に入れました(' + n + '回分)', 4000);
      try { if (document.documentElement.requestFullscreen && matchMedia('(display-mode: browser)').matches) { /* ブラウザで開いたときは全画面にしない */ } } catch (e) { /* なし */ }
      try { await screen.orientation.lock('landscape'); } catch (e) { /* インストールしたアプリでないと効かない */ }
    } catch (e) {
      $('start-go').disabled = false;
      $('start-note').textContent = '音を出せません: ' + errText(e);
    }
  };
}
// FIELD が新しい版に入れ替わったとき(データベースの形が変わった)
addEventListener('field-db-old', () => toast('FIELD が新しくなりました。LOOP を閉じて開き直してください', 8000));
document.getElementById('app').addEventListener('contextmenu', (e) => e.preventDefault()); // 長押しでメニューや選択が出ないように
// 開いている画面(メニュー・素材とテープ)は、外側をタップしても閉じる
document.addEventListener('pointerdown', (e) => {
  for (const id of ['sess', 'sheet']) {
    const sh = $(id);
    if (!sh.hidden && !sh.contains(e.target) && !e.target.closest('#b-menu, .label')) { sh.hidden = true; e.stopPropagation(); e.preventDefault(); }
  }
}, true);
boot();
