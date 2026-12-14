// FIELD(素材アプリ)ステップ1: 録る → 保存 → カセット棚 → 試聴
import { Recorder, Player, primeCtx } from './lib/audio.js';
const CANCELLED = '__cancelled__';
import { putTake, getTake, listTakes, deleteTake, putPeaks, getPeaks } from './lib/db.js';
import { getTakeFile, peaksFromFile, deleteTakeFile, listTakeFiles } from './lib/store.js';
import { nextCode, shortCode, fmtTime, fmtLen, fmtStamp } from './lib/names.js';

export const VERSION = 'field-0.2.1';
const $ = (id) => document.getElementById(id);

const recorder = new Recorder();
const player = new Player();
// phase: idle → starting → recording → stopping → idle(録音の流れは必ずこの順に1本だけ)
const S = { phase: 'idle', session: null, mode: 'mat', armed: false, level: 0, needle: -48, filter: 'all', detail: null, persisted: null };

// ---------- 小物 ----------
let toastTimer = 0;
function toast(msg, ms = 2800) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function errText(e) { return (e && e.message) || String(e || '不明なエラー'); }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// 画面を消さない(欲しい状態をフラグで持ち、取り合いを防ぐ)
let wakeWant = false, wakeLock = null, wakeBusy = false;
async function holdScreen(on) {
  wakeWant = on;
  if (wakeBusy || !('wakeLock' in navigator)) return;
  wakeBusy = true;
  try {
    while (wakeWant !== !!wakeLock) {
      if (wakeWant) {
        const l = await navigator.wakeLock.request('screen');
        l.addEventListener('release', () => { if (wakeLock === l) wakeLock = null; });
        wakeLock = l;
      } else { const l = wakeLock; wakeLock = null; await l.release(); }
    }
  } catch (e) { /* 取れなくても録音は続ける */ } finally { wakeBusy = false; }
}

// 録音の鍵(別の画面が録音中のファイルに触らないように)。取れるまで待ち、外す関数を返す
function acquireLock(name) {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((ok, ng) => {
    navigator.locks.request(name, () => new Promise((release) => ok(release))).catch(ng);
  });
}

// ---------- 画面の切り替え ----------
function go(name) {
  document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.dataset.screen !== name; });
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.go === name;
    t.classList.toggle('on', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  if (name === 'shelf') renderShelf();
}
document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => go(t.dataset.go); });

// ---------- 録る ----------
const MODE_VIEW = {
  mat: { label: '#EDE6D6', stripe: '#E8913A', name: '素材 · ノーマルテープ(音声処理なし)' },
  phone: { label: '#CFE0EA', stripe: '#6C93B8', name: '端末の色 · 留守電テープ(スマホの処理あり)' }
};
function setMode(mode) {
  if (S.phase !== 'idle') return;
  S.mode = mode;
  const v = MODE_VIEW[mode];
  $('rec-label').setAttribute('fill', v.label);
  $('rec-stripe').setAttribute('fill', v.stripe);
  $('rec-tapename').textContent = v.name;
  for (const m of ['mat', 'phone']) {
    $('mode-' + m).classList.toggle('on', mode === m);
    $('mode-' + m).setAttribute('aria-pressed', String(mode === m));
  }
}
$('mode-mat').onclick = () => setMode('mat');
$('mode-phone').onclick = () => setMode('phone');

async function showNextCode() {
  if (S.phase !== 'idle') return;
  try {
    const takes = await listTakes();
    if (S.phase === 'idle') $('rec-code').textContent = nextCode(takes.map((t) => t.code), new Date());
  } catch (e) { /* 表示だけなので無視 */ }
}

function setArmed(on) {
  S.armed = on;
  $('key-rec').classList.toggle('armed', on);
  $('key-rec').setAttribute('aria-pressed', String(on));
  if (S.phase === 'idle') setStatus(on ? 'PLAY を押すと録音開始' : '待機中', false);
}
function setStatus(text, live) {
  const s = $('rec-status');
  s.textContent = text; s.classList.toggle('on', !!live);
}
function setRecUi(on) {
  $('key-rec').classList.toggle('live', on);
  $('rec-cassette').classList.toggle('spin', on);
  $('mode-mat').disabled = $('mode-phone').disabled = on;
  if (!on) { $('rec-time').textContent = '00:00'; $('rec-input').textContent = '入力:—'; }
}

async function startRec() {
  if (S.phase !== 'idle') return;
  S.phase = 'starting';
  const sess = { cancel: false, note: '', marks: [], take: null, release: null };
  S.session = sess;
  stopPlay();
  setArmed(false);
  setStatus('準備中…', true);
  setRecUi(true);
  kick();
  try {
    if (S.persisted === null && navigator.storage && navigator.storage.persist) {
      S.persisted = await navigator.storage.persist().catch(() => false);
      $('persist').textContent = '保存の保護: ' + (S.persisted ? '有効' : '無効(ホーム画面から開くと有効になりやすい)');
    }
    const takes = await listTakes();
    const now = Date.now();
    const id = 'fr' + now;
    const code = nextCode(takes.map((t) => t.code), new Date(now));
    sess.release = await acquireLock('rec-' + id);
    // 先に情報を書く(データのあるファイルには必ず情報がある状態にする)
    const take = {
      id, code, createdAt: now, mode: S.mode, sampleRate: 48000, channels: 1,
      frames: 0, markers: [], memo: '', status: 'recording', degrade: 0, worked: false
    };
    await putTake(take);
    sess.take = take;
    $('rec-code').textContent = code;
    const info = await recorder.start({ id, mode: S.mode }, {
      onError: (e) => { toast('書き込みでエラー: ' + errText(e), 5000); stopRec(); },
      onEnded: () => stopRec('マイクが使えなくなったので'),
      onMute: (m) => setStatus(m ? '入力が途切れています(ほかのアプリがマイクを使用中?)' : '録音中', true)
    });
    Object.assign(take, { sampleRate: info.sampleRate, channels: info.channels, deviceLabel: info.deviceLabel, processingOff: info.processingOff });
    await putTake(take);
    $('rec-input').textContent = '入力:' + (S.mode === 'mat' ? (info.processingOff ? '処理オフ' : '処理が残る可能性') : '処理あり') + ' · ' + (info.channels === 2 ? 'ステレオ' : 'モノ');
    if (sess.cancel || document.visibilityState === 'hidden') throw new Error(CANCELLED);
    S.phase = 'recording';
    holdScreen(true);
    setStatus('録音中', true);
    renderMarks();
  } catch (e) {
    if (recorder.active) await recorder.stop().catch(() => {});
    if (sess.take) { await deleteTake(sess.take.id).catch(() => {}); await deleteTakeFile(sess.take.id).catch(() => {}); }
    if (sess.release) sess.release();
    S.session = null; S.phase = 'idle';
    setRecUi(false);
    setStatus('待機中', false);
    holdScreen(false);
    showNextCode();
    if (e && e.message === CANCELLED) toast(sess.note ? sess.note + ' 録音を取り消しました' : '録音を取り消しました');
    else toast(e && e.name === 'NotAllowedError' ? 'マイクの使用が許可されていません' : '録音を始められません: ' + errText(e), 4000);
    afterIdle();
  }
}

async function stopRec(note) {
  if (S.phase === 'starting') { S.session.cancel = true; S.session.note = note || ''; setStatus('開始を取り消しています…', true); return; }
  if (S.phase !== 'recording') return;
  S.phase = 'stopping';
  const sess = S.session;
  const take = sess.take;
  setStatus('保存中…', true);
  let res = null;
  try { res = await recorder.stop(); } catch (e) { res = null; }
  try {
    // 保存係の返事と、実際のファイルの長さの大きい方を信じる
    const file = await getTakeFile(take.id);
    const fileFrames = file ? Math.floor(file.size / 4 / take.channels) : 0;
    let peaks;
    if (res && res.frames >= fileFrames) { take.frames = res.frames; peaks = res.peaks; }
    else { take.frames = fileFrames; peaks = file ? await peaksFromFile(file, take.channels, take.sampleRate).catch(() => []) : []; take.recovered = true; }
    take.markers = sess.marks.map((s) => Math.min(take.frames, Math.round(s * take.sampleRate)));
    take.status = 'done';
    const cur = await getTake(take.id);
    if (take.frames > 0) {
      if (!cur || cur.status !== 'done' || cur.frames < take.frames) {
        await putPeaks(take.id, peaks);
        await putTake(take);
      } else if (!cur.markers.length && take.markers.length) {
        cur.markers = take.markers; await putTake(cur);
      }
      toast((note ? note + ' ' : '') + '保存しました ' + take.code + '(' + fmtLen(take.frames / take.sampleRate) + ')');
    } else {
      await deleteTake(take.id); await deleteTakeFile(take.id);
      toast('音が録れていなかったので、カセットを作りませんでした');
    }
  } catch (e) {
    toast('保存に失敗しました: ' + errText(e) + '(次に開いたときに復元を試みます)', 5000);
  } finally {
    if (sess.release) sess.release();
    S.session = null; S.phase = 'idle';
    setRecUi(false);
    setStatus('待機中', false);
    holdScreen(false);
    showNextCode();
    afterIdle();
  }
}

// 録音が終わった後にだけ行うこと(更新による再読み込みなど)
let reloadAfterRec = false;
function afterIdle() {
  if (reloadAfterRec && S.phase === 'idle') location.reload();
}

// 印は打つたびにデータベースにも書く(落ちても復元で残る)。書き込みは少しまとめる
let markSaveTimer = 0;
function addMark() {
  if (S.phase !== 'recording') return;
  const sess = S.session;
  sess.marks.push(recorder.elapsed());
  renderMarks();
  if (navigator.vibrate) navigator.vibrate(15);
  clearTimeout(markSaveTimer);
  markSaveTimer = setTimeout(() => {
    if (S.session !== sess || S.phase !== 'recording') return;
    sess.take.markers = sess.marks.map((x) => Math.round(x * sess.take.sampleRate));
    putTake(sess.take).catch(() => {});
  }, 400);
}
function renderMarks() {
  const strip = $('rec-strip');
  strip.querySelectorAll('.mk').forEach((m) => m.remove());
  const marks = S.session ? S.session.marks : [];
  const total = Math.max(1, recorder.elapsed());
  marks.forEach((s, i) => {
    const m = document.createElement('span');
    m.className = 'mk';
    m.style.left = 'calc(' + Math.min(96, (s / total) * 96).toFixed(2) + '% + 2px)';
    m.style.transform = 'rotate(' + [-8, 6, -4, 9, -6, 4][i % 6] + 'deg)';
    strip.appendChild(m);
  });
  $('rec-marks').textContent = 'グリースペンシルの印 ' + marks.length;
}

// REC: タップ(クリック)で待機、長押しで即録音。キーボードや読み上げ機能のクリックでも待機できる
const recKey = $('key-rec');
let pressTimer = 0, skipClick = false;
recKey.addEventListener('pointerdown', (e) => {
  primeCtx();
  skipClick = false;
  if (S.phase !== 'idle') return;
  try { recKey.setPointerCapture(e.pointerId); } catch (x) { /* 非対応 */ }
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => { pressTimer = 0; skipClick = true; startRec(); }, 600);
});
const cancelPress = () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = 0; } };
recKey.addEventListener('pointerup', cancelPress);
recKey.addEventListener('pointercancel', () => { cancelPress(); skipClick = true; });
recKey.addEventListener('click', (e) => {
  if (skipClick && e.detail !== 0) { skipClick = false; return; }
  skipClick = false;
  if (S.phase === 'idle') setArmed(!S.armed);
});
recKey.addEventListener('contextmenu', (e) => e.preventDefault());

$('key-play').onclick = async () => {
  if (S.armed) { primeCtx(); return startRec(); }
  if (S.phase !== 'idle') return;
  if (player.playing()) { stopPlay(); setStatus('待機中', false); return; }
  const last = (await listTakes()).find((t) => t.status === 'done');
  if (!last) { toast('まだ録音がありません'); return; }
  const ok = await playTake(last, () => setStatus('待機中', false));
  if (ok) setStatus('再生中 ' + last.code, true);
};
$('key-stop').onclick = () => {
  if (S.phase === 'recording' || S.phase === 'starting') return stopRec();
  stopPlay(); setArmed(false);
};
$('key-mark').onclick = addMark;

// 画面を離れたら、録音を止めて保存する(画面の裏で録音が止まって途切れるのを防ぐ)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') stopRec('画面を離れたので録音を止めて');
  else if (wakeWant) holdScreen(true);
});

// メーターと時間の表示(必要なときだけ動かす)
const needle = $('vu-needle');
let ticking = false, lastSlow = 0;
function kick() { if (!ticking) { ticking = true; requestAnimationFrame(tick); } }
function tick(now) {
  const rec = S.phase === 'recording';
  if (now - lastSlow > 250) {
    lastSlow = now;
    if (rec) { $('rec-time').textContent = fmtTime(recorder.elapsed()); if (S.session.marks.length) renderMarks(); }
    if (S.detail && player.playing()) $('d-prog').style.width = Math.min(100, (player.position() / (S.detail.frames / S.detail.sampleRate)) * 100) + '%';
  }
  const db = 20 * Math.log10(S.level || 1e-6);
  const target = rec ? Math.max(-48, Math.min(42, -48 + ((db + 40) / 43) * 88)) : -48;
  S.needle += (target - S.needle) * 0.18;
  needle.style.transform = 'rotate(' + S.needle.toFixed(1) + 'deg)';
  S.level *= 0.9;
  if (S.phase !== 'idle' || player.playing() || S.needle > -47.6) requestAnimationFrame(tick);
  else ticking = false;
}
recorder.onLevel = (lv) => { S.level = Math.max(S.level, lv.rms * 1.4); };

// ---------- 棚 ----------
const YELLOW = [
  { label: '#EDE6D6', stain: 0 }, { label: '#E7DAB4', stain: 0.15 },
  { label: '#DCC487', stain: 0.3 }, { label: '#C9A964', stain: 0.45 }
];
function cassetteSvg(take, i) {
  const y = Object.assign({}, YELLOW[Math.min(3, Math.floor((take.degrade || 0) / 30))]);
  if (take.mode === 'phone' && !y.stain) y.label = '#CFE0EA'; // 留守電テープは青みのラベル
  const stripe = take.mode === 'phone' ? '#6C93B8' : '#E8913A';
  const s1x = 30 + (i * 37) % 90, s2x = 120 - (i * 23) % 60;
  return '<svg viewBox="0 0 169 104" aria-hidden="true">' +
    '<rect x="1" y="1" width="167" height="102" rx="8" fill="#2E2B27" stroke="#45413A" stroke-width="1.5"/>' +
    '<rect x="9" y="8" width="151" height="66" rx="4" fill="' + y.label + '"/>' +
    '<rect x="9" y="8" width="151" height="6" rx="3" fill="' + stripe + '"/>' +
    (y.stain ? '<circle cx="' + s1x + '" cy="34" r="9" fill="#9C7A3C" opacity="' + y.stain + '"/><circle cx="' + s2x + '" cy="38" r="6" fill="#9C7A3C" opacity="' + y.stain + '"/>' : '') +
    '<text x="16" y="31" font-size="11" font-weight="700" fill="#2A2825" font-family="ui-monospace,monospace">' + esc(shortCode(take.code)) + '</text>' +
    '<text x="153" y="31" font-size="10" fill="#4A4740" text-anchor="end">' + fmtLen(take.frames / take.sampleRate) + '</text>' +
    '<rect x="48" y="44" width="73" height="24" rx="5" fill="#151413"/>' +
    '<circle cx="66" cy="56" r="9" fill="#4A3A2C"/><circle cx="66" cy="56" r="4" fill="#EDEAE3"/>' +
    '<circle cx="103" cy="56" r="6" fill="#4A3A2C"/><circle cx="103" cy="56" r="4" fill="#EDEAE3"/>' +
    '<path d="M44 103 L54 86 L115 86 L125 103" fill="#26241F"/></svg>';
}

let shelfSeq = 0;
async function renderShelf() {
  const my = ++shelfSeq;
  const takes = (await listTakes()).filter((t) => t.status === 'done')
    .filter((t) => S.filter === 'all' || (S.filter === 'fresh' ? !t.worked : t.worked));
  if (my !== shelfSeq) return; // 新しい描画が始まっていたら捨てる
  const box = $('shelf');
  box.innerHTML = takes.map((t, i) =>
    '<button class="tapebtn" data-id="' + esc(t.id) + '" aria-label="' + esc(t.code + ' ' + (t.memo || 'メモなし')) + '">' + cassetteSvg(t, i) +
    '<span class="memo">' + esc(t.memo || '(メモなし)') + '</span>' +
    '<span class="meta">' + fmtStamp(t.createdAt) + (t.mode === 'phone' ? '・端末の色' : '') + (t.markers.length ? '・印 ' + t.markers.length : '') + (t.recovered ? '・復元' : '') + '</span></button>'
  ).join('');
  $('shelf-empty').hidden = takes.length > 0;
  box.querySelectorAll('.tapebtn').forEach((b) => { b.onclick = () => openDetail(b.dataset.id); });
}
document.querySelectorAll('.fchip').forEach((c) => {
  c.onclick = () => {
    S.filter = c.dataset.f;
    document.querySelectorAll('.fchip').forEach((x) => { x.classList.toggle('on', x === c); x.setAttribute('aria-pressed', String(x === c)); });
    renderShelf();
  };
});

// ---------- 詳細と試聴 ----------
// 波形は 400 列に間引いて 1 本の線で描く(長い録音でも軽い)
function waveSvg(take, peaks) {
  const cols = 400;
  const n = peaks.length;
  let d = '';
  if (n) {
    for (let x = 0; x < cols; x++) {
      const a = Math.floor((x / cols) * n), b = Math.max(a + 1, Math.floor(((x + 1) / cols) * n));
      let m = 0;
      for (let i = a; i < b && i < n; i++) if (peaks[i] > m) m = peaks[i];
      const h = Math.max(0.5, (m / 255) * 30);
      d += 'M' + x + ' ' + (32 - h).toFixed(1) + 'V' + (32 + h).toFixed(1);
    }
  }
  const marks = (take.markers || []).map((f) => '<rect x="' + ((f / Math.max(1, take.frames)) * cols).toFixed(1) + '" y="0" width="2.5" height="64" fill="#F2D04B"/>').join('');
  return '<svg viewBox="0 0 ' + cols + ' 64" preserveAspectRatio="none" aria-hidden="true"><path d="' + d + '" stroke="#9A8064" stroke-width="1"/>' + marks + '</svg>';
}

let playToken = 0;
async function playTake(take, onEnd) {
  const my = ++playToken;
  try {
    const file = await getTakeFile(take.id);
    if (!file) throw new Error('録音データが見つかりません');
    if (my !== playToken) return false;
    player.onEnd = onEnd;
    await player.playFile(file, take);
    if (my !== playToken) { player.stop(); return false; }
    kick();
    return true;
  } catch (e) {
    if (my === playToken) toast('再生できません: ' + errText(e));
    return false;
  }
}
function stopPlay() {
  playToken++; player.stop();
  if (S.phase === 'idle' && $('rec-status').textContent.startsWith('再生中')) setStatus(S.armed ? 'PLAY を押すと録音開始' : '待機中', false);
}

async function openDetail(id) {
  const take = await getTake(id);
  if (!take) return;
  S.detail = take;
  $('d-code').textContent = take.code;
  $('d-meta').textContent = fmtStamp(take.createdAt) + '・' + fmtLen(take.frames / take.sampleRate) + '・' +
    (take.mode === 'phone' ? '端末の色' : '素材') + '・' + (take.channels === 2 ? 'ステレオ' : 'モノ') + '・印 ' + take.markers.length +
    (take.recovered ? '・復元' : '');
  $('d-wave').innerHTML = waveSvg(take, await getPeaks(id));
  $('d-memo').value = take.memo || '';
  $('d-prog').style.width = '0';
  $('d-play').textContent = '試聴';
  if (!$('detail').open) $('detail').showModal();
}
$('d-play').onclick = async () => {
  const t = S.detail;
  if (!t) return;
  if (S.phase !== 'idle') { toast('録音中は試聴できません(音が録り込まれるため)'); return; }
  if (player.playing()) { stopPlay(); $('d-play').textContent = '試聴'; return; }
  $('d-play').textContent = '止める';
  const ok = await playTake(t, () => { $('d-play').textContent = '試聴'; $('d-prog').style.width = '100%'; });
  if (!ok && S.detail === t) $('d-play').textContent = '試聴';
};
$('d-memo').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.target.blur(); } });
let memoTimer = 0;
$('d-memo').addEventListener('input', () => { clearTimeout(memoTimer); memoTimer = setTimeout(saveMemo, 500); });
async function saveMemo() {
  const t = S.detail;
  if (!t) return;
  const memo = $('d-memo').value.trim();
  if (memo === (t.memo || '')) return;
  t.memo = memo;
  try {
    const cur = await getTake(t.id);
    if (cur) { cur.memo = memo; await putTake(cur); }
  } catch (e) { toast('メモを保存できません: ' + errText(e)); }
}
$('d-del').onclick = async () => {
  const t = S.detail;
  if (!t) return;
  if (!confirm(t.code + ' を消しますか?元に戻せません。')) return;
  stopPlay();
  try {
    await deleteTake(t.id);     // 情報を先に消す(ファイルが残っても次の掃除で片付く)
    await deleteTakeFile(t.id);
    S.detail = null;
    $('detail').close();
    toast(t.code + ' を消しました');
    showNextCode();
  } catch (e) { toast('消せませんでした: ' + errText(e)); }
};
$('detail').addEventListener('close', async () => {
  clearTimeout(memoTimer);
  await saveMemo();
  stopPlay();
  S.detail = null;
  renderShelf();
});

// ---------- 途中で止まった録音の復元と、迷子ファイルの掃除 ----------
async function restoreOne(id) {
  const t = await getTake(id);
  if (!t || t.status !== 'recording') return false; // すでに保存済み
  const file = await getTakeFile(id);
  t.frames = file ? Math.floor(file.size / 4 / t.channels) : 0;
  if (t.frames > 0) {
    const peaks = await peaksFromFile(file, t.channels, t.sampleRate).catch(() => []);
    t.status = 'done'; t.recovered = true;
    await putPeaks(id, peaks);
    await putTake(t);
    return true;
  }
  await deleteTake(id); await deleteTakeFile(id);
  return false;
}
async function housekeeping() {
  const takes = await listTakes();
  for (const t of takes.filter((x) => x.status === 'recording')) {
    // 録音していた画面が閉じ終わる(鍵が外れる)のを待ってから復元する。待つ間も画面は使える
    const work = navigator.locks ? navigator.locks.request('rec-' + t.id, () => restoreOne(t.id)) : restoreOne(t.id);
    work.then((ok) => { if (ok) { toast('途中で止まった録音を復元しました ' + t.code, 4000); renderShelf(); } })
      .catch((e) => toast('録音 ' + t.code + ' を復元できません: ' + errText(e), 5000));
  }
  // 迷子ファイル(情報のない録音データ)。中身があれば消さずに復元し、空のものだけ消す。
  // 消す前に情報を確かめ直し、録音の鍵が空いているときだけ触る
  const known = new Set(takes.map((t) => t.id + '.f32'));
  for (const name of await listTakeFiles()) {
    if (known.has(name) || !name.endsWith('.f32')) continue;
    const id = name.slice(0, -4);
    const handle = async (lock) => {
      if (navigator.locks && !lock) return; // 鍵が使用中 = 録音中
      if (await getTake(id)) return;
      const file = await getTakeFile(id);
      if (!file) return;
      if (file.size === 0) { await deleteTakeFile(id); return; }
      const t = {
        id, code: nextCode((await listTakes()).map((x) => x.code), new Date(file.lastModified || Date.now())),
        createdAt: file.lastModified || Date.now(), mode: 'mat', sampleRate: 48000, channels: 1,
        frames: Math.floor(file.size / 4), markers: [], memo: '復元(形式は推定)', status: 'done', degrade: 0, worked: false, recovered: true
      };
      await putPeaks(id, await peaksFromFile(file, 1, 48000).catch(() => []));
      await putTake(t);
      toast('情報の失われた録音を復元しました ' + t.code, 4000);
    };
    try {
      if (navigator.locks) await navigator.locks.request('rec-' + id, { ifAvailable: true }, handle);
      else await handle(true);
    } catch (e) { /* 次回また試す */ }
  }
}

// ---------- 更新の知らせ(録音中は入れ替えない) ----------
let updating = false;
function watchUpdates(reg) {
  const offer = (w) => {
    const btn = $('update');
    btn.hidden = false;
    btn.onclick = async () => {
      if (S.phase !== 'idle') { toast('録音が終わってから更新してください'); return; }
      if (navigator.locks && navigator.locks.query) {
        const q = await navigator.locks.query();
        if ((q.held || []).some((l) => l.name.startsWith('rec-'))) { toast('別の画面で録音中です。終わってから更新してください'); return; }
      }
      updating = true;
      w.postMessage('skip');
    };
    toast('新しい版があります。棚の下の「更新」を押してください', 4000);
  };
  if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    if (!w) return;
    w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w); });
  });
  // 初回のインストール時は再読み込みしない。入れ替えのときだけ読み直す
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController && !updating) return;
    if (S.phase === 'idle') location.reload();
    else reloadAfterRec = true; // 録音中の画面は、録音が終わってから読み直す
  });
}

// ---------- 起動 ----------
$('ver').textContent = VERSION;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').then(watchUpdates).catch(() => {});
if (navigator.storage && navigator.storage.persisted) {
  navigator.storage.persisted().then((p) => { S.persisted = p ? true : null; $('persist').textContent = '保存の保護: ' + (p ? '有効' : '最初の録音で確認します'); }).catch(() => {});
}
housekeeping().catch((e) => toast('起動時の点検に失敗: ' + errText(e))).finally(showNextCode);
kick();

// 自動テスト用
window.__field = { S, recorder, player, listTakes, getTake, getPeaks, VERSION };
