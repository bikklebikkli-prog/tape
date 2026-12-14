// 渡す画面: カセットを選ぶ → 機材(プリセット) → 長さの確認 → 書き出し先 → ダビング
import { listTakes, getSetting, putSetting } from './lib/db.js';
import { fmtLen } from './lib/names.js';

const $ = (id) => document.getElementById(id);
let D = null;

// 値は編集できる(選べる範囲は機材が読める形式の中だけ)
export const PRESETS = {
  mpc: {
    dest: 'MPC One G2', rates: [44100, 48000], rate: 44100, bitsList: [16, 24], bits: 24, chs: [2, 1, 'keep'], ch: 2, limit: 0,
    note: 'USBメモリなどを選ぶと、中に FieldRec/日付/ を作って入れます。'
  },
  lofiConv: {
    dest: 'Lofi-12 XT', rates: [44100, 48000], rate: 48000, bitsList: [16, 24], bits: 24, chs: [2, 1, 'keep'], ch: 'keep', limit: 40,
    note: '本体の PROJECT MENU → CONVERT AUDIO で 12k / 24k に変換して使います。40秒を超える分は本体で切られます。'
  },
  lofiDirect: {
    dest: 'Lofi-12 XT', rates: [24000, 12000], rate: 24000, bitsList: [16], bits: 16, chs: [1], ch: 1, limit: 43,
    note: '変換なしでそのまま並びます。本体で DB UPDATE をしてください。12k / 24k・16bit・モノラル・43秒以内のみ読めます。'
  }
};
const X = { takes: [], sel: new Set(), preset: 'mpc', vals: {}, long: 'cut', tame: true, dirs: {}, worker: null, running: false };
const canPick = typeof window.showDirectoryPicker === 'function';

export function initDub(deps) {
  D = deps;
  bind();
  loadSettings().catch(() => {});
  cleanTmp().catch(() => {});
}

async function loadSettings() {
  const saved = (await getSetting('presets')) || {};
  for (const k of Object.keys(PRESETS)) {
    const p = PRESETS[k], v = saved[k] || {};
    X.vals[k] = {
      rate: p.rates.includes(v.rate) ? v.rate : p.rate,
      bits: p.bitsList.includes(v.bits) ? v.bits : p.bits,
      ch: p.chs.includes(v.ch) ? v.ch : p.ch
    };
    X.dirs[k] = (await getSetting('dir:' + k)) || null;
  }
  const last = await getSetting('preset');
  if (PRESETS[last]) X.preset = last;
  const misc = (await getSetting('dubMisc')) || {};
  if (misc.long === 'skip' || misc.long === 'cut') X.long = misc.long;
  if (typeof misc.tame === 'boolean') X.tame = misc.tame;
  draw();
  showPath();
}
const saveVals = () => putSetting('presets', X.vals).catch(() => {});
const saveMisc = () => putSetting('dubMisc', { long: X.long, tame: X.tame }).catch(() => {});

// ---------- 画面を開いたとき ----------
export async function openDub() {
  X.takes = (await listTakes()).filter((t) => t.status === 'done');
  const ids = new Set(X.takes.map((t) => t.id));
  for (const id of [...X.sel]) if (!ids.has(id)) X.sel.delete(id);
  drawList();
  draw();
  showPath();
}

const secOf = (t) => t.frames / t.sampleRate;
const val = () => X.vals[X.preset] || { rate: PRESETS[X.preset].rate, bits: PRESETS[X.preset].bits, ch: PRESETS[X.preset].ch };
const chName = (c) => (c === 'keep' ? '元のまま' : c === 1 ? 'モノラル' : 'ステレオ');
const rateName = (r) => (r % 1000 ? (r / 1000).toFixed(1) : r / 1000) + 'kHz';

function drawList() {
  const box = $('x-list');
  const lim = PRESETS[X.preset].limit;
  $('x-empty').hidden = X.takes.length > 0;
  box.innerHTML = X.takes.map((t) => {
    const over = lim && secOf(t) > lim;
    return '<button class="pick-row" role="checkbox" aria-checked="' + X.sel.has(t.id) + '" data-id="' + t.id + '">' +
      '<span class="box"></span><span class="info"><b>' + esc(t.code) + (t.worked ? ' ・加工' : '') + '</b><span>' + esc(t.memo || '(メモなし)') + '</span></span>' +
      '<span class="len' + (over ? ' over' : '') + '">' + fmtLen(secOf(t)) + '</span></button>';
  }).join('');
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function selected() { return X.takes.filter((t) => X.sel.has(t.id)); }

function draw() {
  const p = PRESETS[X.preset], v = val();
  document.querySelectorAll('#x-presets .preset').forEach((b) => { const on = b.dataset.p === X.preset; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  const seg = (id, list, cur, label) => {
    $(id).innerHTML = list.map((x) => '<button data-v="' + x + '" class="' + (x === cur ? 'on' : '') + '" aria-pressed="' + (x === cur) + '"' + (list.length < 2 ? ' disabled' : '') + '>' + label(x) + '</button>').join('');
  };
  seg('x-rate', p.rates, v.rate, rateName);
  seg('x-bits', p.bitsList, v.bits, (b) => b + 'bit');
  seg('x-ch', p.chs, v.ch, chName);
  $('x-tame').classList.toggle('on', X.tame); $('x-tame').textContent = X.tame ? 'オン' : 'オフ'; $('x-tame').setAttribute('aria-pressed', String(X.tame));
  $('x-note').textContent = p.note;
  $('x-dest').textContent = p.dest;
  $('x-fmt').textContent = rateName(v.rate) + '・' + v.bits + 'bit・' + chName(v.ch);
  // 選んだ数と長さ
  const sel = selected();
  const total = sel.reduce((a, t) => a + secOf(t), 0);
  $('x-count').textContent = sel.length + '本・' + fmtLen(total);
  // 長さの確認
  const over = p.limit ? sel.filter((t) => secOf(t) > p.limit) : [];
  $('x-warn').hidden = over.length === 0;
  if (over.length) {
    $('x-warn-t').textContent = p.limit + '秒を超えるカセットが ' + over.length + '本あります' + (X.preset === 'lofiDirect' ? '(本体の一覧に出ません)' : '(本体で切られます)');
    $('x-long').querySelectorAll('button').forEach((b) => { const on = b.dataset.v === X.long; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.textContent = b.dataset.v === 'cut' ? '頭の' + p.limit + '秒だけ' : '外す'; });
  }
  const sendable = plan().length;
  $('x-go').textContent = X.running ? 'ダビング中…' : 'ダビングする' + (sendable ? '(' + sendable + '本)' : '');
  $('x-go').disabled = X.running || !sendable || !canPick;
  $('x-share').disabled = X.running || !sendable;
  $('x-pick').disabled = X.running || !canPick;
  for (const b of document.querySelectorAll('#x-presets .preset, #x-rate button, #x-bits button, #x-ch button, #x-long button, #x-tame, #x-to-mpc, #x-all, #x-none, #x-worked')) {
    if (X.running) b.disabled = true;
    else if (b.closest('.seg') && b.closest('.seg').children.length < 2) b.disabled = true;
    else b.disabled = false;
  }
  $('x-list').classList.toggle('locked', X.running);
}

// 実際に書き出すもの(長いものは頭だけ、または外す)
function plan() {
  const p = PRESETS[X.preset];
  const out = [];
  for (const t of selected()) {
    let frames = t.frames;
    if (p.limit && secOf(t) > p.limit) {
      if (X.long === 'skip') continue;
      frames = Math.floor(p.limit * t.sampleRate);
    }
    out.push({ srcId: t.id, name: fileName(t.code), channels: t.channels, sampleRate: t.sampleRate, frames, code: t.code });
  }
  return out;
}
// Lofi-12 XT で読める文字だけ。拡張子込みで64文字以内
export function fileName(code) {
  const base = String(code).replace(/[^A-Za-z0-9!#$%&'()+,\-.=@[\]~^_{} ]/g, '_').slice(0, 56) || 'FR';
  return base + '.wav';
}

// ---------- 書き出し先 ----------
const today = () => { const d = new Date(); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };
async function sub(dir, name, create) {
  try { return await dir.getDirectoryHandle(name, { create }); } catch (e) { if (!create && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError')) return null; throw e; }
}
// 選んだフォルダから、機材ごとの決まった場所を探す(create=false なら作らずに道筋だけ返す)
export async function resolveDest(root, key, create, date = today()) {
  const path = [root.name || '選んだフォルダ'];
  let dir = root, found = true;
  const walk = async (names) => {
    for (const n of names) {
      path.push(n);
      if (dir) dir = await sub(dir, n, create);
    }
  };
  if (key === 'mpc') { await walk(['FieldRec', date]); return { dir, path, found }; }
  const rest = key === 'lofiConv' ? ['Convert'] : ['System', 'Pool', 'Audio', 'FR_' + date];
  if (root.name === 'Lofi-12XT') { await walk(rest); return { dir, path, found }; }
  if (key === 'lofiConv' && root.name === 'Convert') return { dir, path, found };
  if (key === 'lofiDirect' && root.name === 'Audio') { await walk(['FR_' + date]); return { dir, path, found }; }
  if (key === 'lofiDirect' && root.name === 'Pool') { await walk(['Audio', 'FR_' + date]); return { dir, path, found }; }
  const lofi = await sub(root, 'Lofi-12XT', false);
  found = !!lofi;
  await walk(['Lofi-12XT'].concat(rest));
  return { dir, path, found };
}

async function showPath() {
  const key = X.preset, h = X.dirs[key];
  if (!canPick) {
    $('x-path').textContent = 'この端末ではフォルダを選べません';
    $('x-pathnote').textContent = '「共有で渡す」から、ファイルアプリやドライブに保存できます。';
    $('x-pick').hidden = true;
    return;
  }
  if (!h) { $('x-path').textContent = 'まだ選んでいません'; $('x-pathnote').textContent = hint(key); return; }
  try {
    const r = await resolveDest(h, key, false);
    if (key !== X.preset) return;
    $('x-path').textContent = r.path.join(' / ') + ' /';
    $('x-pathnote').textContent = key !== 'mpc' && !r.found
      ? 'Lofi-12XT フォルダが見つかりません。このフォルダの中に作って入れます(カードリーダーモードの本体なら、いちばん上を選んでください)。'
      : hint(key);
  } catch (e) {
    $('x-path').textContent = h.name + ' /(いまは開けません)';
    $('x-pathnote').textContent = 'USB を抜いたか、許可が切れています。ダビングのときにもう一度許可するか、フォルダを選び直してください。';
  }
}
function hint(key) {
  return key === 'mpc' ? 'USBメモリ(OTG)やスマホの中のフォルダを選べます。'
    : 'Lofi-12 XT をカードリーダーモードでつなぎ、いちばん上のフォルダを選んでください。';
}

async function pickDir() {
  const key = X.preset;
  try {
    const opts = { id: 'field-' + key, mode: 'readwrite' };
    let h;
    if (X.dirs[key]) {
      try { h = await window.showDirectoryPicker(Object.assign({ startIn: X.dirs[key] }, opts)); }
      catch (e) {
        if (e.name === 'AbortError') throw e;
        // 前のフォルダが開けない(USB を抜いたなど)。忘れて、次に押したときは最初から選ぶ
        X.dirs[key] = null; putSetting('dir:' + key, null).catch(() => {}); showPath();
        D.toast('前のフォルダが開けません。もう一度「フォルダを選ぶ」を押してください', 4500);
        return;
      }
    } else h = await window.showDirectoryPicker(opts);
    X.dirs[key] = h;
    await putSetting('dir:' + key, h);
    await showPath();
    draw();
  } catch (e) {
    if (e.name !== 'AbortError') D.toast('フォルダを選べません: ' + D.errText(e));
  }
}
async function permitted(h) {
  if (!h.queryPermission) return true;
  let st = await h.queryPermission({ mode: 'readwrite' });
  if (st !== 'granted') st = await h.requestPermission({ mode: 'readwrite' });
  return st === 'granted';
}

// ---------- 書き出し ----------
// 書き出し係が黙って落ちた(メモリ不足など)ときにも止まったままにならないよう、知らせが途切れたら打ち切る
function runWorker(job, onProgress) {
  const w = new Worker(new URL('./lib/export-worker.js', import.meta.url));
  let rej = null, dog = 0, finishing = false;
  const done = new Promise((res, reject) => {
    rej = reject;
    const watch = () => { clearTimeout(dog); dog = setTimeout(() => reject(new Error('書き出し係から返事がありません(メモリ不足かもしれません)')), 60000); };
    watch();
    w.onerror = (e) => { e.preventDefault(); reject(new Error('書き出し係を起動できません')); };
    w.onmessage = (e) => {
      watch();
      const d = e.data;
      if (d.type === 'finishing') { finishing = true; if (X.worker) $('x-status').textContent = '仕上げ中…(USB などへ書き込んでいます)'; }
      else if (d.type === 'finished') finishing = false;
      else if (d.type === 'progress') onProgress(d.ratio, d.item);
      else if (d.type === 'done') res(d.results);
      else if (d.type === 'error') reject(new Error(d.message));
    };
    w.postMessage(job);
  });
  X.worker = {
    cancel: () => {
      w.postMessage({ type: 'cancel' });
      // 3秒で止まらなければ、係ごと止める
      const tryKill = () => {
        if (!X.worker || X.worker.w !== w) return;
        if (finishing) { setTimeout(tryKill, 1000); return; } // 仕上げ中は終わるのを待つ
        w.terminate(); rej(new Error('中止しました'));
      };
      setTimeout(tryKill, 3000);
    },
    w
  };
  return done.finally(() => { clearTimeout(dog); w.terminate(); if (X.worker && X.worker.w === w) X.worker = null; });
}

function setRunning(on, text) {
  X.running = on;
  document.querySelector('.dubdeck').classList.toggle('dubbing', on);
  $('x-prog').hidden = !on;
  $('x-cancel').hidden = !on;
  if (on) $('x-bar').style.width = '0%';
  if (text != null) $('x-status').textContent = text;
  draw();
}

// 共有シートで送れる量(Chrome の制限: 10ファイル・50MB)
const SHARE_FILES = 10, SHARE_BYTES = 50 * 1024 * 1024;
function estimate(items, v) {
  return items.reduce((a, it) => {
    const ch = v.ch === 'keep' ? it.channels : v.ch;
    return a + 44 + Math.floor((it.frames * v.rate) / it.sampleRate) * ch * (v.bits / 8);
  }, 0);
}

async function go(mode) {
  if (X.running) return;
  if (D.isBusy()) { D.toast('録音中は書き出せません(録音を優先します)'); return; }
  const items = plan();
  if (!items.length) return;
  const key = X.preset, v = val();
  if (mode === 'share' && (items.length > SHARE_FILES || estimate(items, v) > SHARE_BYTES)) {
    D.toast('共有で送れるのは ' + SHARE_FILES + '本・50MB まで。フォルダに書き出してください(約' + (estimate(items, v) / 1048576).toFixed(0) + 'MB)', 5000);
    return;
  }
  // 2度押しで2つ動かないよう、最初に印を立てる
  hideShare();
  $('x-results').innerHTML = '';
  setRunning(true, '準備中…');
  try {
    let dir, where;
    try {
      if (mode === 'folder') {
        if (!X.dirs[key]) { await pickDir(); if (!X.dirs[key]) { setRunning(false, ''); return; } }
        if (!(await permitted(X.dirs[key]))) { setRunning(false, ''); D.toast('フォルダに書く許可がありません'); return; }
        const r = await resolveDest(X.dirs[key], key, true);
        dir = r.dir; where = r.path.join(' / ');
      } else {
        dir = await tmpDir(true);
        where = '共有';
      }
    } catch (e) {
      setRunning(false, '');
      D.toast('書き出し先を開けません(抜けた?): ' + D.errText(e), 5000);
      showPath();
      return;
    }
    $('x-status').textContent = 'ダビング中… 0%';
    const job = { dir, items: items.map(({ srcId, name, channels, sampleRate, frames }) => ({ srcId, name, channels, sampleRate, frames })), opts: { rate: v.rate, bits: v.bits, ch: v.ch, tame: X.tame } };
    const results = await runWorker(job, (ratio, item) => {
      $('x-bar').style.width = (ratio * 100).toFixed(1) + '%';
      $('x-status').textContent = 'ダビング中… ' + Math.round(ratio * 100) + '%(' + Math.min(items.length, item + 1) + ' / ' + items.length + ')';
    });
    const ok = results.filter((r) => r.ok), ng = results.filter((r) => !r.ok);
    const codeOf = (id) => (items.find((i) => i.srcId === id) || {}).code || id;
    $('x-results').innerHTML = results.map((r) => r.ok
      ? '<div class="ok">✓ <span class="mono">' + esc(r.name) + '</span> ' + (r.bytes / 1048576).toFixed(1) + 'MB' + (r.gain < 1 ? '・' + (20 * Math.log10(r.gain)).toFixed(1) + 'dB 下げた' : '') + (r.clipped ? '・音割れ ' + r.clipped : '') + '</div>'
      : '<div class="ng">✗ ' + esc(codeOf(r.srcId)) + ' ' + esc(r.cancelled ? '中止' : r.message || '') + '</div>').join('');
    if (mode === 'share') {
      if (ok.length) await readyShare(dir, ok);
      setRunning(false, shareFiles ? '準備ができました。「共有シートを開く」を押してください' + (ng.length ? '(' + ng.length + '本は失敗)' : '') : ok.length ? null : '書き出せませんでした');
    } else {
      setRunning(false, ok.length + '本を ' + where + ' に渡しました' + (ng.length ? '(' + ng.length + '本は失敗)' : ''));
      D.toast(ok.length ? ok.length + '本ダビングしました' : '書き出せませんでした', 3500);
    }
  } catch (e) {
    D.toast('書き出せませんでした: ' + D.errText(e), 5000);
    setRunning(false, '止まりました: ' + D.errText(e));
  } finally {
    if (X.running) setRunning(false);
  }
}

// 共有: アプリ内の一時置き場に書いてから、もう一度押してもらって Android の共有シートへ渡す
// (共有シートは押した直後しか開けないため)
async function tmpDir(clear) {
  const root = await navigator.storage.getDirectory();
  if (clear) { try { await root.removeEntry('export-tmp', { recursive: true }); } catch (e) { /* 無ければよい */ } }
  return root.getDirectoryHandle('export-tmp', { create: true });
}
async function cleanTmp() { const root = await navigator.storage.getDirectory(); try { await root.removeEntry('export-tmp', { recursive: true }); } catch (e) { /* 無ければよい */ } }
let shareFiles = null;
async function readyShare(dir, ok) {
  try {
    const files = [];
    for (const r of ok) {
      const f = await (await dir.getFileHandle(r.name)).getFile();
      files.push(new File([f], r.name, { type: 'audio/wav' }));
    }
    shareFiles = files;
    $('x-share-now').hidden = false;
  } catch (e) {
    $('x-status').textContent = '共有の準備に失敗: ' + D.errText(e);
  }
}
function hideShare() { shareFiles = null; $('x-share-now').hidden = true; }
let sharing = false;
async function shareNow() {
  const files = shareFiles;
  if (!files || sharing) return;
  if (navigator.canShare && navigator.canShare({ files })) {
    sharing = true; $('x-share-now').disabled = true;
    try {
      await navigator.share({ files, title: 'FIELD 素材' });
      $('x-status').textContent = files.length + '本を共有しました';
      hideShare();
      return;
    } catch (e) {
      if (e.name !== 'NotAllowedError' && e.name !== 'TypeError') {
        $('x-status').textContent = e.name === 'AbortError' ? '共有をやめました(もう一度押せます)' : '共有できませんでした: ' + D.errText(e) + '(もう一度押せます)';
        return;
      }
    } finally { sharing = false; $('x-share-now').disabled = false; }
  }
  // 共有できない端末では、1本ずつ押して保存してもらう(自動の連続ダウンロードは止められるため)
  $('x-status').textContent = '共有できない端末です。下のファイル名を1本ずつ押して保存してください';
  $('x-results').innerHTML = files.map((f, i) => '<a class="dl" href="#" data-i="' + i + '">⇩ <span class="mono">' + esc(f.name) + '</span></a>').join('');
  hideShare();
  $('x-results').querySelectorAll('a.dl').forEach((a) => {
    a.onclick = (ev) => {
      ev.preventDefault();
      const f = files[Number(a.dataset.i)], url = URL.createObjectURL(f), x = $('x-dl');
      x.href = url; x.download = f.name; x.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    };
  });
}

function cancel() {
  if (X.worker) { X.worker.cancel(); $('x-status').textContent = '止めています…'; }
}

function clearResult() { if (!X.running) { $('x-results').innerHTML = ''; $('x-status').textContent = ''; hideShare(); } }

// ---------- つなぐ ----------
function bind() {
  $('x-list').addEventListener('click', (e) => {
    const b = e.target.closest('.pick-row');
    if (!b || X.running) return;
    const id = b.dataset.id;
    if (X.sel.has(id)) X.sel.delete(id); else X.sel.add(id);
    b.setAttribute('aria-checked', String(X.sel.has(id)));
    draw();
  });
  $('x-all').onclick = () => { X.takes.forEach((t) => X.sel.add(t.id)); drawList(); draw(); };
  $('x-worked').onclick = () => { X.sel = new Set(X.takes.filter((t) => t.worked).map((t) => t.id)); drawList(); draw(); };
  $('x-none').onclick = () => { X.sel.clear(); drawList(); draw(); };
  $('x-presets').querySelectorAll('.preset').forEach((b) => {
    b.onclick = () => { X.preset = b.dataset.p; putSetting('preset', X.preset).catch(() => {}); clearResult(); drawList(); draw(); showPath(); };
  });
  const segBind = (id, key, parse) => $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    X.vals[X.preset] = Object.assign({}, val(), { [key]: parse(b.dataset.v) });
    saveVals(); draw();
  });
  segBind('x-rate', 'rate', Number);
  segBind('x-bits', 'bits', Number);
  segBind('x-ch', 'ch', (v) => (v === 'keep' ? 'keep' : Number(v)));
  $('x-tame').onclick = () => { X.tame = !X.tame; saveMisc(); draw(); };
  $('x-long').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; X.long = b.dataset.v; saveMisc(); draw(); });
  $('x-to-mpc').onclick = () => { X.preset = 'mpc'; putSetting('preset', 'mpc').catch(() => {}); drawList(); draw(); showPath(); };
  $('x-pick').onclick = pickDir;
  $('x-go').onclick = () => go('folder');
  $('x-share').onclick = () => go('share');
  $('x-cancel').onclick = cancel;
  $('x-share-now').onclick = shareNow;
}

export const dubState = X;
export const dubBusy = () => X.running;
