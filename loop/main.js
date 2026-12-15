// LOOP: 4本のテープループで重ね・ずらし・崩しながら演奏し、その場で録る(スケッチ用)
// 素材は FIELD の棚から。録った音は FIELD の棚に戻す(書き出しは FIELD の「渡す」)
import {
  materials, getPeaks, getTake, getSetting, putSetting, loadRegion, nextLoopCode, shelveRecording, recoverRecordings, storageFree, MAX_LOOP, STEMS
} from './lib/library.js';
import { tapeAuto, tapeProfile } from '../field/lib/chain.js';
import { shortCode } from '../field/lib/names.js';
import { resample } from '../field/lib/dsp/util.js';

export const VERSION = 'loop-0.1.1';
const $ = (id) => document.getElementById(id);
const COLORS = ['#E8913A', '#F2D04B', '#8FBF7A', '#C9A8F0'];
const TAPES = [['pico', '極小カセット'], ['micro', 'マイクロカセット'], ['answer', '留守電テープ'], ['c90', 'すり切れC90']];
const STOPS = [0.3, 0.5, 0.7, 1.0];
const W_REF = Math.PI; // 速度1のとき、リールは1秒に半回転
const REC_MAX = 600;   // 秒。1回の録音の最長

const blankDeck = () => ({ src: null, name: '', seconds: 0, speedSet: 1, vol: 0.8, pan: 0, mute: false, degrade: 0, tape: 'c90', holdTime: 0.5, inMix: true, gen: 0 });
const S = {
  decks: Array.from({ length: 4 }, blankDeck), master: 0.9, fb: 0.7, absorb: -1, stemsPre: false, stemsShelf: true,
  started: false, ctx: null, node: null, eng: { pos: [0, 0, 0, 0], speed: [0, 0, 0, 0], peak: [0, 0, 0, 0], dirty: [false, false, false, false] },
  angle: [[0, 0], [0, 0], [0, 0], [0, 0]], rec: null, pick: null
};
window.__loop = { S, VERSION };

function toast(t, ms = 2600) { const el = $('toast'); el.textContent = t; el.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), ms); }
const errText = (e) => (e && (e.message || e.name)) || String(e);
const send = (m, tr) => { if (S.node) S.node.port.postMessage(m, tr || []); };

// ---------- 保存(アプリを閉じても戻る) ----------
let saveT = 0;
function autoState() { return { decks: S.decks, master: S.master, fb: S.fb, absorb: S.absorb, stemsPre: S.stemsPre, stemsShelf: S.stemsShelf, rate: S.ctx ? S.ctx.sampleRate : 0 }; }
function saveNow() { clearTimeout(saveT); return putSetting('loop:auto', autoState()).catch(() => {}); }
addEventListener('pagehide', () => { persistDirty(false); saveNow(); });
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
  send({ type: 'set', i, key: 'pan', value: d.pan });
  send({ type: 'set', i, key: 'mute', value: d.mute });
  send({ type: 'set', i, key: 'holdTime', value: d.holdTime });
  send({ type: 'set', i, key: 'inMix', value: d.inMix });
  pushTape(i);
}
function pushTape(i) {
  const d = S.decks[i], a = tapeAuto(d.tape, d.degrade);
  send({ type: 'tape', i, degrade: d.degrade / 100, value: Object.assign(a, { hp: tapeProfile(d.tape).hp }) });
}
function pushMaster() { send({ type: 'master', value: { master: S.master, fb: S.fb, absorb: S.absorb, absorbOn: S.absorb >= 0, stemsPre: S.stemsPre } }); saveState(); }

// ---------- デッキを描く ----------
function deckHtml(i) {
  const right = i % 2 === 1;
  return '<div class="deck' + (right ? ' right' : '') + '" id="d' + i + '" style="--lc:' + COLORS[i] + '">' +
    '<div class="ctrl">' +
      '<div class="row"><button class="key" data-a="slow" aria-label="L' + (i + 1) + ' 遅く">‹</button><div class="spd lcd" data-a="spd" role="slider" tabindex="0" aria-label="L' + (i + 1) + ' 速度"></div><button class="key" data-a="fast" aria-label="L' + (i + 1) + ' 速く">›</button></div>' +
      '<div class="row"><button class="key mute" data-a="mute" aria-pressed="false" aria-label="L' + (i + 1) + ' ミュート"><span class="lamp"></span>M</button><button class="key" data-a="more" aria-label="L' + (i + 1) + ' の詳細">…</button><button class="key abs" data-a="abs" aria-pressed="false" aria-label="L' + (i + 1) + ' を吸い込み先に"><span class="lamp"></span>吸</button></div>' +
      '<div class="deg" data-a="deg" role="slider" tabindex="0" aria-label="L' + (i + 1) + ' 劣化度"><div class="fill"></div><span>劣化</span><span class="v">0</span></div>' +
    '</div>' +
    '<div class="mech" data-a="mech">' +
      '<div class="label"><b>L' + (i + 1) + '</b><span class="nm">—</span><span class="tally"></span><span class="ln mono"></span></div>' +
      '<svg viewBox="0 0 220 136" preserveAspectRatio="xMidYMid meet" aria-hidden="true">' +
        '<g class="tapepath"><path class="tp" d="" fill="none" stroke="#4A3A2C" stroke-width="3"/></g>' +
        [0, 1].map((r) => '<g class="reel" data-r="' + r + '"><circle cx="' + (r ? 160 : 60) + '" cy="72" r="44" fill="#1F1D1A" stroke="#3A3630" stroke-width="2"/>' +
          '<circle class="pack" cx="' + (r ? 160 : 60) + '" cy="72" r="30" fill="#3A2C20"/>' +
          '<g class="spokes" transform="rotate(0 ' + (r ? 160 : 60) + ' 72)"><circle cx="' + (r ? 160 : 60) + '" cy="72" r="11" fill="#EDE6D6"/>' +
          [0, 120, 240].map((a) => '<rect x="' + ((r ? 160 : 60) - 2.5) + '" y="58" width="5" height="12" rx="1" fill="#EDE6D6" transform="rotate(' + a + ' ' + (r ? 160 : 60) + ' 72)"/>').join('') +
          '<circle cx="' + (r ? 160 : 60) + '" cy="72" r="4" fill="#1F1D1A"/></g></g>').join('') +
        '<rect x="98" y="120" width="24" height="12" rx="2" fill="#55504A"/><circle class="lamp" cx="110" cy="126" r="3" fill="#3A2A18"/>' +
      '</svg>' +
      [0, 1].map((r) => '<div class="reelhit" data-r="' + r + '" aria-label="L' + (i + 1) + ' リール(押さえると止まる、回すとスクラブ)"></div>').join('') +
      '<div class="empty" hidden><button class="key main" data-a="load">＋ 素材を入れる</button></div>' +
    '</div></div>';
}
function layoutHits(i) {
  // リールの当たり判定を、SVG のリールの位置に合わせる(少し大きめ)
  const mech = document.querySelector('#d' + i + ' .mech'), r = mech.getBoundingClientRect();
  const sc = Math.min(r.width / 220, r.height / 136), ox = (r.width - 220 * sc) / 2, oy = (r.height - 136 * sc) / 2;
  mech.querySelectorAll('.reelhit').forEach((h) => {
    const cx = (h.dataset.r === '1' ? 160 : 60) * sc + ox, cy = 72 * sc + oy, R = Math.max(46, 52 * sc);
    Object.assign(h.style, { left: cx - R + 'px', top: cy - R + 'px', width: 2 * R + 'px', height: 2 * R + 'px' });
  });
}
function drawDeck(i) {
  const d = S.decks[i], el = $('d' + i);
  el.querySelector('.nm').textContent = d.src ? d.name || '(メモなし)' : '空';
  el.querySelector('.ln').textContent = d.src ? d.seconds.toFixed(1) + 's' : '';
  el.querySelector('.tally').textContent = d.gen ? '世代' + d.gen : '';
  el.querySelector('.empty').hidden = !!d.src;
  el.querySelector('svg').style.visibility = d.src ? 'visible' : 'hidden';
  const sp = el.querySelector('.spd');
  sp.textContent = (d.speedSet >= 0 ? '+' : '') + d.speedSet.toFixed(2);
  sp.classList.toggle('snap', Math.abs(Math.abs(d.speedSet) - 1) < 1e-6);
  sp.setAttribute('aria-valuetext', d.speedSet.toFixed(2));
  const m = el.querySelector('.mute'); m.classList.toggle('on', d.mute); m.setAttribute('aria-pressed', String(d.mute));
  const a = el.querySelector('.abs'); a.classList.toggle('on', S.absorb === i); a.setAttribute('aria-pressed', String(S.absorb === i));
  el.classList.toggle('target', S.absorb === i);
  el.classList.toggle('muted', d.mute);
  el.classList.toggle('empty-deck', !d.src);
  el.querySelector('.mech .lamp').setAttribute('fill', S.absorb === i ? '#8FB8E8' : '#3A2A18'); // ヘッドのランプ
  const g = el.querySelector('.deg');
  g.querySelector('.fill').style.width = d.degrade + '%';
  g.querySelector('.v').textContent = Math.round(d.degrade);
  g.setAttribute('aria-valuetext', Math.round(d.degrade) + '');
  // ラベルは劣化と世代で黄ばむ(FIELD の棚と同じ考え方)
  const y = Math.min(1, (d.degrade / 100) * 0.6 + d.gen * 0.04);
  el.querySelector('.label').style.background = 'color-mix(in srgb, #EDE6D6 ' + Math.round((1 - y) * 100) + '%, #CDB27A)';
}
function drawAll() { for (let i = 0; i < 4; i++) drawDeck(i); drawBar(); document.body.classList.toggle('absorbing', S.absorb >= 0); }

// リールの回転と巻き量・テープの揺れ(毎フレーム)
let raf = 0, lastT = 0, lastPos = [0, 0, 0, 0];
function kick() { if (!raf) raf = requestAnimationFrame(frame); }
function frame(t) {
  raf = 0;
  const dt = lastT ? Math.min(0.1, (t - lastT) / 1000) : 0; lastT = t;
  let moving = false;
  for (let i = 0; i < 4; i++) {
    const d = S.decks[i], el = $('d' + i);
    if (!d.src) continue;
    const pos = S.eng.pos[i] || 0, sp = S.eng.speed[i] || 0;
    if (!G[i] || G[i].kind !== 'scrub') { S.angle[i][0] += sp * W_REF * dt * 57.3; S.angle[i][1] += sp * W_REF * dt * 57.3; }
    if (Math.abs(sp) > 0.001) moving = true;
    const packs = el.querySelectorAll('.pack'), spokes = el.querySelectorAll('.spokes');
    const rL = 18 + 24 * (1 - pos), rR = 18 + 24 * pos; // 左が送り出し、右が巻き取り
    packs[0].setAttribute('r', rL.toFixed(1)); packs[1].setAttribute('r', rR.toFixed(1));
    spokes[0].setAttribute('transform', 'rotate(' + (S.angle[i][0] % 360).toFixed(1) + ' 60 72)');
    spokes[1].setAttribute('transform', 'rotate(' + (S.angle[i][1] % 360).toFixed(1) + ' 160 72)');
    // テープの道: 左のリール → ヘッド → 右のリール。劣化が強いと小刻みに揺れる
    const j = d.degrade > 0 && Math.abs(sp) > 0.01 ? (Math.random() * 2 - 1) * 1.5 * (d.degrade / 100) : 0;
    el.querySelector('.tp').setAttribute('d', 'M' + (60 - rL * 0.2).toFixed(1) + ' ' + (72 + rL).toFixed(1) + ' L100 ' + (122 + j).toFixed(1) + ' L120 ' + (122 - j).toFixed(1) + ' L' + (160 + rR * 0.2).toFixed(1) + ' ' + (72 + rR).toFixed(1));
    // 吸い込みの世代: 吸い込み先が1周したら1つ数える
    if (S.absorb === i && Math.abs(sp) > 0.01 && ((sp > 0 && pos < lastPos[i] - 0.5) || (sp < 0 && pos > lastPos[i] + 0.5))) { d.gen++; drawDeck(i); saveState(); }
    lastPos[i] = pos;
  }
  if (S.rec) moving = true;
  if (moving || Object.values(G).some(Boolean)) raf = requestAnimationFrame(frame);
}

// ---------- 指の操作 ----------
const G = {}; // デッキごとの、いまの指(リール)
function bindDecks() {
  const box = $('decks');
  box.innerHTML = [0, 1, 2, 3].map(deckHtml).join('');
  for (let i = 0; i < 4; i++) bindDeck(i);
  const relayout = () => { for (let i = 0; i < 4; i++) layoutHits(i); };
  window.addEventListener('resize', relayout);
  screen.orientation && screen.orientation.addEventListener && screen.orientation.addEventListener('change', () => setTimeout(relayout, 200));
  setTimeout(relayout, 50);
}
function bindDeck(i) {
  const el = $('d' + i);
  // リール: 押さえる → 止まる、回す → スクラブ、離す → 惰性
  el.querySelectorAll('.reelhit').forEach((h) => {
    h.addEventListener('pointerdown', (e) => {
      if (!S.decks[i].src || G[i] || e.width > 70) return; // てのひらは無視
      e.preventDefault();
      h.setPointerCapture(e.pointerId);
      const r = h.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const g = G[i] = { id: e.pointerId, kind: 'wait', cx, cy, a: Math.atan2(e.clientY - cy, e.clientX - cx), t: performance.now(), w: 0, x0: e.clientX, y0: e.clientY, reel: Number(h.dataset.r) };
      g.timer = setTimeout(() => { if (G[i] === g && g.kind === 'wait') { g.kind = 'hold'; send({ type: 'gesture', i, mode: 'hold' }); pressRing(e.clientX, e.clientY); } }, 60);
      kick();
    });
    h.addEventListener('pointermove', (e) => {
      const g = G[i];
      if (!g || g.id !== e.pointerId) return;
      const a = Math.atan2(e.clientY - g.cy, e.clientX - g.cx), now = performance.now();
      let da = a - g.a; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
      const dist = Math.hypot(e.clientX - g.x0, e.clientY - g.y0);
      if (g.kind !== 'scrub' && dist < 6) return;
      const dt = Math.max(0.004, (now - g.t) / 1000);
      g.w = g.w * 0.5 + (da / dt) * 0.5; // 角速度(なめらかに)
      g.a = a; g.t = now;
      if (g.kind !== 'scrub') { clearTimeout(g.timer); g.kind = 'scrub'; }
      const sp = Math.max(-4, Math.min(4, g.w / W_REF));
      send({ type: 'gesture', i, mode: 'scrub', value: sp });
      // 見た目のリールは指と一緒に回る
      S.angle[i][0] += da * 57.3; S.angle[i][1] += da * 57.3;
    });
    const end = (e) => {
      const g = G[i];
      if (!g || g.id !== e.pointerId) return;
      clearTimeout(g.timer);
      delete G[i];
      if (g.kind === 'scrub') {
        // 最後の動きから時間が経っていたら、止めてから離したとみなす
        const idle = performance.now() - g.t > 80;
        send({ type: 'gesture', i, mode: 'coast', value: idle ? 0 : Math.max(-4, Math.min(4, g.w / W_REF)) });
      } else send({ type: 'gesture', i, mode: 'run' });
      kick();
    };
    h.addEventListener('pointerup', end);
    h.addEventListener('pointercancel', end);
    h.addEventListener('lostpointercapture', end);
  });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  // 速度: ‹ › は 0.05 ずつ(押し続けると連続)、数字を左右に引くと連続で変わる。±1 と 0 で吸着
  const setSpeed = (v, fromDrag) => {
    const d = S.decks[i], old = d.speedSet;
    v = Math.max(-2, Math.min(2, Math.round(v * 100) / 100));
    if (fromDrag) for (const s of [-1, 0, 1]) if (Math.abs(v - s) < 0.06) v = s;
    if ((old < 1 && v >= 1) || (old > 1 && v <= 1) || (old > -1 && v <= -1) || (old < -1 && v >= -1) || (old !== 0 && v === 0)) if (navigator.vibrate) navigator.vibrate(8);
    d.speedSet = v;
    send({ type: 'set', i, key: 'speedSet', value: v });
    drawDeck(i); saveState(); kick();
  };
  for (const [a, dv] of [['slow', -0.05], ['fast', 0.05]]) {
    const b = el.querySelector('[data-a="' + a + '"]');
    let timer = 0, n = 0;
    const halt = () => { clearTimeout(timer); timer = 0; };
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      setSpeed(S.decks[i].speedSet + dv); n = 0;
      const again = () => { setSpeed(S.decks[i].speedSet + dv); n++; timer = setTimeout(again, n > 8 ? 40 : 90); };
      timer = setTimeout(again, 400);
    });
    b.addEventListener('pointerup', halt); b.addEventListener('pointercancel', halt); b.addEventListener('pointerleave', halt);
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSpeed(S.decks[i].speedSet + dv); } });
  }
  relDrag(el.querySelector('.spd'), () => S.decks[i].speedSet, (v) => setSpeed(v, true), 4 / 300, { left: () => setSpeed(S.decks[i].speedSet - 0.05), right: () => setSpeed(S.decks[i].speedSet + 0.05) });
  relDrag(el.querySelector('.deg'), () => S.decks[i].degrade, (v) => { S.decks[i].degrade = Math.max(0, Math.min(100, Math.round(v))); pushTape(i); drawDeck(i); saveState(); }, 100 / 150);
  el.querySelector('[data-a="mute"]').onclick = () => { const d = S.decks[i]; d.mute = !d.mute; send({ type: 'set', i, key: 'mute', value: d.mute }); drawDeck(i); saveState(); };
  el.querySelector('[data-a="abs"]').onclick = () => {
    if (!S.decks[i].src) { toast('先に素材を入れてください'); return; }
    S.absorb = S.absorb === i ? -1 : i;
    pushMaster(); drawAll();
    toast(S.absorb === i ? 'L' + (i + 1) + ' がほかのループを吸い込み中 — 前の音は1周ごとに' + Math.round(S.fb * 100) + '%残る' : '吸い込みを止めました', 3500);
  };
  el.querySelector('[data-a="more"]').onclick = () => openSheet(i);
  el.querySelector('[data-a="load"]').onclick = () => openPick(i);
  // ラベルの長押しでも詳細(リールでは開かない)
  const label = el.querySelector('.label');
  let lp = 0;
  label.addEventListener('pointerdown', (e) => { lp = setTimeout(() => { pressRing(e.clientX, e.clientY); openSheet(i); }, 500); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) label.addEventListener(ev, () => clearTimeout(lp));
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
  for (const [id, v] of [['b-fb', S.fb], ['b-vol', S.master]]) {
    $(id).querySelector('.v').textContent = Math.round(v * 100) + '%';
    $(id).querySelector('.fill').style.width = v * 100 + '%';
    $(id).setAttribute('aria-valuetext', Math.round(v * 100) + '%');
  }
}
function bindBar() {
  relDrag($('b-fb'), () => S.fb, (v) => { S.fb = Math.max(0, Math.min(0.95, v)); pushMaster(); drawBar(); }, 1 / 140);
  relDrag($('b-vol'), () => S.master, (v) => { S.master = Math.max(0, Math.min(1.5, v)); pushMaster(); drawBar(); }, 1 / 140);
  $('b-sess').onclick = openSess;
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
  $('b-rec').classList.add('live'); $('b-reel').classList.add('spin'); $('b-time').classList.add('lit');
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
  $('b-rec').classList.remove('live', 'holding'); $('b-reel').classList.remove('spin'); $('b-time').classList.remove('lit', 'warn');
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
  $('b-rec').classList.remove('live'); $('b-reel').classList.remove('spin'); $('b-time').classList.remove('lit', 'warn');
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
  sh.style.left = i % 2 ? 'auto' : '0'; sh.style.right = i % 2 ? '0' : 'auto';
  const seg = (k, opts, cur) => '<div class="seg" data-k="' + k + '">' + opts.map(([v, t]) => '<button data-v="' + v + '" class="' + (String(cur) === String(v) ? 'on' : '') + '">' + t + '</button>').join('') + '</div>';
  sh.innerHTML = '<h2>L' + (i + 1) + ' の詳細<button class="key" data-x="1" aria-label="閉じる">×</button></h2>' +
    '<div class="strip lcd" data-s="vol" role="slider" tabindex="0" aria-label="音量"><b>音量</b><span class="v"></span><div class="fill"></div></div>' +
    '<div class="strip lcd" data-s="pan" role="slider" tabindex="0" aria-label="パン"><b>パン</b><span class="v"></span><div class="fill"></div></div>' +
    '<div class="opt"><span>テープ</span>' + seg('tape', TAPES, d.tape) + '</div>' +
    '<div class="opt"><span>押さえて止まるまで</span>' + seg('holdTime', STOPS.map((s) => [s, s + '秒']), d.holdTime) + '</div>' +
    '<div class="opt"><span>吸い込み先のとき、自分の音も鳴らす</span>' + seg('inMix', [[true, 'はい'], [false, 'いいえ']], d.inMix) + '</div>' +
    '<div class="opt"><button class="key" data-act="pick">素材を替える</button><button class="key" data-act="reset"' + (d.gen ? '' : ' disabled') + '>元の素材に戻す</button><button class="key" data-act="clear">空にする</button></div>';
  const draw = () => {
    const v = sh.querySelector('[data-s="vol"]'), p = sh.querySelector('[data-s="pan"]');
    v.querySelector('.v').textContent = Math.round(d.vol * 100) + '%'; v.querySelector('.fill').style.width = Math.min(100, d.vol * 100 / 1.2) + '%';
    p.querySelector('.v').textContent = d.pan === 0 ? '中央' : (d.pan < 0 ? '左 ' : '右 ') + Math.round(Math.abs(d.pan) * 100); p.querySelector('.fill').style.width = ((d.pan + 1) / 2) * 100 + '%';
  };
  relDrag(sh.querySelector('[data-s="vol"]'), () => d.vol, (x) => { d.vol = Math.max(0, Math.min(1.2, x)); send({ type: 'set', i, key: 'vol', value: d.vol }); draw(); saveState(); }, 1.2 / 200);
  relDrag(sh.querySelector('[data-s="pan"]'), () => d.pan, (x) => { d.pan = Math.max(-1, Math.min(1, Math.abs(x) < 0.05 ? 0 : x)); send({ type: 'set', i, key: 'pan', value: d.pan }); draw(); saveState(); }, 2 / 200);
  draw();
  sh.onclick = async (e) => {
    if (e.target.closest('[data-x]')) { sh.hidden = true; return; }
    const b = e.target.closest('.seg[data-k] button');
    if (b) {
      const k = b.parentElement.dataset.k, raw = b.dataset.v, v = k === 'tape' ? raw : k === 'inMix' ? raw === 'true' : Number(raw);
      d[k] = v;
      if (k === 'tape') pushTape(i); else send({ type: 'set', i, key: k, value: v });
      b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      saveState(); drawDeck(i); return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'pick') { sh.hidden = true; openPick(i); }
    else if (act.dataset.act === 'reset') {
      if (S.absorb === i) { S.absorb = -1; pushMaster(); }
      await reloadFromShelf(i);
      d.gen = 0; pushDeck(i); removeBuf('auto_' + i + '.f32');
      sh.hidden = true; drawAll(); saveState();
      toast('L' + (i + 1) + ' を元の素材に戻しました');
    }
    else if (act.dataset.act === 'clear') {
      if (!confirm('L' + (i + 1) + ' を空にしますか?(吸い込んだ音も消えます)')) return;
      Object.assign(d, blankDeck()); loadSeq[i]++; send({ type: 'clear', i }); removeBuf('auto_' + i + '.f32');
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
function closePick() { stopAud(); $('pick').hidden = true; $('play').hidden = false; setTimeout(() => { for (let i = 0; i < 4; i++) layoutHits(i); }, 30); }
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
      d.src = { id: t.id, start: P.sel[0], end: P.sel[1] }; d.name = t.memo || t.code; d.seconds = buf.seconds; d.gen = 0;
      loadSeq[i]++;
      send({ type: 'load', i, L: buf.L, R: buf.R }, [buf.L.buffer, buf.R.buffer]);
      pushDeck(i);
      removeBuf('auto_' + i + '.f32'); // 吸い込みの記録は新しい素材で上書き
      saveState();
      closePick(); drawAll(); kick();
      toast('L' + (i + 1) + ' に入れました(' + buf.seconds.toFixed(1) + '秒)');
      getSetting('loop:hinted').then((h) => { if (!h) { putSetting('loop:hinted', true).catch(() => {}); setTimeout(() => toast('リールを触ってみて(押さえる・回す・はじく)', 4000), 2600); } }).catch(() => {});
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
  sh.innerHTML = '<h2>セッション<button class="key" data-x="1" aria-label="閉じる">×</button></h2>' +
    '<div class="slist">' + (list.length ? list.map((s) => '<div class="srow"><button class="key" data-load="' + s.id + '">' + s.name.replace(/[<>&"]/g, '') + '</button><button class="key" data-del="' + s.id + '" aria-label="消す">✕</button></div>').join('') : '<p class="muted">保存したセッションはまだありません</p>') + '</div>' +
    '<div class="opt"><button class="key main" data-act="save"' + (list.length >= 8 ? ' disabled' : '') + '>今の状態を保存(最大8)</button></div>' +
    '<div class="opt"><span>ステムも棚に入れる</span><div class="seg" data-k="stemsShelf"><button data-v="true" class="' + (S.stemsShelf ? 'on' : '') + '">はい</button><button data-v="false" class="' + (!S.stemsShelf ? 'on' : '') + '">いいえ(全体だけ)</button></div></div>' +
    '<div class="opt"><span>ステムの録り方</span><div class="seg" data-k="stemsPre"><button data-v="false" class="' + (!S.stemsPre ? 'on' : '') + '">音量・劣化のあと</button><button data-v="true" class="' + (S.stemsPre ? 'on' : '') + '">劣化のあと・音量の前</button></div></div>' +
    '<p class="muted">' + lat + '<br>' + stats + '<br>' + VERSION + ' <button class="key" data-act="update">更新を確かめる</button></p>';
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
      list.push({ id, name, rate: S.ctx.sampleRate, state: JSON.parse(JSON.stringify({ decks: S.decks, master: S.master, fb: S.fb, absorb: S.absorb })) });
      await putSetting('loop:sessions', list); toast('保存しました: ' + name); openSess();
    } else if (act && act.dataset.act === 'update') { checkUpdate(true); }
  };
  sh.hidden = false;
}
async function loadSession(s) {
  if (!s) return;
  S.absorb = -1; pushMaster(); // 読み込みのあいだに、前の吸い込み先が新しい音を書き換えないように
  for (let i = 0; i < 4; i++) loadSeq[i]++;
  for (let i = 0; i < 4; i++) {
    const d = Object.assign(blankDeck(), s.state.decks[i] || {});
    S.decks[i] = d;
    const buf = d.src ? await readBuf('s_' + s.id + '_' + i + '.f32', s.rate) : null;
    if (buf) { d.seconds = buf.L.length / S.ctx.sampleRate; send({ type: 'load', i, L: buf.L, R: buf.R }, [buf.L.buffer, buf.R.buffer]); }
    else if (d.src) await reloadFromShelf(i);
    else send({ type: 'clear', i });
    pushDeck(i);
    await removeBuf('auto_' + i + '.f32');
  }
  S.master = s.state.master; S.fb = s.state.fb; S.absorb = s.state.absorb ?? -1;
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
    Object.assign(d, blankDeck()); loadSeq[i]++;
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
  if (document.hidden) { persistDirty(false); saveNow(); }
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
      S.decks = (st.decks || []).slice(0, 4).map((d) => Object.assign(blankDeck(), d));
      while (S.decks.length < 4) S.decks.push(blankDeck());
      S.master = st.master ?? 0.9; S.fb = st.fb ?? 0.7; S.absorb = -1; S.stemsPre = !!st.stemsPre; S.stemsShelf = st.stemsShelf !== false;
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
      for (let i = 0; i < 4; i++) layoutHits(i);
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
boot();
