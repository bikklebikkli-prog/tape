// チェーンの画面: モジュールを縦に積む。開いたモジュールは「主つまみ → XYパッド → 詳細」
// 一度に開くのは1つだけ(ゴチャつかないように)
import { KINDS, TYPES, ADD_MENU, makeModule, paramDef, toUnit, fromUnit, fmtVal, summary, tapeAuto, BUILTIN_RECIPES, recipeChain, newSeed } from './lib/chain.js';
import { kiteOrder } from './lib/dsp/struct.js';
import { getSetting, putSetting } from './lib/db.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TOP = { pitch: ['mode'], reverse: ['mode'], cut: ['mode'], tape: ['tape'] }; // 開いてすぐ見せる切り替え
const C = { chain: [], open: null, level: {}, onChange: null, takes: () => [], extra: null, pieces: () => 0, onKite: null, tossed: null, mine: [] };

export function initChainUI(deps) {
  C.onChange = deps.onChange;
  C.takes = deps.takes;
  C.extra = kiteExtra; // 構成「切る」: 投げた結果と、投げ直し・戻す
  C.pieces = deps.pieces || (() => 0);
  C.split = deps.split || (() => false);
  C.onKite = deps.onKite || null;
  $('c-kite').onclick = kite;
  $('c-recipe').onclick = () => { if ($('c-sheet').hidden) openRecipes(); else $('c-sheet').hidden = true; };
  $('c-sheet').addEventListener('click', onSheet);
  $('c-add').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]');
    if (!b) return;
    const k = b.dataset.k, list = ADD_MENU[k];
    if (list.length === 1) { add(list[0]); return; }
    const menu = $('c-menu');
    if (!menu.hidden && menu.dataset.k === k) { menu.hidden = true; return; }
    menu.dataset.k = k;
    menu.style.setProperty('--kc', KINDS[k].color);
    menu.innerHTML = list.map((t) => '<button data-t="' + t + '">' + esc(TYPES[t].label) + '</button>').join('');
    menu.hidden = false;
  });
  $('c-menu').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-t]');
    if (!b) return;
    $('c-menu').hidden = true;
    add(b.dataset.t);
  });
  bindList();
}

export function setChain(chain) { C.chain = chain || []; C.open = null; $('c-menu').hidden = true; $('c-sheet').hidden = true; draw(); }
export const getChain = () => C.chain;

function add(type) {
  const m = makeModule(type);
  C.chain.push(m);
  C.open = m.id;
  draw();
  changed('struct');
  const el = document.querySelector('.mod[data-id="' + m.id + '"]');
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function changed(what) { if (C.onChange) C.onChange(what); }
const find = (id) => C.chain.find((m) => m.id === id);

// ---------- 描く ----------
export function draw() {
  const box = $('c-list');
  $('c-empty').hidden = C.chain.length > 0;
  box.innerHTML = C.chain.map((m, i) => card(m, i)).join('');
  const open = C.open && find(C.open);
  if (open) {
    const lv = C.level[open.id] || {};
    if (TYPES[open.type].curve) drawCurve(open);
    if (lv.xy && TYPES[open.type].xy) drawPad(open);
  }
}
function card(m, i) {
  const t = TYPES[m.type], k = KINDS[t.kind], open = C.open === m.id, lv = C.level[m.id] || {};
  let h = '<div class="mod' + (open ? ' open' : '') + (m.on ? '' : ' off') + '" data-id="' + m.id + '" style="--kc:' + k.color + '">' +
    '<div class="mod-head" role="button" tabindex="0" aria-expanded="' + open + '" aria-label="' + esc(t.label) + '。長押しで並べ替え">' +
    '<span class="grip" aria-hidden="true">⋮⋮</span><span class="num">' + (i + 1) + '</span>' +
    '<span class="kind">' + k.label + '</span><b>' + esc(t.label) + '</b><span class="sum">' + esc(summary(m)) + '</span>' +
    '<button class="mod-on" aria-pressed="' + m.on + '" aria-label="' + esc(t.label) + 'をかける">' + (m.on ? 'オン' : 'オフ') + '</button>' +
    '<button class="mod-x" aria-label="' + esc(t.label) + 'を外す">✕</button></div>';
  if (open) {
    h += '<div class="mod-body">';
    for (const key of TOP[m.type] || []) h += segRow(m, paramDef(m.type, key));
    if (t.curve) h += curveBlock(m);
    const q = paramDef(m.type, t.main);
    h += knob(m, q);
    if (C.extra) h += C.extra(m) || '';
    h += '<div class="lvls">' + (t.xy ? '<button class="lvl' + (lv.xy ? ' on' : '') + '" data-l="xy" aria-pressed="' + !!lv.xy + '">XYパッド</button>' : '') +
      '<button class="lvl' + (lv.detail ? ' on' : '') + '" data-l="detail" aria-pressed="' + !!lv.detail + '">詳細</button></div>';
    if (lv.xy && t.xy) h += pad(m);
    if (lv.detail) h += details(m);
    h += '</div>';
  }
  return h + '</div>';
}
function cur(m, q) {
  const v = m.params[q.key];
  if (v == null && m.type === 'tape') return tapeAuto(m.params.tape, m.params.degrade)[q.key];
  return v;
}
function knobSvg(m, q) {
  const v = cur(m, q), u = toUnit(q, v), a = -135 + u * 270;
  const rad = (d) => ((d - 90) * Math.PI) / 180, R = 30, cx = 40, cy = 40;
  const arc = (d0, d1) => { const x0 = cx + R * Math.cos(rad(d0)), y0 = cy + R * Math.sin(rad(d0)), x1 = cx + R * Math.cos(rad(d1)), y1 = cy + R * Math.sin(rad(d1)); return 'M' + x0.toFixed(1) + ' ' + y0.toFixed(1) + 'A' + R + ' ' + R + ' 0 ' + (d1 - d0 > 180 ? 1 : 0) + ' 1 ' + x1.toFixed(1) + ' ' + y1.toFixed(1); };
  return '<svg viewBox="0 0 80 80" aria-hidden="true"><path d="' + arc(-135, 135) + '" stroke="#3A332C" stroke-width="6" fill="none" stroke-linecap="round"/>' +
    (u > 0.002 ? '<path d="' + arc(-135, a) + '" stroke="var(--kc)" stroke-width="6" fill="none" stroke-linecap="round"/>' : '') +
    '<circle cx="40" cy="40" r="20" fill="#2B2520"/><line x1="40" y1="40" x2="' + (40 + 17 * Math.cos(rad(a))).toFixed(1) + '" y2="' + (40 + 17 * Math.sin(rad(a))).toFixed(1) + '" stroke="#EDEAE3" stroke-width="3" stroke-linecap="round"/></svg>';
}
function knob(m, q) {
  const v = cur(m, q);
  return '<div class="knobrow"><div class="knob" role="slider" tabindex="0" data-k="' + q.key + '" aria-label="' + esc(q.label) + '" aria-valuetext="' + esc(fmtVal(q, v)) + '">' + knobSvg(m, q) + '</div>' +
    '<div class="kinfo"><span class="muted small">' + esc(q.label) + '(上下に回す)</span><b class="kval">' + esc(fmtVal(q, v)) + '</b><span class="muted small">2回タップで元に戻す</span></div></div>';
}
function segRow(m, q) {
  return '<div class="opt"><span>' + esc(q.label) + '</span><div class="seg" data-k="' + q.key + '">' +
    q.options.map((o) => '<button data-v="' + o[0] + '" class="' + (m.params[q.key] === o[0] ? 'on' : '') + '" aria-pressed="' + (m.params[q.key] === o[0]) + '">' + esc(o[1]) + '</button>').join('') + '</div></div>';
}
function pad(m) {
  const [kx, ky] = TYPES[m.type].xy, qx = paramDef(m.type, kx), qy = paramDef(m.type, ky);
  return '<div class="xy" data-x="' + kx + '" data-y="' + ky + '" role="group" aria-label="XYパッド ' + esc(qx.label) + '×' + esc(qy.label) + '">' +
    '<div class="xy-dot"></div><span class="xy-lx">' + esc(qx.label) + ' →</span><span class="xy-ly">' + esc(qy.label) + ' →</span>' +
    '<span class="xy-v">' + esc(fmtVal(qx, cur(m, qx))) + ' / ' + esc(fmtVal(qy, cur(m, qy))) + '</span></div>';
}
function drawPad(m) {
  const el = document.querySelector('.mod.open .xy');
  if (!el) return;
  const qx = paramDef(m.type, el.dataset.x), qy = paramDef(m.type, el.dataset.y);
  const d = el.querySelector('.xy-dot');
  d.style.left = (toUnit(qx, cur(m, qx)) * 100) + '%';
  d.style.top = ((1 - toUnit(qy, cur(m, qy))) * 100) + '%';
  el.querySelector('.xy-v').textContent = fmtVal(qx, cur(m, qx)) + ' / ' + fmtVal(qy, cur(m, qy));
}
function details(m) {
  const t = TYPES[m.type];
  let h = '<div class="details">';
  for (const q of t.params) {
    if ((TOP[m.type] || []).includes(q.key) || q.curve) continue;
    if (m.type === 'pitch' && q.key === 'pitch' && m.params.mode === 'tape') continue;
    if (q.enum) { h += segRow(m, q); continue; }
    if (q.bool) { h += '<div class="opt"><span>' + esc(q.label) + '</span><button class="toggle' + (m.params[q.key] ? ' on' : '') + '" data-b="' + q.key + '" aria-pressed="' + !!m.params[q.key] + '">' + (m.params[q.key] ? 'オン' : 'オフ') + '</button></div>'; continue; }
    if (q.take) {
      const list = C.takes();
      h += '<div class="opt"><span>' + esc(q.label) + '</span><select class="sel" data-s="' + q.key + '"><option value="">この素材から</option>' +
        list.map((x) => '<option value="' + x.id + '"' + (m.params[q.key] === x.id ? ' selected' : '') + '>' + esc(x.code + ' ' + (x.memo || '')) + '</option>').join('') + '</select></div>';
      continue;
    }
    const v = cur(m, q), auto = q.auto && m.params[q.key] == null;
    h += '<label class="drow"><span class="dl">' + esc(q.label) + '</span><span class="dv">' + (auto ? '自動 ' : '') + esc(fmtVal(q, v)) + '</span>' +
      (q.auto ? '<button class="dreset" data-r="' + q.key + '" aria-label="' + esc(q.label) + 'を自動に戻す"' + (auto ? ' hidden' : '') + '>↺</button>' : '') +
      '<input type="range" min="0" max="1000" step="1" value="' + Math.round(toUnit(q, v) * 1000) + '" data-p="' + q.key + '" aria-label="' + esc(q.label) + '"></label>';
  }
  return h + '</div>';
}

// ---------- 速度カーブ ----------
function curveBlock() {
  return '<div class="curve"><canvas class="cv" height="120" aria-label="速度カーブ。指でなぞって描く。上が速い"></canvas>' +
    '<div class="cv-b"><button class="zchip" data-cv="flat">平らに</button><button class="zchip" data-cv="down">だんだん遅く</button><button class="zchip" data-cv="up">だんだん速く</button><button class="zchip" data-cv="wave">揺らす</button></div></div>';
}
function drawCurve(m) {
  const cv = document.querySelector('.mod.open canvas.cv');
  if (!cv) return;
  const w = cv.clientWidth || 300, h = 120, dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.fillStyle = '#1C1A17'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#3A332C'; g.lineWidth = 1;
  for (const v of [-2, -1, 0, 1, 2]) { const y = h / 2 - (v / 2) * (h / 2 - 8); g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
  g.fillStyle = '#A39C91'; g.font = '10px system-ui';
  g.fillText('×4', 4, 12); g.fillText('×1', 4, h / 2 - 3); g.fillText('×¼', 4, h - 4);
  const pts = m.params.points;
  g.strokeStyle = KINDS.time.color; g.lineWidth = 3; g.beginPath();
  pts.forEach((v, i) => { const x = (i / (pts.length - 1)) * w, y = h / 2 - (v / 2) * (h / 2 - 8); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
  g.stroke();
}

// ---------- 操作 ----------
function setParam(m, key, v, quiet) {
  m.params[key] = v;
  const head = document.querySelector('.mod[data-id="' + m.id + '"] .sum');
  if (head) head.textContent = summary(m);
  if (!quiet) changed('param');
}
function bindList() {
  const box = $('c-list');
  // タップ: 開く・閉じる、オン/オフ、外す、段の切り替え、選択肢
  box.addEventListener('click', (e) => {
    const modEl = e.target.closest('.mod');
    if (!modEl) return;
    const m = find(modEl.dataset.id);
    if (!m) return;
    if (e.target.closest('.mod-x')) {
      C.chain.splice(C.chain.indexOf(m), 1); // 同じ配列のまま(いじる画面と共有している)
      if (C.open === m.id) C.open = null;
      draw(); changed('struct'); return;
    }
    if (e.target.closest('.mod-on')) { m.on = !m.on; draw(); changed('struct'); return; }
    if (e.target.closest('.mod-head')) {
      if (suppressClick) { suppressClick = false; return; }
      C.open = C.open === m.id ? null : m.id; draw(); return;
    }
    const kb = e.target.closest('button[data-kite]');
    if (kb) {
      if (kb.dataset.kite === 'throw') toss(m);
      else if (m.prevSeed != null) { m.seed = m.prevSeed; m.prevSeed = null; C.tossed = m.id; draw(); changed('param'); }
      return;
    }
    const lvl = e.target.closest('.lvl');
    if (lvl) { const lv = C.level[m.id] || (C.level[m.id] = {}); lv[lvl.dataset.l] = !lv[lvl.dataset.l]; draw(); return; }
    const sb = e.target.closest('.seg[data-k] button');
    if (sb) {
      const key = sb.parentElement.dataset.k, q = paramDef(m.type, key);
      setParam(m, key, q.options.find((o) => String(o[0]) === sb.dataset.v)[0]);
      draw(); return;
    }
    const tb = e.target.closest('button[data-b]');
    if (tb) { setParam(m, tb.dataset.b, !m.params[tb.dataset.b]); draw(); return; }
    const rb = e.target.closest('button[data-r]');
    if (rb) { setParam(m, rb.dataset.r, null); draw(); return; }
    const cb = e.target.closest('button[data-cv]');
    if (cb) {
      const n = m.params.points.length, k = cb.dataset.cv;
      m.params.points = Array.from({ length: n }, (_, i) => { const u = i / (n - 1); return k === 'flat' ? 0 : k === 'down' ? -2 * u : k === 'up' ? 2 * u : Math.sin(u * Math.PI * 4); });
      setParam(m, 'points', m.params.points); draw(); return;
    }
  });
  box.addEventListener('keydown', (e) => {
    const head = e.target.closest('.mod-head');
    if (head && (e.key === 'Enter' || e.key === ' ') && e.target === head) { e.preventDefault(); head.click(); return; }
    const kn = e.target.closest('.knob');
    if (kn && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const m = find(kn.closest('.mod').dataset.id), q = paramDef(m.type, kn.dataset.k);
      const d = (e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 0.1 : 0.02);
      setParam(m, q.key, fromUnit(q, toUnit(q, cur(m, q)) + d)); refreshKnob(m, q);
    }
  });
  box.addEventListener('change', (e) => {
    const s = e.target.closest('select[data-s]');
    if (s) { const m = find(s.closest('.mod').dataset.id); setParam(m, s.dataset.s, s.value); }
  });
  box.addEventListener('input', (e) => {
    const r = e.target.closest('input[data-p]');
    if (!r) return;
    const m = find(r.closest('.mod').dataset.id), q = paramDef(m.type, r.dataset.p);
    setParam(m, q.key, fromUnit(q, Number(r.value) / 1000));
    const dv = r.parentElement.querySelector('.dv');
    if (dv) dv.textContent = fmtVal(q, m.params[q.key]);
    const rs = r.parentElement.querySelector('.dreset');
    if (rs) rs.hidden = false; // 個別に上書きした → 自動に戻すボタンを出す
    if (m.type === 'tape' && q.key === 'degrade') refreshDetails(m);
    if (TYPES[m.type].main === q.key) refreshKnob(m, q, true);
    drawPad(m);
  });
  box.addEventListener('pointerdown', onDown);
  // 持ち上げたカードを指で動かすとき、ページがスクロールしないように(touch-action は触った瞬間にしか効かない)
  box.addEventListener('touchmove', (e) => { if (drag && (drag.kind === 'reorder' || drag.kind === 'knob' || drag.kind === 'xy' || drag.kind === 'cv') && e.cancelable) e.preventDefault(); }, { passive: false });
}
function refreshDetails(m) {
  document.querySelectorAll('.mod.open .drow').forEach((row) => {
    const inp = row.querySelector('input'), q = paramDef(m.type, inp.dataset.p);
    if (!q || !q.auto || m.params[q.key] != null) return;
    const v = cur(m, q);
    row.querySelector('.dv').textContent = '自動 ' + fmtVal(q, v);
    inp.value = Math.round(toUnit(q, v) * 1000);
  });
}
function refreshKnob(m, q, skipDetail) {
  const el = document.querySelector('.mod.open .knob');
  if (!el) return;
  el.innerHTML = knobSvg(m, q);
  el.setAttribute('aria-valuetext', fmtVal(q, cur(m, q)));
  el.closest('.knobrow').querySelector('.kval').textContent = fmtVal(q, cur(m, q));
  if (!skipDetail) {
    const inp = document.querySelector('.mod.open input[data-p="' + q.key + '"]');
    if (inp) { inp.value = Math.round(toUnit(q, cur(m, q)) * 1000); const dv = inp.parentElement.querySelector('.dv'); if (dv) dv.textContent = fmtVal(q, cur(m, q)); }
  }
  if (m.type === 'tape' && q.key === 'degrade') refreshDetails(m);
  drawPad(m);
}

// つまみ・パッド・カーブを指で動かす。見出しの長押しで並べ替え
let drag = null, suppressClick = false, lastTap = 0;
function onDown(e) {
  const modEl = e.target.closest('.mod');
  if (!modEl || drag) return;
  const m = find(modEl.dataset.id);
  const kn = e.target.closest('.knob'), xy = e.target.closest('.xy'), cv = e.target.closest('canvas.cv'), head = e.target.closest('.mod-head');
  if (kn) {
    const q = paramDef(m.type, kn.dataset.k);
    drag = { kind: 'knob', m, q, y: e.clientY, x: e.clientX, y0: e.clientY, x0: e.clientX, t0: Date.now(), u: toUnit(q, cur(m, q)), id: e.pointerId, el: kn, fine: 1 };
  } else if (xy) {
    drag = { kind: 'xy', m, el: xy, id: e.pointerId };
    moveXY(e);
  } else if (cv) {
    drag = { kind: 'cv', m, el: cv, id: e.pointerId, last: -1 };
    moveCurve(e);
  } else if (head && !e.target.closest('button')) {
    drag = { kind: 'hold', m, el: modEl, id: e.pointerId, y: e.clientY, timer: setTimeout(() => lift(), 450) };
    return; // スクロールを邪魔しないよう、持ち上げるまでは捕まえない
  } else return;
  e.preventDefault();
  // 中身を書き換えても外れないよう、つまみ・パッド・カーブそのものを捕まえる
  drag.cap = drag.el;
  try { drag.cap.setPointerCapture(e.pointerId); } catch (x) { /* もう離れた */ }
  drag.cap.addEventListener('pointermove', onMove);
  drag.cap.addEventListener('pointerup', onUp);
  drag.cap.addEventListener('pointercancel', onUp);
}
function moveXY(e) {
  const r = drag.el.getBoundingClientRect(), m = drag.m;
  const qx = paramDef(m.type, drag.el.dataset.x), qy = paramDef(m.type, drag.el.dataset.y);
  setParam(m, qx.key, fromUnit(qx, (e.clientX - r.left) / r.width), true);
  setParam(m, qy.key, fromUnit(qy, 1 - (e.clientY - r.top) / r.height));
  drawPad(m);
  const main = TYPES[m.type].main;
  if (main === qx.key || main === qy.key) refreshKnob(m, paramDef(m.type, main), true);
}
function moveCurve(e) {
  const r = drag.el.getBoundingClientRect(), m = drag.m, pts = m.params.points, n = pts.length;
  const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))));
  const v = Math.max(-2, Math.min(2, ((r.height / 2 - (e.clientY - r.top)) / (r.height / 2 - 8)) * 2));
  // 飛ばした点を埋める
  const a = drag.last < 0 ? i : drag.last;
  for (let k = Math.min(a, i); k <= Math.max(a, i); k++) pts[k] = Math.round(v * 20) / 20;
  drag.last = i;
  drawCurve(m);
}
function lift() {
  if (!drag || drag.kind !== 'hold') return;
  drag.kind = 'reorder';
  suppressClick = true;
  drag.el.classList.add('lifted');
  if (navigator.vibrate) navigator.vibrate(20);
  const head = drag.el.querySelector('.mod-head');
  try { head.setPointerCapture(drag.id); } catch (x) { /* 離れた */ }
  drag.cap = head;
  head.addEventListener('pointermove', onMove);
  head.addEventListener('pointerup', onUp);
  head.addEventListener('pointercancel', onUp);
}
function onMove(e) {
  if (!drag || e.pointerId !== drag.id) return;
  if (drag.kind === 'knob') {
    // 上に動かすと大きく。200px で端から端まで。横に指をずらすほど細かく
    const fine = Math.abs(e.clientX - drag.x) > 80 ? 0.25 : 1;
    const u = drag.u + ((drag.y - e.clientY) / 200) * fine;
    if (fine !== drag.fine) { drag.fine = fine; drag.y = e.clientY; drag.u = toUnit(drag.q, cur(drag.m, drag.q)); return; }
    setParam(drag.m, drag.q.key, fromUnit(drag.q, u));
    refreshKnob(drag.m, drag.q);
  } else if (drag.kind === 'xy') moveXY(e);
  else if (drag.kind === 'cv') moveCurve(e);
  else if (drag.kind === 'reorder') {
    const dy = e.clientY - drag.y;
    drag.el.style.transform = 'translateY(' + dy + 'px)';
    drag.dy = dy;
  }
}
function onUp(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const d = drag;
  drag = null;
  if (d.cap) { d.cap.removeEventListener('pointermove', onMove); d.cap.removeEventListener('pointerup', onUp); d.cap.removeEventListener('pointercancel', onUp); }
  if (d.kind === 'cv') { setParam(d.m, 'points', d.m.params.points); return; }
  if (d.kind === 'knob') {
    // 動かさずに短く触った「タップ」だけを数え、2回続いたら元に戻す
    const tap = Math.abs(e.clientX - d.x0) < 6 && Math.abs(e.clientY - d.y0) < 6 && Date.now() - d.t0 < 250;
    if (!tap) { lastTap = 0; return; }
    const now = Date.now();
    if (now - lastTap < 350) { setParam(d.m, d.q.key, d.q.def == null ? null : d.q.def); refreshKnob(d.m, d.q); lastTap = 0; }
    else lastTap = now;
    return;
  }
  if (d.kind === 'reorder') {
    // 落とした高さで並び順を決める
    const cards = [...document.querySelectorAll('#c-list .mod')];
    const r = d.el.getBoundingClientRect(), mid = r.top + r.height / 2;
    // ほかのカードのうち、真ん中が上にある数 = 新しい位置
    let to = 0;
    for (const c of cards) { if (c === d.el) continue; const cr = c.getBoundingClientRect(); if (cr.top + cr.height / 2 < mid) to++; }
    const from = C.chain.indexOf(d.m);
    C.chain.splice(from, 1);
    C.chain.splice(to, 0, d.m);
    draw();
    if (C.chain.indexOf(d.m) !== from) changed('struct');
    setTimeout(() => { suppressClick = false; }, 50);
  }
}
document.addEventListener('pointerup', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  if (drag.kind === 'hold') { clearTimeout(drag.timer); drag = null; return; }
  // 捕まえた要素が消えていたら、ここで終わらせる
  if (drag.cap && !drag.cap.isConnected) onUp(e);
}, true);
document.addEventListener('pointercancel', (e) => { if (drag && drag.kind === 'hold' && e.pointerId === drag.id) { clearTimeout(drag.timer); drag = null; } }, true);
document.addEventListener('pointermove', (e) => { if (drag && drag.kind === 'hold' && e.pointerId === drag.id && Math.abs(e.clientY - drag.y) > 10) { clearTimeout(drag.timer); drag = null; } }, true);

// ---------- カイト ----------
const label = (i) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));
function kiteExtra(m) {
  if (m.type !== 'cut') return '';
  const P = m.params;
  // 計算係と同じ規則: 前のモジュールが長さを変えると、印は使えなくなる
  let marksOk = true;
  for (const x of C.chain) {
    if (x === m) break;
    if (!x.on) continue;
    const q = x.params;
    const keeps = (x.type === 'tape' && !q.progressive) || x.type === 'reverse' || (x.type === 'layer' && !q.phase) ||
      (x.type === 'pitch' && Math.abs(q.speed - 1) < 1e-4) || (x.type === 'curve' && (!q.depth || q.points.every((v) => v === 0)));
    if (!keeps) { marksOk = false; break; }
  }
  const n = P.useMarks && marksOk && C.pieces() > 1 ? C.pieces() : Math.round(P.pieces);
  const ord = kiteOrder(n, P, m.seed);
  const toss = C.tossed === m.id;
  let h = '<div class="kite-sky' + (toss ? ' toss' : '') + '" aria-label="並び: ' + ord.map((x) => label(x.i) + (x.rev ? '逆' : '') + (x.drop ? '抜き' : '')).join(' ') + '">' +
    ord.map((x, k) => '<span class="' + (x.rev ? 'rev' : '') + (x.drop ? ' drop' : '') + '"' + (x.drop ? ' title="抜き取り"' : '') + ' style="--i:' + k + ';--dx:' + Math.round(Math.random() * 160 - 80) + 'px;--rot:' + Math.round(Math.random() * 720 - 360) + 'deg">' + label(x.i) + '</span>').join('') + '</div>';
  if (C.split()) h += '<p class="muted small">「印のところで切る」では、断片ごとに投げ直した並びになります</p>';
  if (P.mode === 'kite') h += '<div class="cv-b"><button class="zchip" data-kite="throw">投げ直す</button><button class="zchip" data-kite="undo"' + (m.prevSeed == null ? ' disabled' : '') + '>直前の並びに戻す</button></div>';
  return h;
}
function toss(m) {
  m.prevSeed = m.seed;
  m.seed = newSeed();
  C.tossed = m.id;
  draw();
  changed('param');
  setTimeout(() => { if (C.tossed === m.id) C.tossed = null; }, 1200);
}
// 「カイト」ボタン: 切る(カイト)が無ければ足して、あれば投げ直す。そのまま鳴らす
function kite() {
  let m = [...C.chain].reverse().find((x) => x.type === 'cut' && x.params.mode === 'kite');
  if (!m) {
    m = makeModule('cut', { mode: 'kite' });
    m.prevSeed = null;
    C.chain.push(m);
    C.open = m.id; C.tossed = m.id;
    draw(); changed('struct');
    setTimeout(() => { if (C.tossed === m.id) C.tossed = null; }, 1200);
  } else {
    if (!m.on) m.on = true;
    C.open = m.id;
    toss(m);
  }
  if (navigator.vibrate) navigator.vibrate([10, 40, 10]);
  if (C.onKite) C.onKite();
}

// ---------- レシピ ----------
async function openRecipes() {
  try { C.mine = (await getSetting('recipes')) || []; C.mineOk = true; } catch (e) { C.mine = []; C.mineOk = false; }
  const row = (r, mine) => '<div class="rc"><button class="use" data-use="' + r.id + '"><b>' + esc(r.name) + '</b><small>' +
    esc(r.note || r.chain.map((x) => TYPES[Array.isArray(x) ? x[0] : x.type].label).join(' → ')) + '</small></button>' +
    (mine && C.mineOk ? '<button class="del" data-del="' + r.id + '" aria-label="' + esc(r.name) + 'を消す">✕</button>' : '') + '</div>';
  $('c-sheet').innerHTML = '<h3>組み込み</h3>' + BUILTIN_RECIPES.map((r) => row(r, false)).join('') +
    '<h3>自分のレシピ</h3>' + (C.mine.length ? C.mine.map((r) => row(r, true)).join('') : '<p class="muted small">まだありません</p>') +
    (C.mineOk ? '' : '<p class="muted small">自分のレシピを読めませんでした(保存は止めています)</p>') +
    '<button class="btn" data-save="1"' + (C.chain.length && C.mineOk ? '' : ' disabled') + '>今のチェーンをレシピとして保存</button>';
  $('c-sheet').hidden = false;
}
async function onSheet(e) {
  const use = e.target.closest('button[data-use]'), del = e.target.closest('button[data-del]'), save = e.target.closest('button[data-save]');
  if (use) {
    const r = BUILTIN_RECIPES.concat(C.mine).find((x) => x.id === use.dataset.use);
    if (!r) return;
    if (C.chain.length && !confirm('今のチェーンを「' + r.name + '」に置き換えますか?')) return;
    const list = recipeChain(r);
    C.chain.splice(0, C.chain.length, ...list); // 同じ配列のまま
    C.open = list.length ? list[0].id : null;
    $('c-sheet').hidden = true;
    draw(); changed('struct');
  } else if ((del || save) && !C.mineOk) {
    return; // 読めていないのに書くと、保存してあるレシピを消してしまう
  } else if (del) {
    C.mine = C.mine.filter((x) => x.id !== del.dataset.del);
    await putSetting('recipes', C.mine).catch(() => {});
    openRecipes();
  } else if (save) {
    const name = (prompt('レシピの名前', 'レシピ ' + (C.mine.length + 1)) || '').trim().slice(0, 30);
    if (!name) return;
    C.mine.push({ id: 'u' + Date.now().toString(36), name, chain: JSON.parse(JSON.stringify(C.chain)) });
    await putSetting('recipes', C.mine).catch(() => {});
    openRecipes();
  }
}

export const chainUIState = C;
// テスト用: 並べ替え
export function moveModule(from, to) { const [m] = C.chain.splice(from, 1); C.chain.splice(to, 0, m); draw(); changed('struct'); }
