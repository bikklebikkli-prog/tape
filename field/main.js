// FIELD(素材アプリ)ステップ1: 録る → 保存 → カセット棚 → 試聴
import { Recorder, Player } from './lib/audio.js';
import { putTake, getTake, listTakes, deleteTake } from './lib/db.js';
import { readTake, deleteTakeFile, takeFileSize, listTakeFiles } from './lib/store.js';
import { nextCode, shortCode, fmtTime, fmtLen, fmtStamp } from './lib/names.js';

export const VERSION = 'field-0.1.0';
const $ = (id) => document.getElementById(id);
const SR = 48000;

const recorder = new Recorder();
const player = new Player();
const state = { mode: 'mat', armed: false, recording: false, take: null, marks: [], level: 0, needle: -48, filter: 'all', detail: null, persistAsked: false };
let wakeLock = null;

// ---------- 小物 ----------
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function errText(e) { return (e && e.message) || String(e); }

async function holdScreen(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* 画面ロックが取れなくても録音は続ける */ }
}

// ---------- 画面の切り替え ----------
function go(name) {
  document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.dataset.screen !== name; });
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.go === name));
  if (name === 'shelf') renderShelf();
}
document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => go(t.dataset.go); });

// ---------- 録る ----------
const MODE_VIEW = {
  mat: { label: '#EDE6D6', stripe: '#E8913A', name: '素材 · ノーマルテープ(音声処理なし)' },
  phone: { label: '#CFE0EA', stripe: '#6C93B8', name: '端末の色 · 留守電テープ(スマホの処理あり)' }
};
function setMode(mode) {
  if (state.recording) return;
  state.mode = mode;
  const v = MODE_VIEW[mode];
  $('rec-label').setAttribute('fill', v.label);
  $('rec-stripe').setAttribute('fill', v.stripe);
  $('rec-tapename').textContent = v.name;
  $('mode-mat').classList.toggle('on', mode === 'mat');
  $('mode-phone').classList.toggle('on', mode === 'phone');
}
$('mode-mat').onclick = () => setMode('mat');
$('mode-phone').onclick = () => setMode('phone');

async function showNextCode() {
  const takes = await listTakes();
  $('rec-code').textContent = nextCode(takes.map((t) => t.code), new Date());
}

function setArmed(on) {
  state.armed = on;
  $('key-rec').classList.toggle('armed', on);
  setStatus(on ? 'PLAY を押すと録音開始' : '待機中', false);
}
function setStatus(text, live) {
  const s = $('rec-status');
  s.textContent = text; s.classList.toggle('on', !!live);
}

async function startRec() {
  if (state.recording || recorder.active) return;
  player.stop();
  setArmed(false);
  setStatus('準備中…', true);
  try {
    if (!state.persistAsked && navigator.storage && navigator.storage.persist) {
      state.persistAsked = true;
      navigator.storage.persist().catch(() => {});
    }
    const takes = await listTakes();
    const now = Date.now();
    const id = 'fr' + now;
    const code = nextCode(takes.map((t) => t.code), new Date(now));
    const info = await recorder.start({ id, mode: state.mode });
    const take = {
      id, code, createdAt: now, mode: state.mode, sampleRate: info.sampleRate, channels: info.channels,
      frames: 0, markers: [], memo: '', peaks: [], status: 'recording', degrade: 0, worked: false,
      deviceLabel: info.deviceLabel, processingOff: info.processingOff
    };
    await putTake(take);
    if (navigator.locks) {
      navigator.locks.request('rec-' + id, () => new Promise((res) => { state.releaseLock = res; })).catch(() => {});
    }
    state.take = take; state.marks = []; state.recording = true;
    $('rec-code').textContent = code;
    $('rec-input').textContent = '入力:' + (state.mode === 'mat' ? (info.processingOff ? '処理オフ' : '処理が残っている可能性') : '処理あり') + ' · ' + (info.channels === 2 ? 'ステレオ' : 'モノ');
    $('key-rec').classList.add('live');
    $('rec-cassette').classList.add('spin');
    $('mode-mat').disabled = $('mode-phone').disabled = true;
    setStatus('録音中', true);
    renderMarks();
    holdScreen(true);
  } catch (e) {
    state.recording = false;
    setStatus('待機中', false);
    toast(e.name === 'NotAllowedError' ? 'マイクの使用が許可されていません' : '録音を始められません: ' + errText(e), 4000);
  }
}

async function stopRec(note) {
  if (!state.recording) return;
  state.recording = false;
  setStatus('保存中…', true);
  const take = state.take;
  let res = null;
  try { res = await recorder.stop(); } catch (e) { res = null; }
  try {
    // 保存係の返事と、実際のファイルの長さの大きい方を信じる
    const size = await takeFileSize(take.id);
    const fileFrames = size > 0 ? Math.floor(size / 4 / take.channels) : 0;
    if (res && res.frames >= fileFrames) { take.frames = res.frames; take.peaks = res.peaks; }
    else await recoverTake(take);
    take.markers = state.marks.map((s) => Math.min(take.frames, Math.round(s * take.sampleRate)));
    take.status = 'done';
    const cur = await getTake(take.id);
    if (cur && cur.status === 'done') {
      // 別の画面(再読み込み後など)ですでに復元済み。印だけ足す
      if (!cur.markers.length && take.markers.length) { cur.markers = take.markers; await putTake(cur); }
    } else if (take.frames > 0) {
      await putTake(take);
      toast((note ? note + ' ' : '') + '保存しました ' + take.code + '(' + fmtLen(take.frames / take.sampleRate) + ')');
    } else {
      await deleteTake(take.id); await deleteTakeFile(take.id);
      toast('音が録れていなかったので、カセットを作りませんでした');
    }
  } catch (e) {
    toast('保存に失敗しました: ' + errText(e), 5000);
  }
  if (state.releaseLock) { state.releaseLock(); state.releaseLock = null; }
  state.take = null;
  $('key-rec').classList.remove('live');
  $('rec-cassette').classList.remove('spin');
  $('mode-mat').disabled = $('mode-phone').disabled = false;
  $('rec-time').textContent = '00:00';
  setStatus('待機中', false);
  holdScreen(false);
  showNextCode();
}

function addMark() {
  if (!state.recording) return;
  state.marks.push(recorder.elapsed());
  renderMarks();
  if (navigator.vibrate) navigator.vibrate(15);
}
function renderMarks() {
  const strip = $('rec-strip');
  strip.querySelectorAll('.mk').forEach((m) => m.remove());
  const total = Math.max(1, recorder.elapsed());
  state.marks.forEach((s, i) => {
    const m = document.createElement('span');
    m.className = 'mk';
    m.style.left = 'calc(' + Math.min(96, (s / total) * 96).toFixed(2) + '% + 2px)';
    m.style.transform = 'rotate(' + [-8, 6, -4, 9, -6, 4][i % 6] + 'deg)';
    strip.appendChild(m);
  });
  $('rec-marks').textContent = 'グリースペンシルの印 ' + state.marks.length;
}

// REC: タップで待機、長押しで即録音
let recPress = 0;
$('key-rec').addEventListener('pointerdown', () => {
  if (state.recording) return;
  clearTimeout(recPress);
  recPress = setTimeout(() => { recPress = 0; startRec(); }, 600);
});
$('key-rec').addEventListener('pointerup', () => {
  if (!recPress) return;
  clearTimeout(recPress); recPress = 0;
  if (!state.recording) setArmed(!state.armed);
});
$('key-rec').addEventListener('pointerleave', () => { if (recPress) { clearTimeout(recPress); recPress = 0; } });
$('key-rec').addEventListener('contextmenu', (e) => e.preventDefault());

$('key-play').onclick = async () => {
  if (state.armed) return startRec();
  if (state.recording) return;
  if (player.playing()) { player.stop(); setStatus('待機中', false); return; }
  const [last] = await listTakes();
  if (!last) { toast('まだ録音がありません'); return; }
  await playTake(last);
  setStatus('再生中 ' + last.code, true);
  player.onEnd = () => setStatus('待機中', false);
};
$('key-stop').onclick = () => {
  if (state.recording) return stopRec();
  player.stop(); setArmed(false);
};
$('key-mark').onclick = addMark;

// 画面を離れたら、録音を止めて保存する(途中で音声が止まるのを防ぐ)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && state.recording) stopRec('画面を離れたので録音を止めて');
});

// メーターと時間の表示
function tick() {
  if (state.recording) {
    $('rec-time').textContent = fmtTime(recorder.elapsed());
    if (state.marks.length) renderMarks();
  }
  const db = 20 * Math.log10(state.level || 1e-6);
  const target = state.recording ? Math.max(-48, Math.min(42, -48 + ((db + 40) / 43) * 88)) : -48;
  state.needle += (target - state.needle) * 0.18;
  $('vu-needle').style.transform = 'rotate(' + state.needle.toFixed(1) + 'deg)';
  state.level *= 0.9;
  if (state.detail) updateDetailProgress();
  requestAnimationFrame(tick);
}
recorder.onLevel = (lv) => { state.level = Math.max(state.level, lv.rms * 1.4); };
recorder.onError = (e) => toast('保存係でエラー: ' + errText(e), 5000);

// ---------- 棚 ----------
const YELLOW = [
  { label: '#EDE6D6', stain: 0 }, { label: '#E7DAB4', stain: 0.15 },
  { label: '#DCC487', stain: 0.3 }, { label: '#C9A964', stain: 0.45 }
];
function yellowOf(take) { return YELLOW[Math.min(3, Math.floor((take.degrade || 0) / 30))]; }

function cassetteSvg(take, i) {
  const y = Object.assign({}, yellowOf(take));
  if (take.mode === 'phone' && !y.stain) y.label = '#CFE0EA'; // 留守電テープは青みのラベル
  const stripe = take.mode === 'phone' ? '#6C93B8' : '#E8913A';
  const s1x = 30 + (i * 37) % 90, s2x = 120 - (i * 23) % 60;
  return '<svg viewBox="0 0 169 104" aria-hidden="true">' +
    '<rect x="1" y="1" width="167" height="102" rx="8" fill="#2E2B27" stroke="#45413A" stroke-width="1.5"/>' +
    '<rect x="9" y="8" width="151" height="66" rx="4" fill="' + y.label + '"/>' +
    '<rect x="9" y="8" width="151" height="6" rx="3" fill="' + stripe + '"/>' +
    (y.stain ? '<circle cx="' + s1x + '" cy="34" r="9" fill="#9C7A3C" opacity="' + y.stain + '"/><circle cx="' + s2x + '" cy="38" r="6" fill="#9C7A3C" opacity="' + y.stain + '"/>' : '') +
    '<text x="16" y="31" font-size="11" font-weight="700" fill="#2A2825" font-family="ui-monospace,monospace">' + shortCode(take.code) + '</text>' +
    '<text x="153" y="31" font-size="10" fill="#4A4740" text-anchor="end">' + fmtLen(take.frames / take.sampleRate) + '</text>' +
    '<rect x="48" y="44" width="73" height="24" rx="5" fill="#151413"/>' +
    '<circle cx="66" cy="56" r="9" fill="#4A3A2C"/><circle cx="66" cy="56" r="4" fill="#EDEAE3"/>' +
    '<circle cx="103" cy="56" r="6" fill="#4A3A2C"/><circle cx="103" cy="56" r="4" fill="#EDEAE3"/>' +
    '<path d="M44 103 L54 86 L115 86 L125 103" fill="#26241F"/></svg>';
}
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

async function renderShelf() {
  const takes = (await listTakes()).filter((t) => t.status === 'done')
    .filter((t) => state.filter === 'all' || (state.filter === 'fresh' ? !t.worked : t.worked));
  const box = $('shelf');
  box.innerHTML = takes.map((t, i) =>
    '<button class="tapebtn" data-id="' + esc(t.id) + '">' + cassetteSvg(t, i) +
    '<span class="memo">' + esc(t.memo || '(メモなし)') + '</span>' +
    '<span class="meta">' + fmtStamp(t.createdAt) + (t.mode === 'phone' ? '・端末の色' : '') + (t.markers.length ? '・印 ' + t.markers.length : '') + '</span></button>'
  ).join('');
  $('shelf-empty').hidden = takes.length > 0;
  box.querySelectorAll('.tapebtn').forEach((b) => { b.onclick = () => openDetail(b.dataset.id); });
}
document.querySelectorAll('.fchip').forEach((c) => {
  c.onclick = () => {
    state.filter = c.dataset.f;
    document.querySelectorAll('.fchip').forEach((x) => x.classList.toggle('on', x === c));
    renderShelf();
  };
});

// ---------- 詳細と試聴 ----------
function waveSvg(take) {
  const p = take.peaks || [];
  const n = Math.max(1, p.length);
  let bars = '';
  for (let i = 0; i < p.length; i++) {
    const h = Math.max(1, (p[i] / 255) * 60);
    bars += '<rect x="' + i + '" y="' + (32 - h / 2).toFixed(1) + '" width="0.8" height="' + h.toFixed(1) + '" fill="#9A8064"/>';
  }
  const marks = (take.markers || []).map((f) => {
    const x = (f / Math.max(1, take.frames)) * n;
    return '<rect x="' + x.toFixed(1) + '" y="0" width="' + (n / 150).toFixed(2) + '" height="64" fill="#F2D04B"/>';
  }).join('');
  return '<svg viewBox="0 0 ' + n + ' 64" preserveAspectRatio="none" aria-hidden="true">' + bars + marks + '</svg>';
}

async function playTake(take) {
  const planes = await readTake(take.id, take.channels);
  await player.play(planes, take.sampleRate);
}

async function openDetail(id) {
  const take = await getTake(id);
  if (!take) return;
  state.detail = take;
  $('d-code').textContent = take.code;
  $('d-meta').textContent = fmtStamp(take.createdAt) + '・' + fmtLen(take.frames / take.sampleRate) + '・' +
    (take.mode === 'phone' ? '端末の色' : '素材') + '・' + (take.channels === 2 ? 'ステレオ' : 'モノ') + '・印 ' + take.markers.length +
    (take.recovered ? '・復元' : '');
  $('d-wave').innerHTML = waveSvg(take);
  $('d-memo').value = take.memo || '';
  $('d-prog').style.width = '0';
  $('d-play').textContent = '試聴';
  $('detail').showModal();
}
function updateDetailProgress() {
  const t = state.detail;
  if (!t || !player.playing()) return;
  $('d-prog').style.width = Math.min(100, (player.position() / (t.frames / t.sampleRate)) * 100) + '%';
}
$('d-play').onclick = async () => {
  const t = state.detail;
  if (!t) return;
  if (player.playing()) { player.stop(); $('d-play').textContent = '試聴'; return; }
  try {
    await playTake(t);
    $('d-play').textContent = '止める';
    player.onEnd = () => { $('d-play').textContent = '試聴'; $('d-prog').style.width = '100%'; };
  } catch (e) { toast('再生できません: ' + errText(e)); }
};
let memoTimer = 0;
$('d-memo').addEventListener('input', () => {
  clearTimeout(memoTimer);
  memoTimer = setTimeout(saveMemo, 500);
});
async function saveMemo() {
  const t = state.detail;
  if (!t) return;
  const memo = $('d-memo').value.trim();
  if (memo === (t.memo || '')) return;
  t.memo = memo;
  const cur = await getTake(t.id);
  if (cur) { cur.memo = memo; await putTake(cur); }
}
$('d-del').onclick = async () => {
  const t = state.detail;
  if (!t) return;
  if (!confirm(t.code + ' を消しますか?元に戻せません。')) return;
  player.stop();
  try {
    await deleteTakeFile(t.id);
    await deleteTake(t.id);
    state.detail = null;
    $('detail').close();
    toast(t.code + ' を消しました');
    renderShelf(); showNextCode();
  } catch (e) { toast('消せませんでした: ' + errText(e)); }
};
$('detail').addEventListener('close', async () => {
  clearTimeout(memoTimer);
  await saveMemo();
  player.stop();
  state.detail = null;
  renderShelf();
});

// ---------- 途中で止まった録音の復元と、迷子ファイルの掃除 ----------
function peaksOf(planes, sampleRate) {
  const step = Math.round(sampleRate / 10);
  const out = [];
  for (let i = 0; i < planes[0].length; i += step) {
    let a = 0;
    const end = Math.min(planes[0].length, i + step);
    for (const p of planes) for (let k = i; k < end; k++) { const m = p[k] < 0 ? -p[k] : p[k]; if (m > a) a = m; }
    out.push(Math.min(255, Math.round(a * 255)));
  }
  return out;
}
async function recoverTake(take) {
  const size = await takeFileSize(take.id);
  take.frames = size > 0 ? Math.floor(size / 4 / take.channels) : 0;
  take.peaks = take.frames > 0 ? peaksOf(await readTake(take.id, take.channels), take.sampleRate) : [];
  take.recovered = true;
}
async function restoreOne(id) {
  const t = await getTake(id);
  if (!t || t.status !== 'recording') return false; // すでに保存済み
  await recoverTake(t);
  if (t.frames > 0) { t.status = 'done'; await putTake(t); return true; }
  await deleteTake(t.id); await deleteTakeFile(t.id);
  return false;
}
async function housekeeping() {
  const takes = await listTakes();
  const pending = takes.filter((t) => t.status === 'recording');
  let restored = 0;
  for (const t of pending) {
    if (navigator.locks) {
      // 録音していた画面が閉じ終わる(鍵が外れる)のを待ってから復元する。待つ間も画面は使える
      navigator.locks.request('rec-' + t.id, () => restoreOne(t.id)).then((ok) => {
        if (ok) { toast('途中で止まった録音を復元しました ' + t.code, 4000); renderShelf(); }
      }).catch(() => {});
    } else if (await restoreOne(t.id)) restored++;
  }
  // 迷子ファイル(情報のない録音データ)を掃除。録音途中のものは残す
  const known = new Set(takes.map((t) => t.id + '.f32'));
  for (const name of await listTakeFiles()) {
    if (!known.has(name)) await deleteTakeFile(name.replace(/\.f32$/, ''));
  }
  if (restored) toast('途中で止まった録音を ' + restored + ' 本復元しました', 4000);
}

// ---------- 起動 ----------
$('ver').textContent = VERSION;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
housekeeping().catch((e) => toast('起動時の点検に失敗: ' + errText(e))).finally(showNextCode);
requestAnimationFrame(tick);

// 自動テスト用
window.__field = { state, recorder, player, listTakes, getTake, VERSION };
