// 切る・いじる画面: 区間(トリム)、印、切る角度、フェード・リバース・ノーマライズ、印で分割。
// 元のカセットは変えず、結果は新しいカセットとして棚に入れる
import { getTake, putTake, updateTake, getPeaks, putPeaks, listTakes, deleteTake } from './lib/db.js';
import { deleteTakeFile, deleteFileNamed } from './lib/store.js';
import { render, ANGLES } from './lib/render.js';
import { nextCode, fmtLen } from './lib/names.js';

const $ = (id) => document.getElementById(id);
const E = { take: null, trim: [0, 0], sel: -1, cursor: 0, angle: 45, fadeIn: 0, fadeOut: 0, reverse: false, normalize: false, playEnd: 0, playing: false };
// 切り出しは画面とは別に1本ずつ。どのカセットを開いても、終わるまで作る・切る・消すは押せない
let job = null; // { srcId, text }
const busy = () => !!job;
let D = null; // main.js から受け取る道具

const sec = (f) => f / E.take.sampleRate;
const fmtSec = (s) => Math.floor(s / 60) + ':' + (s % 60).toFixed(1).padStart(4, '0');

export function initEdit(deps) {
  D = deps;
  bind();
}

// ---------- 開く ----------
export async function openEdit(id) {
  await pending; // 直前の保存が終わってから読む(古い内容を出さない)
  const take = await getTake(id);
  if (!take || take.status !== 'done') { D.toast('このカセットは開けません'); return; }
  D.stopPlay();
  E.take = take;
  const ed = take.edit || {};
  E.trim = Array.isArray(ed.trim) && ed.trim[1] > ed.trim[0] && ed.trim[1] <= take.frames ? ed.trim.slice() : [0, take.frames];
  E.angle = ed.angle || 45; E.fadeIn = ed.fadeIn || 0; E.fadeOut = ed.fadeOut || 0;
  E.reverse = !!ed.reverse; E.normalize = !!ed.normalize;
  E.sel = -1; E.cursor = E.trim[0];
  $('e-memo').value = take.memo || '';
  $('e-meta').textContent = take.code + '・' + fmtLen(sec(take.frames)) + '・' + (take.mode === 'phone' ? '端末の色' : '素材') +
    (take.parent ? '・加工済み' : '') + (take.recovered ? '・復元' : '');
  $('e-wave').innerHTML = waveSvg(await getPeaks(id));
  D.go('edit');
  showBusy();
}

function waveSvg(peaks) {
  const cols = 400, n = peaks.length;
  let d = '';
  for (let x = 0; n && x < cols; x++) {
    const a = Math.floor((x / cols) * n), b = Math.max(a + 1, Math.floor(((x + 1) / cols) * n));
    let m = 0;
    for (let i = a; i < b && i < n; i++) if (peaks[i] > m) m = peaks[i];
    const h = Math.max(0.5, (m / 255) * 58);
    d += 'M' + x + ' ' + (64 - h).toFixed(1) + 'V' + (64 + h).toFixed(1);
  }
  return '<svg viewBox="0 0 ' + cols + ' 128" preserveAspectRatio="none" aria-hidden="true"><path d="' + d + '" stroke="#A88A6A" stroke-width="1"/></svg>';
}

// ---------- 描く ----------
const pct = (f) => ((f / Math.max(1, E.take.frames)) * 100).toFixed(3) + '%';
function marksIn() { return E.take.markers.filter((m) => m > E.trim[0] && m < E.trim[1]); }

function drawAll() {
  const t = E.take;
  if (!t) return;
  $('e-shade-l').style.width = pct(E.trim[0]);
  $('e-shade-r').style.width = ((1 - E.trim[1] / Math.max(1, t.frames)) * 100).toFixed(3) + '%';
  $('e-h-l').style.left = pct(E.trim[0]);
  $('e-h-r').style.left = pct(E.trim[1]);
  $('e-h-l').setAttribute('aria-valuetext', fmtSec(sec(E.trim[0])));
  $('e-h-r').setAttribute('aria-valuetext', fmtSec(sec(E.trim[1])));
  $('e-cursor').style.left = pct(E.cursor);
  $('e-marks').innerHTML = t.markers.map((m, i) => '<span class="mk' + (i === E.sel ? ' sel' : '') + '" style="left:' + pct(m) + ';transform:rotate(' + [-6, 5, -3, 7][i % 4] + 'deg)"></span>').join('');
  // 分けたときの断片の名前(A, B, C…)
  const cuts = [E.trim[0]].concat(marksIn(), [E.trim[1]]);
  $('e-segs').innerHTML = cuts.length > 2 ? cuts.slice(0, -1).map((c, i) => '<span style="left:' + pct((c + cuts[i + 1]) / 2) + '">' + String.fromCharCode(65 + (i % 26)) + '</span>').join('') : '';
  const n = cuts.length - 1;
  $('e-range').textContent = '区間 ' + fmtSec(sec(E.trim[0])) + ' – ' + fmtSec(sec(E.trim[1])) + '(' + sec(E.trim[1] - E.trim[0]).toFixed(1) + '秒)・印 ' + t.markers.length;
  $('e-split').textContent = n > 1 ? '印のところで切る(' + n + '本)' : '印のところで切る';
  $('e-split').disabled = busy() || n < 2;
  $('e-delmark').disabled = busy() || E.sel < 0;
  const right = E.trim[0] > t.frames / 2; // 重なったとき、動かせる余地がある方を上に
  $('e-h-l').style.zIndex = right ? 3 : 2;
  $('e-h-r').style.zIndex = right ? 2 : 3;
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
  const edit = { trim: E.trim.slice(), angle: E.angle, fadeIn: E.fadeIn, fadeOut: E.fadeOut, reverse: E.reverse, normalize: E.normalize };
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

// ---------- 再生 ----------
async function play() {
  if (E.playing) { stop(); return; }
  if (D.isBusy()) { D.toast('録音中は再生できません(音が録り込まれるため)'); return; }
  const t = E.take;
  const from = E.cursor >= E.trim[0] && E.cursor < E.trim[1] - t.sampleRate * 0.05 ? E.cursor : E.trim[0];
  E.playEnd = sec(E.trim[1]);
  $('e-play').textContent = '止める';
  E.playing = true;
  const ok = await D.playTake(t, () => stop(), sec(from));
  if (ok) D.kick();
  if (!ok) stop();
}
function stop() {
  if (E.playing) D.stopPlay();
  E.playing = false;
  $('e-play').textContent = '再生';
  $('e-playhead').hidden = true;
}
// main.js の描画ループから呼ばれる
export function editTick() {
  if (!E.playing || !E.take) return false;
  const p = D.player.position();
  $('e-playhead').hidden = false;
  $('e-playhead').style.left = ((p / sec(E.take.frames)) * 100).toFixed(3) + '%';
  if (p >= E.playEnd) stop();
  return E.playing;
}
document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); }); // 画面が消えると終わりの判定ができないため
export function leaveEdit() { stop(); return saveEdit(true); }

// ---------- 波形の操作 ----------
function frameAt(clientX) {
  const r = $('e-editor').getBoundingClientRect();
  return Math.round(Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * E.take.frames);
}
function bindHandle(el, idx) {
  let active = null;
  const end = () => {
    if (active === null) return;
    active = null;
    el.removeEventListener('pointermove', move);
    saveEdit();
  };
  const move = (ev) => { if (ev.pointerId === active) setTrim(idx, frameAt(ev.clientX)); };
  el.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    if (active !== null || !E.take) return; // 2本目の指は無視
    active = e.pointerId;
    el.setPointerCapture(e.pointerId);
    el.addEventListener('pointermove', move);
  });
  el.addEventListener('pointerup', (e) => { if (e.pointerId === active) end(); });
  el.addEventListener('pointercancel', (e) => { if (e.pointerId === active) end(); });
  el.addEventListener('lostpointercapture', (e) => { if (e.pointerId === active) end(); });
  el.addEventListener('keydown', (e) => {
    if (!E.take || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const d = (e.shiftKey ? 1 : 0.1) * E.take.sampleRate * (e.key === 'ArrowLeft' ? -1 : 1);
    setTrim(idx, E.trim[idx] + d); saveEdit();
  });
}
function setTrim(idx, f) {
  const min = Math.round(E.take.sampleRate * 0.1);
  if (idx === 0) E.trim[0] = Math.max(0, Math.min(E.trim[1] - min, Math.round(f)));
  else E.trim[1] = Math.min(E.take.frames, Math.max(E.trim[0] + min, Math.round(f)));
  if (E.cursor < E.trim[0] || E.cursor > E.trim[1]) E.cursor = E.trim[0];
  drawAll();
}
function onEditorDown(e) {
  if (!E.take) return;
  const f = frameAt(e.clientX);
  const r = $('e-editor').getBoundingClientRect();
  const near = Math.round((14 / r.width) * E.take.frames); // 指で14pxまでは印を選んだとみなす
  let best = -1, dist = Infinity;
  E.take.markers.forEach((m, i) => { const d = Math.abs(m - f); if (d <= near && d < dist) { dist = d; best = i; } });
  if (best >= 0) E.sel = best === E.sel ? -1 : best;
  else { E.sel = -1; E.cursor = Math.max(E.trim[0], Math.min(E.trim[1], f)); }
  drawAll();
}

function addMark() {
  const t = E.take;
  if (!t || busy()) return;
  const f = E.playing ? Math.round(D.player.position() * t.sampleRate) : E.cursor;
  if (f <= 0 || f >= t.frames) { D.toast('端には印をつけられません'); return; }
  if (t.markers.some((m) => Math.abs(m - f) < t.sampleRate * 0.01)) { D.toast('すぐ近くに印があります'); return; }
  t.markers = t.markers.concat([f]).sort((a, b) => a - b);
  E.sel = t.markers.indexOf(f);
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
  const registered = new Set();
  const made = [];
  let err = null;
  const run = async () => {
    const results = await render({ srcId: t.id, channels: t.channels, sampleRate: sr, outputs, ops }, progress);
    const codes = (await listTakes()).map((x) => x.code);
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r.frames) continue;
      const code = nextCode(codes, new Date(base)); codes.push(code);
      const label = kind === 'split' ? String.fromCharCode(65 + (i % 26)) : '区間';
      // 区間の中の印を引き継ぐ(リバースなら向きも反転)
      const inner = kind === 'split' ? [] : t.markers.filter((m) => m > r.start && m < r.end)
        .map((m) => (st.reverse ? r.end - m : m - r.start)).sort((a, b) => a - b);
      const nt = {
        id: r.outId, code, createdAt: base + i, mode: t.mode, sampleRate: sr, channels: t.channels,
        frames: r.frames, markers: inner, memo: ((t.memo || t.code) + ' ' + label).slice(0, 40), status: 'done',
        degrade: t.degrade || 0, worked: true, parent: t.id,
        recipe: { start: r.start, end: r.end, angle: st.angle, fadeIn: st.fadeIn, fadeOut: st.fadeOut, reverse: st.reverse, normalize: st.normalize }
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
  $('e-editor').addEventListener('pointerdown', onEditorDown);
  bindHandle($('e-h-l'), 0);
  bindHandle($('e-h-r'), 1);
  $('e-play').onclick = play;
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
