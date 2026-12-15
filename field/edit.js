// 切る・いじる画面: 区間(トリム)、印、切る角度、フェード・リバース・ノーマライズ、印で分割。
// 元のカセットは変えず、結果は新しいカセットとして棚に入れる
import { getTake, putTake, updateTake, getPeaks, putPeaks, listTakes, deleteTake } from './lib/db.js';
import { deleteTakeFile, deleteFileNamed } from './lib/store.js';
import { render, ANGLES } from './lib/render.js';
import { nextCode, fmtLen } from './lib/names.js';
import { getTakeFile } from './lib/store.js';
import { initChainUI, setChain, draw as drawChain } from './chain-ui.js';
import { activeChain, resolve, chainDegrade } from './lib/chain.js';

const $ = (id) => document.getElementById(id);
const E = {
  take: null, trim: [0, 0], sel: -1, cursor: 0, angle: 45, fadeIn: 0, fadeOut: 0, reverse: false, normalize: false,
  playEnd: 0, playing: false, loop: false, loopKind: '', view: [0, 0], pick: 0, peaks: null, fine: null, scale: 1
};
const CHAIN_MAX_IN = 180;  // 秒。チェーンをかけられる区間の長さ(メモリを守るため)
const CHAIN_MAX_OUT = 600; // 秒。チェーンの出力の長さの上限
const LOOP_MAX = 60; // 秒。これより長い区間のループは、つなぎ目に少し隙間が出る方式になる
// 切り出しは画面とは別に1本ずつ。どのカセットを開いても、終わるまで作る・切る・消すは押せない
let job = null; // { srcId, text }
const busy = () => !!job;
let D = null; // main.js から受け取る道具

const sec = (f) => f / E.take.sampleRate;
const fmtSec = (s) => Math.floor(s / 60) + ':' + (s % 60).toFixed(1).padStart(4, '0');

export function initEdit(deps) {
  D = deps;
  bind();
  initChainUI({
    onChange: chainChanged,
    takes: () => (E.takesList || []).filter((x) => !E.take || x.id !== E.take.id),
    pieces: () => (E.take ? marksIn().length + 1 : 0),
    split: () => (E.take ? marksIn().length > 0 : false),
    onKite: () => { if (!E.playing) play(); }
  });
  $('c-fx').onclick = toggleFx;
  // 前回の試聴ファイルを片付ける
  cleaned = navigator.storage.getDirectory().then((r) => r.removeEntry('preview', { recursive: true })).catch(() => {});
}

// ---------- 開く ----------
// over: 作り直しのとき、元のカセットに載せる区間・チェーン(加工したカセットの recipe)
export async function openEdit(id, over) {
  if (E.take) { stop(); cancelPreview(); await saveEdit(true); } // いじる画面から別のカセットへ移るとき
  await pending; // 直前の保存が終わってから読む(古い内容を出さない)
  const take = await getTake(id);
  if (!take || take.status !== 'done') { D.toast('このカセットは開けません'); return false; }
  D.stopPlay();
  E.take = take;
  const ed = Object.assign({}, take.edit || {}, over || {});
  E.trim = Array.isArray(ed.trim) && ed.trim[1] > ed.trim[0] && ed.trim[1] <= take.frames ? ed.trim.slice() : [0, take.frames];
  E.angle = ed.angle || 45; E.fadeIn = ed.fadeIn || 0; E.fadeOut = ed.fadeOut || 0;
  E.reverse = !!ed.reverse; E.normalize = !!ed.normalize;
  E.sel = -1; E.cursor = E.trim[0]; E.view = [0, take.frames]; fineFile = null;
  E.chain = Array.isArray(ed.chain) ? JSON.parse(JSON.stringify(ed.chain)) : [];
  E.fx = true;
  setChain(E.chain); invalidatePreview(); drawFx(); chainStatus('');
  $('e-memo').value = take.memo || '';
  $('e-meta').textContent = take.code + '・' + fmtLen(sec(take.frames)) + '・' + (take.mode === 'phone' ? '端末の色' : take.mode === 'loop' ? 'LOOP の録音' : '素材') +
    (take.parent ? '・加工済み' : '') + (take.recovered ? '・復元' : '');
  E.peaks = await getPeaks(id);
  E.takesList = (await listTakes()).filter((x) => x.status === 'done');
  // 加工したカセットなら、元に戻って作り直せる
  const parent = take.parent && take.recipe && E.takesList.find((x) => x.id === take.parent);
  $('e-redo').hidden = !parent;
  $('e-redo').onclick = parent ? () => {
    const r = take.recipe;
    if (!confirm('元のカセット(' + parent.code + ')の区間とチェーンを、この加工のときのものに置き換えますか?')) return;
    // 印で切った2本目以降は、種がずれていた(断片ごとに違う結果)。同じ結果になるよう種をそろえる
    const chain = JSON.parse(JSON.stringify(r.chain || []));
    if (r.index) for (const m of chain) if (m.seed != null) m.seed += r.index * 7919;
    openEdit(parent.id, { trim: [r.start, r.end], angle: r.angle, fadeIn: r.fadeIn, fadeOut: r.fadeOut, reverse: r.reverse, normalize: r.normalize, chain })
      .then((ok) => { if (!ok) return; saveEdit(); D.toast('元のカセットに、同じ区間とチェーンを載せました'); });
  } : null;
  D.go('edit');
  drawWave();
  showBusy();
  return true;
}

// ---------- 表示範囲(拡大)と波形 ----------
const COLS = 400;
function svgFrom(cols) {
  let d = '';
  for (let x = 0; x < cols.length; x++) {
    const h = Math.max(0.5, cols[x] * 52);
    d += 'M' + x + ' ' + (56 - h).toFixed(1) + 'V' + (56 + h).toFixed(1);
  }
  return '<svg viewBox="0 0 ' + cols.length + ' 112" preserveAspectRatio="none" aria-hidden="true"><path d="' + d + '" stroke="#A88A6A" stroke-width="1"/></svg>';
}
// 0.1秒ごとの概略から、表示範囲の列を作る
function colsFromPeaks(v0, v1) {
  const t = E.take, pk = E.peaks || [], step = t.sampleRate / 10, out = new Array(COLS).fill(0);
  for (let x = 0; x < COLS; x++) {
    const a = Math.floor((v0 + ((v1 - v0) * x) / COLS) / step), b = Math.max(a + 1, Math.ceil((v0 + ((v1 - v0) * (x + 1)) / COLS) / step));
    let m = 0;
    for (let i = a; i < b && i < pk.length; i++) if (pk[i] > m) m = pk[i];
    out[x] = m / 255;
  }
  return out;
}
// 拡大したときは、元のデータから細かい波形を作る(40秒以内のときだけ。メモリを使いすぎないため)
let fineToken = 0, fineTimer = 0, fineFile = null;
async function loadFine(v0, v1) {
  const t = E.take, my = ++fineToken;
  if (!fineFile || fineFile.id !== t.id) fineFile = { id: t.id, file: await getTakeFile(t.id) };
  const file = fineFile.file;
  if (!file || my !== fineToken) return;
  const ch = t.channels, fb = 4 * ch, n = v1 - v0, out = new Array(COLS).fill(0);
  const CH = 48000 * 4;
  for (let f = v0; f < v1; f += CH) {
    const g = Math.min(v1, f + CH);
    const x = new Float32Array(await file.slice(f * fb, g * fb).arrayBuffer());
    if (my !== fineToken) return;
    for (let i = 0; i < x.length; i++) {
      const col = Math.min(COLS - 1, Math.floor(((f + Math.floor(i / ch) - v0) / n) * COLS));
      const a = x[i] < 0 ? -x[i] : x[i];
      if (a > out[col]) out[col] = a;
    }
  }
  if (my !== fineToken || E.take !== t || E.view[0] !== v0 || E.view[1] !== v1) return;
  $('e-wave').innerHTML = svgFrom(out.map((v) => Math.min(1, v)));
}
function drawWave() {
  const t = E.take;
  if (!t) return;
  const [v0, v1] = E.view;
  $('e-wave').innerHTML = svgFrom(colsFromPeaks(v0, v1));
  // 細かい波形は、表示が落ち着いてから読む(引いている間に何度も読まない)
  clearTimeout(fineTimer); fineToken++;
  if (v1 - v0 <= t.sampleRate * 40) fineTimer = setTimeout(() => loadFine(v0, v1).catch(() => {}), 150);
  drawAll();
}
function setView(v0, v1) {
  const t = E.take, minSpan = Math.round(t.sampleRate * 0.2);
  let span = Math.max(minSpan, Math.min(t.frames, Math.round(v1 - v0)));
  let a = Math.round(v0);
  a = Math.max(0, Math.min(t.frames - span, a));
  if (a === E.view[0] && a + span === E.view[1]) return;
  E.view = [a, a + span];
  drawWave();
}
function zoom(factor, center) {
  const [v0, v1] = E.view, span = (v1 - v0) * factor;
  const c = center == null ? (srcPos() != null ? srcPos() : E.cursor) : center;
  setView(c - span / 2, c + span / 2);
}

// ---------- 時間の目盛り(ルーラー) ----------
const STEPS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
function drawRuler() {
  const t = E.take, [v0, v1] = E.view, span = (v1 - v0) / t.sampleRate;
  const w = $('e-ruler').clientWidth || 320;
  // ラベルが重ならない間隔(だいたい 44px 以上)
  const major = STEPS.find((s) => (s / span) * w >= 44) || 3600;
  const minor = major / 5;
  const a = Math.ceil(sec(v0) / minor) * minor;
  let h = '';
  for (let x = a; x <= sec(v1) + 1e-9; x += minor) {
    const u = (x * t.sampleRate - v0) / (v1 - v0), mj = Math.abs(x / major - Math.round(x / major)) < 1e-6;
    h += '<span class="' + (mj ? 'mj' : '') + '" style="left:' + (u * 100).toFixed(2) + '%;height:' + (mj ? 9 : 5) + 'px"></span>';
    if (mj && u > 0.02 && u < 0.98) h += '<b style="left:' + (u * 100).toFixed(2) + '%">' + rulerLabel(x, major) + '</b>';
  }
  $('e-ticks').innerHTML = h;
  // ループの帯(ループがオンのとき、区間の上に)
  $('e-loopbar').hidden = !E.loop;
  if (E.loop) {
    const l = Math.max(0, vx(E.trim[0])), r = Math.min(1, vx(E.trim[1]));
    $('e-loopbar').style.left = (l * 100) + '%'; $('e-loopbar').style.width = (Math.max(0, r - l) * 100) + '%';
  }
}
function rulerLabel(x, step) {
  const m = Math.floor(x / 60), s = x - m * 60;
  const d = step < 0.1 ? 2 : step < 1 ? 1 : 0;
  return (m ? m + ':' + s.toFixed(d).padStart(d ? 3 + d : 2, '0') : s.toFixed(d) + (step >= 1 ? 's' : ''));
}
// ルーラー: 触った位置へ再生位置を動かす(引けば追いかける)。鳴らしているなら、そこから鳴らし直す
function bindRuler() {
  const el = $('e-ruler');
  let g = null;
  const at = (x) => { const f = frameAt(x); E.cursor = Math.max(E.trim[0], Math.min(E.trim[1] - 1, f)); E.sel = -1; drawAll(); };
  el.addEventListener('pointerdown', (e) => { if (!E.take || g) return; g = e.pointerId; el.setPointerCapture(e.pointerId); at(e.clientX); });
  el.addEventListener('pointermove', (e) => { if (g === e.pointerId) at(e.clientX); });
  const end = (e) => { if (g !== e.pointerId) return; g = null; if (E.playing) startPlay(E.cursor); };
  el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  // 全体の帯: 枠を引くと表示が動く。枠の外を触るとそこへ
  const ov = $('e-over');
  let o = null;
  ov.addEventListener('pointerdown', (e) => {
    if (!E.take || o) return;
    const r = ov.getBoundingClientRect(), f = ((e.clientX - r.left) / r.width) * E.take.frames, span = E.view[1] - E.view[0];
    if (f < E.view[0] || f > E.view[1]) setView(f - span / 2, f + span / 2);
    o = { id: e.pointerId, x: e.clientX, v0: E.view[0] };
    ov.setPointerCapture(e.pointerId);
  });
  ov.addEventListener('pointermove', (e) => {
    if (!o || o.id !== e.pointerId) return;
    const r = ov.getBoundingClientRect(), span = E.view[1] - E.view[0], d = ((e.clientX - o.x) / r.width) * E.take.frames;
    setView(o.v0 + d, o.v0 + d + span);
  });
  const oe = (e) => { if (o && o.id === e.pointerId) o = null; };
  ov.addEventListener('pointerup', oe); ov.addEventListener('pointercancel', oe);
}

// ---------- 描く ----------
const vx = (f) => (f - E.view[0]) / Math.max(1, E.view[1] - E.view[0]); // 表示範囲の中の位置 0〜1
const pct = (f) => (Math.max(-0.05, Math.min(1.05, vx(f))) * 100).toFixed(3) + '%';
const inView = (f) => f >= E.view[0] && f <= E.view[1];
function marksIn() { return E.take.markers.filter((m) => m > E.trim[0] && m < E.trim[1]); }

function drawAll() {
  const t = E.take;
  if (!t) return;
  const [v0, v1] = E.view;
  const l = Math.max(0, Math.min(1, vx(E.trim[0]))), r = Math.max(0, Math.min(1, vx(E.trim[1])));
  $('e-shade-l').style.width = (l * 100).toFixed(3) + '%';
  $('e-shade-r').style.width = ((1 - r) * 100).toFixed(3) + '%';
  for (const [i, id, lid] of [[0, 'e-h-l', 'e-line-l'], [1, 'e-h-r', 'e-line-r']]) {
    const f = E.trim[i], vis = inView(f);
    $(lid).hidden = !vis; $(lid).style.left = pct(f);
    // 表示の外にあるつまみは、端に寄せて半分だけ見せる(引けば戻ってくる)
    $(id).style.left = vis ? pct(f) : (f < v0 ? '0%' : '100%');
    $(id).style.opacity = vis ? '1' : '.55';
    $(id).classList.toggle('active', E.pick === i);
    $(id).setAttribute('aria-valuetext', fmtSec(sec(f)));
  }
  const right = vx(E.trim[0]) > 0.5; // 重なったとき、動かせる余地がある方を上に
  $('e-h-l').style.zIndex = right ? 3 : 2;
  $('e-h-r').style.zIndex = right ? 2 : 3;
  $('e-cursor').hidden = !inView(E.cursor); $('e-cursor').style.left = pct(E.cursor);
  $('e-marks').innerHTML = t.markers.map((m, i) => inView(m) ? '<span class="mk' + (i === E.sel ? ' sel' : '') + '" style="left:' + pct(m) + ';transform:rotate(' + [-6, 5, -3, 7][i % 4] + 'deg)"></span>' : '').join('');
  // 分けたときの断片の名前(A, B, C…)
  const cuts = [E.trim[0]].concat(marksIn(), [E.trim[1]]);
  $('e-segs').innerHTML = cuts.length > 2 ? cuts.slice(0, -1).map((c, i) => { const m = (c + cuts[i + 1]) / 2; return inView(m) ? '<span style="left:' + pct(m) + '">' + String.fromCharCode(65 + (i % 26)) + '</span>' : ''; }).join('') : '';
  // 全体の中の位置
  drawRuler();
  $('e-editor').classList.toggle('looping', E.loop);
  // 加工がかかるのは区間の頭3分まで: それより後ろを斜線で
  const lim = E.trim[0] + CHAIN_MAX_IN * t.sampleRate;
  const showLim = activeChain(E.chain).length > 0 && E.fx && E.trim[1] > lim && lim < v1;
  $('e-limit').hidden = !showLim;
  if (showLim) { $('e-limit').style.left = (Math.max(0, vx(lim)) * 100).toFixed(2) + '%'; $('e-limit').style.right = ((1 - Math.min(1, vx(E.trim[1]))) * 100).toFixed(2) + '%'; }
  const T = Math.max(1, t.frames);
  $('e-ov-trim').style.left = (E.trim[0] / T * 100) + '%'; $('e-ov-trim').style.width = ((E.trim[1] - E.trim[0]) / T * 100) + '%';
  $('e-ov-view').style.left = (v0 / T * 100) + '%'; $('e-ov-view').style.width = Math.max(1.5, (v1 - v0) / T * 100) + '%';
  $('e-z-all').disabled = v0 === 0 && v1 === t.frames;
  $('e-z-in').disabled = v1 - v0 <= t.sampleRate * 0.2;
  $('e-z-out').disabled = v0 === 0 && v1 === t.frames;
  const n = cuts.length - 1;
  const zoomTxt = v1 - v0 < t.frames ? '・表示 ' + sec(v1 - v0).toFixed(sec(v1 - v0) < 10 ? 2 : 1) + '秒' : '';
  const fineTxt = E.scale < 1 ? '・細かく ×1/' + Math.round(1 / E.scale) : '';
  $('e-range').textContent = '区間 ' + fmtSec(sec(E.trim[0])) + ' – ' + fmtSec(sec(E.trim[1])) + '(' + sec(E.trim[1] - E.trim[0]).toFixed(2) + '秒)・印 ' + t.markers.length + zoomTxt + fineTxt;
  $('e-split').textContent = n > 1 ? '印のところで切る(' + n + '本)' : '印のところで切る';
  $('e-split').disabled = busy() || n < 2;
  $('e-delmark').disabled = busy() || E.sel < 0;
  // 印を選んでいるときは MARK が ×MARK(印を消す)に変わる
  $('e-addmark').hidden = E.sel >= 0; $('e-delmark').hidden = E.sel < 0;
  $('e-pick').querySelectorAll('button').forEach((b) => { const on = Number(b.dataset.p) === E.pick; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  $('e-loop').classList.toggle('on', E.loop); $('e-loop').setAttribute('aria-pressed', String(E.loop));
  document.querySelectorAll('#e-angles .angle').forEach((b) => { const on = Number(b.dataset.a) === E.angle; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  for (const [id, key] of [['e-fin', 'fadeIn'], ['e-fout', 'fadeOut']]) {
    $(id).querySelectorAll('button').forEach((b) => { const on = Number(b.dataset.v) === E[key]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  }
  for (const [id, key] of [['e-rev', 'reverse'], ['e-norm', 'normalize']]) {
    $(id).classList.toggle('on', E[key]); $(id).textContent = E[key] ? 'オン' : 'オフ'; $(id).setAttribute('aria-pressed', String(E[key]));
  }
}

// 画面で変えられるもの(メモ・印・設定)は、ここだけで書く。読んで書くのは1つの取引(消された素材を書き戻さない)
let saveTimer = 0;
let pending = Promise.resolve();
function saveEdit(now) {
  clearTimeout(saveTimer);
  const take = E.take;
  if (!take) return pending;
  const edit = { trim: E.trim.slice(), angle: E.angle, fadeIn: E.fadeIn, fadeOut: E.fadeOut, reverse: E.reverse, normalize: E.normalize, chain: JSON.parse(JSON.stringify(E.chain || [])) };
  const markers = take.markers.slice(), memo = take.memo || '';
  const run = () => {
    pending = pending.then(() => updateTake(take.id, (cur) => { cur.edit = edit; cur.markers = markers; cur.memo = memo; }))
      .catch((e) => D.toast('保存できません: ' + D.errText(e)));
    return pending;
  };
  if (now) return run();
  saveTimer = setTimeout(run, 300);
  return pending;
}

// ---------- 再生(ループあり) ----------
let playSeq = 0;
// PLAY: 再生・一時停止(止めた位置から続ける)。STOP: 止めて区間の頭へ
async function play() {
  if (E.playing) {
    const f = nowFrame();
    // 加工後の音を止めたときは、加工後の時刻を覚えておく(続きからそのまま鳴らすため)
    E.resumePv = E.pv && PV.key ? { key: PV.key, t: D.player.position(), cursor: f } : null;
    stop();
    E.cursor = f;
    drawAll();
    return;
  }
  await startPlay();
}
function stopKey() { stop(); E.cursor = E.trim[0]; drawAll(); }
function setPlayKey(on) {
  $('e-play').textContent = on ? 'PAUSE' : 'PLAY';
  $('e-play').classList.toggle('on', on);
  $('e-pstate').textContent = on ? '▶' : '■';
  $('e-pstate').parentElement.classList.toggle('lit', on);
}
async function startPlay(fromFrame) {
  if (D.isBusy()) { D.toast('録音中は再生できません(音が録り込まれるため)'); return; }
  const t = E.take;
  if (!t) return;
  if (useFx()) {
    const rp = E.resumePv;
    E.resumePv = null;
    if (fromFrame == null && rp && rp.key === pvKey() && rp.cursor === E.cursor && PV.frames) return startPreview(rp.t / (PV.frames / t.sampleRate)); // 一時停止したところから
    const cov = Math.max(1, Math.min(E.trim[1] - E.trim[0], CHAIN_MAX_IN * t.sampleRate)); // 加工がかかる長さ
    const f = fromFrame != null ? fromFrame : E.cursor, rel = (f - E.trim[0]) / cov;
    return startPreview(rel >= 0 && rel < 1 ? rel : 0);
  }
  const my = ++playSeq;
  E.pv = false;
  let from = fromFrame != null ? fromFrame : E.cursor;
  if (!(from >= E.trim[0] && from < E.trim[1] - t.sampleRate * 0.05)) from = E.trim[0];
  E.playEnd = sec(E.trim[1]);
  E.playing = true;
  D.holdScreen(true, 'play'); // 再生中に画面が消えて止まらないように
  setPlayKey(true);
  let ok = false;
  if (E.loop && sec(E.trim[1] - E.trim[0]) <= LOOP_MAX) {
    E.loopKind = 'seamless';
    try {
      D.stopPlay();
      const file = await getTakeFile(t.id);
      if (!file) throw new Error('録音データが見つかりません');
      if (my !== playSeq) return;
      ok = await D.player.playLoop(file, t, E.trim[0], E.trim[1], sec(from));
    } catch (e) { D.toast('再生できません: ' + D.errText(e)); ok = false; }
  } else {
    E.loopKind = E.loop ? 'seek' : '';
    ok = await D.playTake(t, () => { if (E.loop && E.playing && E.take === t) startPlay(E.trim[0]); else stop(); }, sec(from));
  }
  if (my !== playSeq) return;
  if (ok) D.kick(); else stop();
}

// いま鳴っている位置を、元の素材のフレームで(加工後の音を鳴らしているときは null)
function srcPos() { return E.playing && !E.pv ? Math.round(D.player.position() * E.take.sampleRate) : null; }
// 区間の中で、いまどのあたりか(0〜1)。加工後の音でも素の音でも同じ物差し
// いま鳴っている位置を、元の素材のフレームで(加工後の音なら、加工がかかる長さ(頭3分)の中の割合から戻す)
function nowFrame() {
  const p = srcPos();
  if (p != null) return Math.max(E.trim[0], Math.min(E.trim[1] - 1, p));
  // 加工後の音: 対応表があれば、いま鳴っている音の元の位置
  if (E.pv && PV.tmap) {
    const q = Math.floor((D.player.position() * E.take.sampleRate) / PV.tstep), f = PV.tmap[q];
    if (f >= 0) return Math.max(E.trim[0], Math.min(E.trim[1] - 1, Math.round(f)));
  }
  const cov = Math.min(E.trim[1] - E.trim[0], CHAIN_MAX_IN * E.take.sampleRate);
  return E.trim[0] + Math.round(relPos() * cov);
}
function relPos() {
  if (!E.playing || !E.take) return 0;
  const p = D.player.position();
  if (E.pv) return E.playEnd ? Math.max(0, Math.min(1, p / E.playEnd)) : 0;
  const a = sec(E.trim[0]), b = sec(E.trim[1]);
  return b > a ? Math.max(0, Math.min(1, (p - a) / (b - a))) : 0;
}

// ---------- 加工を通した音(試聴用に計算して、別の置き場に書く) ----------
const useFx = () => E.fx && activeChain(E.chain).length > 0;
const PV = { key: '', file: null, frames: 0, worker: null, wkey: '', wait: null, seq: 0, name: '' };
function invalidatePreview() { PV.key = ''; }
function pvKey() {
  const t = E.take;
  return JSON.stringify([t.id, E.trim, E.angle, E.fadeIn, E.fadeOut, E.reverse, E.normalize, t.markers, activeChain(E.chain).map(resolve)]);
}
function chainJob(t, kind, outputs, st, chain) {
  const sr = t.sampleRate;
  const mods = activeChain(chain).map(resolve);
  const tm = mods.find((m) => m.type === 'cut' && (m.params.tears || 0) > 0);
  let tear = null;
  if (tm) {
    const id = tm.params.tearSrc || t.id, src = id === t.id ? t : (E.takesList || []).find((x) => x.id === id);
    if (src) tear = { id: src.id, channels: src.channels, sampleRate: src.sampleRate, frames: src.frames };
  }
  return {
    kind, srcId: t.id, channels: t.channels, sampleRate: sr, outputs,
    pre: { edge: Math.round(ANGLES[st.angle] * sr), snap: st.angle === 90, reverse: st.reverse },
    post: { fadeIn: Math.round(st.fadeIn * sr), fadeOut: Math.round(st.fadeOut * sr), normalize: st.normalize },
    chain: mods, tear, maxIn: CHAIN_MAX_IN * sr, maxOut: CHAIN_MAX_OUT * sr
  };
}
// 試聴用の計算係は使い回す(途中の段の結果を覚えていて、後ろだけ変えたときに速い)
let pvW = null, jobSeq = 0;
function runChain(job, onProgress, keep) {
  const w = keep ? (pvW || (pvW = new Worker(new URL('./lib/chain-worker.js', import.meta.url), { type: 'module' }))) : new Worker(new URL('./lib/chain-worker.js', import.meta.url), { type: 'module' });
  const id = ++jobSeq;
  job.id = id;
  const p = new Promise((res, rej) => {
    w.onerror = (e) => { e.preventDefault(); if (w === pvW) pvW = null; rej(new Error('計算係を起動できません' + (e.message ? '(' + e.message + ')' : ''))); };
    w.onmessage = (e) => {
      const d = e.data;
      if (d.id !== id) return;
      if (d.type === 'progress') onProgress(d.ratio);
      else if (d.type === 'done') res(d.results);
      else if (d.type === 'error') rej(new Error(d.message));
    };
    w.postMessage(job);
  });
  p.worker = w;
  if (!keep) p.finally(() => w.terminate()).catch(() => {});
  return p;
}
function chainStatus(text, ratio) {
  $('c-status').textContent = text || '';
  $('c-prog').hidden = ratio == null;
  if (ratio != null) $('c-bar').style.width = (ratio * 100).toFixed(1) + '%';
}
let cleaned = Promise.resolve();
// 試聴の計算を止める(画面を離れる・別のカセット・作る・録音のとき)
export function cancelPreview() {
  if (PV.worker) { PV.worker.terminate(); if (PV.worker === pvW) pvW = null; }
  PV.worker = null; PV.wait = null; PV.wkey = '';
  chainStatus(PV.key && E.take ? '加工後 ' + fmtSec(PV.frames / E.take.sampleRate) : '');
}
async function ensurePreview() {
  await cleaned;
  const key = pvKey();
  if (PV.key === key && PV.file) return true;
  if (PV.wkey === key && PV.wait) return PV.wait;
  if (PV.worker) { PV.worker.terminate(); if (PV.worker === pvW) pvW = null; PV.worker = null; } // 途中のものは止める(覚えた結果も捨てる)
  const t = E.take, sr = t.sampleRate;
  const st = { angle: E.angle, fadeIn: E.fadeIn, fadeOut: E.fadeOut, reverse: E.reverse, normalize: E.normalize };
  const name = 'pv' + (++PV.seq);
  const marks = t.markers.filter((m) => m > E.trim[0] && m < E.trim[1]);
  const job = chainJob(t, 'preview', [{ outId: name, start: E.trim[0], end: E.trim[1], marks }], st, E.chain);
  if (E.trim[1] - E.trim[0] > CHAIN_MAX_IN * sr) D.toast('チェーンは区間の頭' + CHAIN_MAX_IN / 60 + '分にかかります', 3500);
  chainStatus('加工を計算中… 0%', 0);
  const pr = runChain(job, (r) => { if (PV.wkey === key) chainStatus('加工を計算中… ' + Math.round(r * 100) + '%', r); }, true);
  PV.worker = pr.worker; PV.wkey = key;
  PV.wait = pr.then(async (results) => {
    if (PV.wkey !== key) return false;
    const r = results[0];
    if (!r || !r.frames) { chainStatus('鳴らす音がありません(区間が短すぎるか、加工で消えました)'); return false; }
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('preview');
    const file = await (await dir.getFileHandle(name + '.f32')).getFile();
    if (PV.wkey !== key) return false;
    PV.file = file; PV.frames = r.frames; PV.key = key; PV.name = name;
    PV.tmap = r.tmap || null; PV.tstep = r.tstep || 480; // 加工後の時刻 → 元の素材の位置
    chainStatus('加工後 ' + fmtSec(r.frames / sr) + (r.peak > 1 ? '・大きすぎ(作るときにノーマライズを)' : ''));
    sweepPreview(name);
    return true;
  }).catch((err) => {
    if (PV.wkey !== key) return false;
    chainStatus('計算できませんでした: ' + D.errText(err));
    return false;
  }).finally(() => { if (PV.wkey === key) { PV.worker = null; PV.wait = null; PV.wkey = ''; } });
  return PV.wait;
}
// 使っていない試聴ファイルを消す
async function sweepPreview(keep) {
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('preview');
    for await (const [n] of dir.entries()) if (n !== keep + '.f32') await dir.removeEntry(n).catch(() => {});
  } catch (e) { /* 無ければよい */ }
}
async function startPreview(rel) {
  const my = ++playSeq;
  E.playing = true; E.pvPending = true;
  D.holdScreen(true, 'play');
  setPlayKey(true);
  let ok = false;
  try { ok = await ensurePreview(); } catch (e) { ok = false; }
  if (my !== playSeq) return;
  E.pvPending = false;
  if (!ok) { stop(); return; }
  E.pv = true;
  const t = E.take, info = { sampleRate: t.sampleRate, channels: t.channels };
  const dur = PV.frames / t.sampleRate;
  const r = rel > 0 && rel < 0.98 ? rel : 0;
  const from = r * dur;
  E.playEnd = dur;
  let played = false;
  try {
    if (E.loop && dur <= LOOP_MAX) {
      E.loopKind = 'seamless';
      D.stopPlay();
      played = await D.player.playLoop(PV.file, info, 0, PV.frames, from);
    } else {
      E.loopKind = E.loop ? 'seek' : '';
      played = await D.playFile(PV.file, info, () => { if (E.loop && E.playing && E.pv) startPreview(0); else stop(); }, from);
    }
  } catch (e) { D.toast('再生できません: ' + D.errText(e)); }
  if (my !== playSeq) return;
  if (played) D.kick(); else stop();
}
// チェーンが変わったら、鳴らしている途中なら計算し直して、同じあたりから鳴らし直す
let fxTimer = 0;
function chainChanged() {
  invalidatePreview();
  saveEdit();
  drawFx(); drawAll();
  if (!E.playing) { if (!useFx()) chainStatus(''); return; }
  if (!E.pv && !E.pvPending && !useFx()) return; // 素の音を鳴らしている: 聞こえる音は変わらない
  clearTimeout(fxTimer);
  fxTimer = setTimeout(() => {
    if (!E.playing || !E.take) return;
    startPlay(nowFrame()); // 加工あり・なしは startPlay が決める
  }, 350);
}
function drawFx() {
  const n = activeChain(E.chain).length;
  $('c-fx').setAttribute('aria-pressed', String(E.fx && n > 0));
  $('c-fx').disabled = n === 0;
  $('c-fxnote').textContent = n === 0 ? '' : E.fx ? 'FX オン(加工を通す)' : 'FX オフ(素の音)';
  $('e-make').textContent = n && E.fx ? 'チェーンをかけて作る' : 'この区間で作る';
}
function toggleFx() {
  const f = E.playing ? nowFrame() : null; // 切り替える前の音で、いまの位置を測る
  E.fx = !E.fx;
  drawFx(); drawAll();
  if (!E.playing) return;
  startPlay(f); // 素の音と聴き比べ: 同じ位置から
}

function stop() {
  playSeq++;
  if (E.playing) D.stopPlay();
  if (E.pv && PV.key && E.take) chainStatus('加工後 ' + fmtSec(PV.frames / E.take.sampleRate));
  E.playing = false; E.loopKind = ''; E.pv = false; E.pvPending = false;
  if (D) D.holdScreen(false, 'play');
  drawAll();
  setPlayKey(false);
  $('e-playhead').hidden = true;
}
// ループ中に区間を変えたら、新しい区間で鳴らし直す(指を離したとき)
let reloopTimer = 0;
function reloop() {
  if (!E.playing || !E.loop) return;
  clearTimeout(reloopTimer);
  reloopTimer = setTimeout(() => {
    if (!E.playing || !E.loop) return;
    startPlay(nowFrame());
  }, 120);
}
function toggleLoop() {
  E.loop = !E.loop;
  drawAll();
  if (!E.playing) return;
  startPlay(nowFrame());
}
// main.js の描画ループから呼ばれる
export function editTick() {
  if (!E.playing || !E.take) return false;
  const p = D.player.position();
  if (E.pvPending) {
    // 計算中は進み具合を出したまま。ただし素の音を鳴らしているなら、区間の終わりで頭に戻す
    if (!E.pv && p >= sec(E.trim[1])) { D.stopPlay(); }
    return E.playing;
  }
  if (E.pv) {
    // 加工後の音が、元の素材のどこから来ているか(カットアップやグラニュラーでは跳ぶ)
    const q = Math.floor((p * E.take.sampleRate) / (PV.tstep || 480)), f = PV.tmap && q >= 0 && q < PV.tmap.length ? PV.tmap[q] : -1;
    $('e-playhead').classList.add('fx');
    $('e-playhead').hidden = !(f >= 0 && inView(f));
    if (f >= 0) $('e-playhead').style.left = pct(f);
    $('c-status').textContent = '加工後 ' + fmtSec(p) + ' / ' + fmtSec(E.playEnd) + (E.loop ? '・ループ' : '');
    return E.playing; // 終わりは再生側が知らせる
  }
  const f = p * E.take.sampleRate;
  $('e-playhead').classList.remove('fx');
  $('e-playhead').hidden = !inView(f);
  $('e-playhead').style.left = pct(f);
  if (p >= sec(E.trim[1]) && E.loopKind !== 'seamless') { // 終わりのつまみを動かしても、いまの終わりで判定
    if (E.loop) { D.stopPlay(); startPlay(E.trim[0]); } // 長い区間のループ: すぐ止めて頭に戻る
    else { stop(); E.cursor = E.trim[0]; drawAll(); } // 次の再生は区間の頭から
  }
  return E.playing;
}
// ほかのアプリの音・イヤホンを抜いたなどで止められたとき
window.addEventListener('field-play-break', (e) => {
  if (!E.playing) return;
  stop();
  D.toast(e.detail === 'error' ? '再生できませんでした(読み込みに失敗)' : '再生が止められました(ほかの音やイヤホンの抜き差し)', 3500);
});
document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); }); // 画面が消えると終わりの判定ができないため
export function leaveEdit() {
  stop(); cancelPreview();
  if (pvW) { pvW.terminate(); pvW = null; } // 覚えた途中結果のメモリを返す(録音に回す)
  return saveEdit(true);
}

// ---------- 波形とつまみの操作 ----------
function frameAt(clientX) {
  const r = $('e-editor').getBoundingClientRect();
  return Math.round(E.view[0] + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (E.view[1] - E.view[0]));
}
function setTrim(idx, f) {
  const min = Math.round(E.take.sampleRate * 0.1);
  if (idx === 0) E.trim[0] = Math.max(0, Math.min(E.trim[1] - min, Math.round(f)));
  else E.trim[1] = Math.min(E.take.frames, Math.max(E.trim[0] + min, Math.round(f)));
  if (E.cursor < E.trim[0] || E.cursor > E.trim[1]) E.cursor = E.trim[0];
  drawAll();
}
// 動かしたつまみが表示の外に出たら、表示をついて行かせる
function follow(idx) {
  const f = E.trim[idx], [v0, v1] = E.view, span = v1 - v0;
  if (f < v0) setView(f - span * 0.1, f - span * 0.1 + span);
  else if (f > v1) setView(f + span * 0.1 - span, f + span * 0.1);
}

// つまみの帯: どこを触っても近い方のつまみが動く。動きは指の移動量に比例(相対)。
// 指を下に離すほど細かく動く(iPhone の再生バーの「スクラブ」と同じ考え方)
function bindTabs() {
  const row = $('e-tabs');
  let drag = null;
  const scaleFor = (dy) => (dy < 70 ? 1 : dy < 130 ? 0.25 : 0.0625);
  row.addEventListener('pointerdown', (e) => {
    if (drag || !E.take) return;
    const r = $('e-editor').getBoundingClientRect();
    const xs = [0, 1].map((i) => r.left + Math.max(0, Math.min(1, vx(E.trim[i]))) * r.width);
    let idx = Math.abs(e.clientX - xs[0]) <= Math.abs(e.clientX - xs[1]) ? 0 : 1;
    if (Math.abs(xs[0] - xs[1]) < 2) idx = e.clientX < xs[0] ? 0 : 1; // 重なっているときは、触った側
    E.pick = idx;
    drag = { id: e.pointerId, idx, x: e.clientX, y: e.clientY, base: E.trim[idx], lastX: e.clientX, acc: 0, lastScale: 1, t0: Date.now(), moved: false };
    row.setPointerCapture(e.pointerId);
    drawAll();
  });
  row.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const r = $('e-editor').getBoundingClientRect();
    if (!drag.moved && Math.abs(e.clientX - drag.x) < 6 && Math.abs(e.clientY - drag.y) < 6) return;
    drag.moved = true;
    const sc = scaleFor(e.clientY - drag.y);
    drag.acc += (e.clientX - drag.lastX) * sc; // 細かさが変わっても、つまみが跳ねないように積み上げる
    drag.lastX = e.clientX;
    if (sc !== E.scale) { E.scale = sc; if (navigator.vibrate) navigator.vibrate(8); }
    setTrim(drag.idx, drag.base + (drag.acc / r.width) * (E.view[1] - E.view[0]));
    follow(drag.idx);
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    // 動かさずに触っただけなら、近いつまみをその位置へ
    if (!drag.moved && e.type === 'pointerup' && Date.now() - drag.t0 < 400) {
      const hb = $(drag.idx ? 'e-h-r' : 'e-h-l').getBoundingClientRect();
      if (e.clientX < hb.left - 4 || e.clientX > hb.right + 4) setTrim(drag.idx, frameAt(e.clientX)); // つまみの上なら選ぶだけ
    }
    const changed = E.trim[drag.idx] !== drag.base;
    drag = null; E.scale = 1;
    drawAll();
    if (changed) { saveEdit(); reloop(); } // 選んだだけなら鳴らし直さない
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
  row.addEventListener('lostpointercapture', end);
  for (const [id, idx] of [['e-h-l', 0], ['e-h-r', 1]]) {
    $(id).addEventListener('keydown', (e) => {
      if (!E.take || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      e.preventDefault();
      const d = (e.shiftKey ? 0.1 : 0.01) * E.take.sampleRate * (e.key === 'ArrowLeft' ? -1 : 1);
      E.pick = idx; setTrim(idx, E.trim[idx] + d); follow(idx); saveEdit(); reloop();
    });
  }
}

// 波形: タップで再生位置・印を選ぶ。横に引くと表示を動かす(拡大しているとき)
function bindWave() {
  const ed = $('e-editor');
  let g = null;
  ed.addEventListener('pointerdown', (e) => {
    if (g || !E.take) return;
    g = { id: e.pointerId, x: e.clientX, v0: E.view[0], moved: false };
    ed.setPointerCapture(e.pointerId);
  });
  ed.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x;
    if (!g.moved && Math.abs(dx) < 10) return;
    g.moved = true;
    const span = E.view[1] - E.view[0];
    if (span < E.take.frames) setView(g.v0 - (dx / ed.getBoundingClientRect().width) * span, g.v0 - (dx / ed.getBoundingClientRect().width) * span + span);
  });
  const end = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const tap = !g.moved && e.type === 'pointerup';
    g = null;
    if (tap) tapAt(e.clientX);
  };
  ed.addEventListener('pointerup', end);
  ed.addEventListener('pointercancel', end);
  ed.addEventListener('lostpointercapture', end);

}
function tapAt(clientX) {
  const f = frameAt(clientX);
  const r = $('e-editor').getBoundingClientRect();
  const near = Math.round((14 / r.width) * (E.view[1] - E.view[0])); // 指で14pxまでは印を選んだとみなす
  let best = -1, dist = Infinity;
  E.take.markers.forEach((m, i) => { const d = Math.abs(m - f); if (d <= near && d < dist) { dist = d; best = i; } });
  if (best >= 0) E.sel = best === E.sel ? -1 : best;
  else {
    E.sel = -1; E.cursor = Math.max(E.trim[0], Math.min(E.trim[1], f));
    if (E.playing) startPlay(E.cursor); // 再生中ならその位置から
  }
  drawAll();
}

// 微調整: 選んだ側のつまみを 0.01秒 / 0.1秒ずつ。押し続けると連続で動く
function bindFine() {
  $('e-pick').querySelectorAll('button').forEach((b) => { b.onclick = () => { E.pick = Number(b.dataset.p); drawAll(); }; });
  document.querySelectorAll('.fine .nudge[data-d]').forEach((b) => {
    let timer = 0, rep = 0;
    const step = () => {
      if (!E.take) return;
      setTrim(E.pick, E.trim[E.pick] + Number(b.dataset.d) * E.take.sampleRate);
      follow(E.pick);
    };
    const halt = () => { if (!timer) return; clearTimeout(timer); timer = 0; saveEdit(); reloop(); };
    b.addEventListener('pointerdown', (e) => {
      if (!E.take || timer) return;
      e.preventDefault();
      b.setPointerCapture(e.pointerId);
      step(); rep = 0;
      const again = () => { step(); rep++; timer = setTimeout(again, rep > 10 ? 40 : 90); };
      timer = setTimeout(again, 400);
    });
    b.addEventListener('pointerup', halt);
    b.addEventListener('pointercancel', halt);
    b.addEventListener('lostpointercapture', halt);
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); step(); saveEdit(); reloop(); } });
  });
  // 「ここ」: 再生中は今の再生位置、止まっていればカーソルの位置に合わせる
  $('e-here').onclick = () => {
    const t = E.take;
    if (!t) return;
    const f = srcPos() != null ? srcPos() : E.cursor;
    setTrim(E.pick, f); follow(E.pick); saveEdit();
    if (E.pick === 0 && E.trim[0] !== f) D.toast('終わりより後ろには置けません');
    if (E.pick === 1 && E.trim[1] !== f) D.toast('始まりより前には置けません');
    reloop();
  };
}

function addMark() {
  const t = E.take;
  if (!t || busy()) return;
  const f = srcPos() != null ? srcPos() : E.cursor;
  if (f <= 0 || f >= t.frames) { D.toast('端には印をつけられません'); return; }
  if (t.markers.some((m) => Math.abs(m - f) < t.sampleRate * 0.01)) { D.toast('すぐ近くに印があります'); return; }
  t.markers = t.markers.concat([f]).sort((a, b) => a - b);
  E.sel = -1; // 選ぶのは波形の上で印をタップしたときだけ(MARK が ×MARK に変わらないように)
  if (navigator.vibrate) navigator.vibrate(15);
  drawAll(); saveEdit();
}
function delMark() {
  if (!E.take || busy() || E.sel < 0) return;
  E.take.markers = E.take.markers.filter((_, i) => i !== E.sel);
  E.sel = -1;
  drawAll(); saveEdit();
}

// ---------- 作る・切る ----------
function showBusy() {
  const on = busy();
  for (const id of ['e-make', 'e-del', 'e-addmark']) $(id).disabled = on;
  $('e-busy').textContent = on ? job.text : '';
  drawAll();
}

async function produce(kind) {
  const t = E.take;
  if (!t || busy()) return;
  if (D.isBusy()) { D.toast('録音中は作れません(録音を優先します)'); return; }
  // 設定は押した時点のものを使う(途中で変えても混ざらない)
  const st = { trim: E.trim.slice(), angle: E.angle, fadeIn: E.fadeIn, fadeOut: E.fadeOut, reverse: E.reverse, normalize: E.normalize };
  const cuts = kind === 'split' ? [st.trim[0]].concat(t.markers.filter((m) => m > st.trim[0] && m < st.trim[1]), [st.trim[1]]) : st.trim;
  if (cuts.length < 2) return;
  stop();
  const verb = kind === 'split' ? '切っています' : '作っています';
  job = { srcId: t.id, text: verb + '…' };
  showBusy();
  const base = Date.now();
  const outputs = cuts.slice(0, -1).map((c, i) => ({ outId: 'fr' + base + '_' + i, start: c, end: cuts[i + 1] }));
  const sr = t.sampleRate;
  const ops = {
    edge: Math.round(ANGLES[st.angle] * sr), snap: st.angle === 90,
    fadeIn: Math.round(st.fadeIn * sr), fadeOut: Math.round(st.fadeOut * sr),
    reverse: st.reverse, normalize: st.normalize
  };
  const progress = (r) => { if (!job) return; job.text = verb + ' ' + Math.round(r * 100) + '%'; if (E.take) $('e-busy').textContent = job.text; };
  const withChain = useFx();
  const chain = withChain ? JSON.parse(JSON.stringify(activeChain(E.chain))) : [];
  if (withChain) for (const o of outputs) o.marks = t.markers.filter((m) => m > o.start && m < o.end);
  const makeJob = withChain ? chainJob(t, 'make', outputs, st, chain) : null; // 待つ間に別のカセットを開いても混ざらない
  if (withChain && outputs.some((o) => o.end - o.start > CHAIN_MAX_IN * sr)) D.toast('チェーンは各区間の頭' + CHAIN_MAX_IN / 60 + '分にかかります(それより後ろは入りません)', 4500);
  cancelPreview(); // 試聴の計算を止めて、重い計算を2つ同時に走らせない
  const registered = new Set();
  const made = [];
  let err = null;
  const run = async () => {
    const results = withChain
      ? await runChain(makeJob, progress)
      : await render({ srcId: t.id, channels: t.channels, sampleRate: sr, outputs, ops }, progress);
    const codes = (await listTakes()).map((x) => x.code);
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r.frames) continue;
      const code = nextCode(codes, new Date(base)); codes.push(code);
      const label = kind === 'split' ? String.fromCharCode(65 + (i % 26)) : '区間';
      // 区間の中の印を引き継ぐ(リバースなら向きも反転)
      const inner = kind === 'split' || withChain ? [] : t.markers.filter((m) => m > r.start && m < r.end)
        .map((m) => (st.reverse ? r.end - m : m - r.start)).sort((a, b) => a - b);
      const nt = {
        id: r.outId, code, createdAt: base + i, mode: t.mode, sampleRate: sr, channels: t.channels,
        frames: r.frames, markers: inner, memo: ((t.memo || t.code) + ' ' + label).slice(0, 40), status: 'done',
        degrade: Math.max(t.degrade || 0, chainDegrade(chain)), worked: true, parent: t.id,
        recipe: { start: r.start, end: r.end, angle: st.angle, fadeIn: st.fadeIn, fadeOut: st.fadeOut, reverse: st.reverse, normalize: st.normalize, chain, index: i }
      };
      await putPeaks(nt.id, r.peaks);
      await putTake(nt);
      registered.add(nt.id);
      made.push(nt);
    }
  };
  try {
    // 切り出しから棚に入れ終わるまで鍵を持つ(起動時の掃除が書きかけや未登録のファイルに触らない)
    if (!navigator.locks) await run();
    else {
      const got = await navigator.locks.request('field-render', { ifAvailable: true }, async (lock) => { if (!lock) return false; await run(); return true; });
      if (!got) {
        job.text = 'ほかの画面の切り出しが終わるのを待っています…'; if (E.take) $('e-busy').textContent = job.text;
        await navigator.locks.request('field-render', run);
      }
    }
  } catch (e) { err = e; }
  // 棚に入らなかったものだけ片付ける(入ったものは消さない)
  for (const o of outputs) {
    if (registered.has(o.outId)) continue;
    await deleteTakeFile(o.outId).catch(() => {});
    await deleteFileNamed(o.outId + '.part').catch(() => {});
    await deleteTake(o.outId).catch(() => {});
  }
  job = null;
  if (E.take) showBusy();
  D.showNextCode();
  D.refreshShelf();
  if (err) D.toast('作れませんでした: ' + D.errText(err) + (made.length ? '(' + made.length + '本は棚に入りました)' : ''), 5000);
  else D.toast(made.length ? (made.length === 1 ? '作りました ' + made[0].code : made.length + '本に切りました ' + made[0].code + '〜') + '(元はそのまま)' : '作れる長さがありませんでした', 3500);
}

async function delTake() {
  const t = E.take;
  if (!t || busy()) return;
  if (!confirm(t.code + ' を消しますか?元に戻せません。')) return;
  if (busy() || E.take !== t) return;
  stop();
  clearTimeout(saveTimer);
  try {
    await pending; // 保存中のものを先に終わらせる
    await deleteTake(t.id);     // 情報を先に消す(ファイルが残っても次の掃除で片付く)
    await deleteTakeFile(t.id);
    D.toast(t.code + ' を消しました');
    if (E.take === t) { E.take = null; D.go('shelf'); } // 待つ間に別のカセットを開いていたら、そのまま
    else D.refreshShelf();
    D.showNextCode();
  } catch (e) { D.toast('消せませんでした: ' + D.errText(e)); }
}

// ---------- つなぐ ----------
function bind() {
  $('e-back').onclick = () => D.go('shelf');
  bindWave();
  bindRuler();
  bindTabs();
  bindFine();
  $('e-z-all').onclick = () => setView(0, E.take.frames);
  $('e-z-fit').onclick = () => { const m = (E.trim[1] - E.trim[0]) * 0.08; setView(E.trim[0] - m, E.trim[1] + m); };
  $('e-z-in').onclick = () => zoom(0.25);
  $('e-z-out').onclick = () => zoom(4);
  $('e-play').onclick = play;
  $('e-stop').onclick = stopKey;
  $('e-loop').onclick = toggleLoop;
  $('e-addmark').onclick = addMark;
  $('e-delmark').onclick = delMark;
  $('e-make').onclick = () => produce('make');
  $('e-split').onclick = () => produce('split');
  $('e-del').onclick = delTake;
  $('e-angles').querySelectorAll('.angle').forEach((b) => { b.onclick = () => { E.angle = Number(b.dataset.a); drawAll(); saveEdit(); }; });
  for (const [id, key] of [['e-fin', 'fadeIn'], ['e-fout', 'fadeOut']]) {
    $(id).querySelectorAll('button').forEach((b) => { b.onclick = () => { E[key] = Number(b.dataset.v); drawAll(); saveEdit(); }; });
  }
  $('e-rev').onclick = () => { E.reverse = !E.reverse; drawAll(); saveEdit(); };
  $('e-norm').onclick = () => { E.normalize = !E.normalize; drawAll(); saveEdit(); };
  $('e-memo').addEventListener('input', () => { if (E.take) { E.take.memo = $('e-memo').value.trim(); saveEdit(); } });
  $('e-memo').addEventListener('blur', () => saveEdit(true));
  $('e-memo').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.target.blur(); } });
}

// 自動テスト用
export const editState = E;
export const renderJob = () => job;
