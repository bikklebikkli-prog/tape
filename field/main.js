// FIELD(素材アプリ)ステップ1: 録る → 保存 → カセット棚 → 試聴
import { Recorder, Player, primeCtx } from './lib/audio.js';
const CANCELLED = '__cancelled__';
import { putTake, getTake, listTakes, deleteTake, putPeaks, getPeaks } from './lib/db.js';
import { getTakeFile, peaksFromFile, deleteTakeFile, listTakeFiles, deleteFileNamed } from './lib/store.js';
import { nextCode, shortCode, fmtTime, fmtLen, fmtStamp } from './lib/names.js';
import { initEdit, openEdit, editTick, leaveEdit, editState, renderJob, cancelPreview } from './edit.js';
import { initDub, openDub, dubState, resolveDest, fileName } from './dub.js';

export const VERSION = 'field-0.7.5';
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
const wakeWhy = new Set();
async function holdScreen(on, why = 'rec') {
  if (on) wakeWhy.add(why); else wakeWhy.delete(why);
  wakeWant = wakeWhy.size > 0;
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
let screen = 'rec';
function go(name) {
  // いじる画面を離れるときは保存を待ってから棚を描く(メモや印が棚に出るように)
  const saved = screen === 'edit' && name !== 'edit' ? leaveEdit() : null;
  screen = name;
  const tabOf = name === 'edit' ? 'shelf' : name; // 切る・いじる画面は「いじる」タブの中
  document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.dataset.screen !== name; });
  window.scrollTo(0, 0);
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.go === tabOf;
    t.classList.toggle('on', on);
    if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
  });
  if (name === 'shelf') { if (saved) saved.then(renderShelf, renderShelf); else renderShelf(); }
  if (name === 'dub') { const open = () => openDub().catch((e) => toast('一覧を読めません: ' + errText(e))); if (saved) saved.then(open, open); else open(); }
}
document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => go(t.dataset.go); });

// ---------- 録る ----------
const MODE_VIEW = {
  mat: { label: '#EDE6D6', stripe: '#E8913A', name: '素材 · ノーマルテープ' },
  phone: { label: '#CFE0EA', stripe: '#6C93B8', name: '端末の色 · 留守電テープ' }
};
function setMode(mode) {
  if (S.phase !== 'idle') return;
  S.mode = mode;
  const v = MODE_VIEW[mode];
  $('rec-label').setAttribute('fill', v.label);
  $('rec-stripe').setAttribute('fill', v.stripe);
  $('rec-tapename').textContent = v.name;
  $('rec-mode').textContent = mode === 'mat' ? '素材' : '端末の色';
  if (S.phase === 'idle') idleFormat();
  for (const m of ['mat', 'phone']) {
    $('mode-' + m).classList.toggle('on', mode === m);
    $('mode-' + m).setAttribute('aria-pressed', String(mode === m));
  }
}
$('mode-mat').onclick = () => { if (!S.hold) setMode('mat'); };
$('mode-phone').onclick = () => { if (!S.hold) setMode('phone'); };
// 液晶: 形式の行(録音前は見込み)
// 番号は液晶とカセットのラベルの両方に
function setCode(c) { $('rec-code').textContent = c; $('rec-code2').textContent = c; }
function idleFormat() { $('rec-input').textContent = (S.lastRate ? S.lastRate / 1000 : 48) + 'kHz · 32bit float · ' + (S.mode === 'mat' ? '処理オフで録る' : '処理ありで録る'); }
// 液晶: 残り時間(空き容量から。目安)
async function showRemain(ch = 1, sr = S.lastRate || 48000) {
  try {
    const e = await navigator.storage.estimate();
    const free = Math.max(0, (e.quota || 0) - (e.usage || 0)), s = Math.floor(free / (sr * ch * 4));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    $('rec-remain').textContent = '残 ' + h + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0');
  } catch (err) { $('rec-remain').textContent = '残 —'; }
}
// HOLD: キーを効かなくする(ポケットの中で誤って押さないように)
$('key-hold').onclick = () => {
  S.hold = !S.hold;
  $('key-hold').setAttribute('aria-pressed', String(S.hold));
  $('rec-holdtag').hidden = !S.hold;
  $('rec-body').classList.toggle('held', S.hold);
  if (navigator.vibrate) navigator.vibrate(15);
};

async function showNextCode() {
  if (S.phase !== 'idle') return;
  try {
    const takes = await listTakes();
    if (S.phase === 'idle') setCode(nextCode(takes.map((t) => t.code), new Date()));
  } catch (e) { /* 表示だけなので無視 */ }
}

function setArmed(on) {
  S.armed = on;
  $('rec-led').classList.toggle('armed', on && S.phase === 'idle');
  $('key-rec').classList.toggle('armed', on);
  $('key-rec').setAttribute('aria-pressed', String(on));
  if (S.phase === 'idle') setStatus(on ? 'PLAY を押すと録音開始' : '待機中', false);
}
function setStatus(text, live) {
  const s = $('rec-status');
  s.textContent = (live ? (text.startsWith('再生') ? '▶ ' : '● ') : (S.armed ? '‖ ' : '■ ')) + text; s.classList.toggle('on', !!live);
  $('rec-lcd').classList.toggle('lit', !!live);
}
function setRecUi(on) {
  $('key-rec').classList.toggle('live', on);
  $('rec-led').classList.toggle('live', on); $('rec-led').classList.remove('armed');
  if (on) { S.clip = [false, false]; S.pk = [0, 0]; S.hold2 = [0, 0, 0, 0]; $('clip-l').classList.remove('on'); $('clip-r').classList.remove('on'); }
  $('rec-cassette').classList.toggle('spin', on);
  $('mode-mat').disabled = $('mode-phone').disabled = on;
  if (!on) { $('rec-time').textContent = '00:00'; idleFormat(); showRemain(); $('clip-l').classList.remove('on'); $('clip-r').classList.remove('on'); for (const id of ['m-l', 'm-r']) $(id).style.width = '0%'; for (const id of ['mh-l', 'mh-r']) $(id).style.opacity = 0; }
}

async function startRec() {
  if (S.phase !== 'idle') return;
  if (dubState.running) { toast('ダビング中は録音できません(終わるか、やめるを押してから)'); return; }
  cancelPreview(); // 加工の試聴の計算を止めて、録音に力を回す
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
    setCode(code);
    const info = await recorder.start({ id, mode: S.mode }, {
      onError: (e) => { toast('書き込みでエラー: ' + errText(e), 5000); stopRec(); },
      onEnded: () => stopRec('マイクが使えなくなったので'),
      onMute: (m) => setStatus(m ? '入力が途切れています(ほかのアプリがマイクを使用中?)' : '録音中', true)
    });
    Object.assign(take, { sampleRate: info.sampleRate, channels: info.channels, deviceLabel: info.deviceLabel, processingOff: info.processingOff });
    await putTake(take);
    S.lastRate = info.sampleRate;
    $('rec-input').textContent = (info.sampleRate / 1000) + 'kHz · 32bit float · ' + (info.channels === 2 ? 'ST' : 'MONO') + ' · ' + (S.mode === 'mat' ? (info.processingOff ? '処理オフ' : '処理が残る可能性') : '処理あり');
    showRemain(info.channels, info.sampleRate);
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
  if (S.hold) return;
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
  if (S.hold) { holdToast(); return; }
  if (S.phase === 'idle') setArmed(!S.armed);
});
function holdToast() { toast('HOLD 中です(右の HOLD で解除)'); }
recKey.addEventListener('contextmenu', (e) => e.preventDefault());

$('key-play').onclick = async () => {
  if (S.hold) return holdToast();
  if (S.armed) { primeCtx(); return startRec(); }
  if (S.phase !== 'idle') return;
  if (player.playing()) { stopPlay(); setStatus('待機中', false); return; }
  const last = (await listTakes()).find((t) => t.status === 'done');
  if (!last) { toast('まだ録音がありません'); return; }
  const ok = await playTake(last, () => setStatus('待機中', false));
  if (ok) setStatus('再生中 ' + last.code, true);
};
$('key-stop').onclick = () => {
  if (S.hold) return holdToast();
  if (S.phase === 'recording' || S.phase === 'starting') return stopRec();
  stopPlay(); setArmed(false);
};
$('key-mark').onclick = () => { if (S.hold) return holdToast(); addMark(); };

// 画面を離れたら、録音を止めて保存する(画面の裏で録音が止まって途切れるのを防ぐ)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') stopRec('画面を離れたので録音を止めて');
  else if (wakeWant) holdScreen(true, [...wakeWhy][0]);
});

// メーターと時間の表示(必要なときだけ動かす)
let ticking = false, lastSlow = 0;
function kick() { if (!ticking) { ticking = true; requestAnimationFrame(tick); } }
function tick(now) {
  const rec = S.phase === 'recording';
  if (now - lastSlow > 250) {
    lastSlow = now;
    if (rec) { $('rec-time').textContent = fmtTime(recorder.elapsed()); if (S.session.marks.length) renderMarks(); }
  }
  const editing = editTick();
  S.level *= 0.9;
  if (rec) meters(now);
  if (S.phase !== 'idle' || player.playing() || editing) requestAnimationFrame(tick);
  else ticking = false;
}
recorder.onLevel = (lv) => {
  S.level = Math.max(S.level, lv.rms * 1.4);
  const l = lv.peakL != null ? lv.peakL : lv.peak, r = lv.peakR != null ? lv.peakR : lv.peak;
  S.pk = [Math.max((S.pk || [0, 0])[0], l), Math.max((S.pk || [0, 0])[1], r)];
  for (const [i, v] of [[0, l], [1, r]]) if (v >= 0.999 && S.clip && !S.clip[i]) {
    S.clip[i] = true; $(i ? 'clip-r' : 'clip-l').classList.add('on'); // 止めるまで消えない
    const led = $('rec-led'); led.classList.remove('clip'); void led.offsetWidth; led.classList.add('clip');
  }
};
// 液晶のピークメーター(-48〜0dB)。ピークの印は1.5秒残る
function meters(now) {
  const pk = S.pk || [0, 0], hold = S.hold2 || (S.hold2 = [0, 0, 0, 0]);
  for (let i = 0; i < 2; i++) {
    const db = 20 * Math.log10(pk[i] || 1e-6), u = Math.max(0, Math.min(1, (db + 48) / 48));
    $(i ? 'm-r' : 'm-l').style.width = (u * 100).toFixed(1) + '%';
    if (u >= hold[i] || now - hold[i + 2] > 1500) { hold[i] = u; hold[i + 2] = now; }
    const h = $(i ? 'mh-r' : 'mh-l'); h.style.left = 'calc(' + (hold[i] * 100).toFixed(1) + '% - 2px)'; h.style.opacity = hold[i] > 0 ? 1 : 0;
    pk[i] *= 0.85;
  }
}

// ---------- 棚 ----------
const YELLOW = [
  { label: '#EDE6D6', stain: 0 }, { label: '#E7DAB4', stain: 0.15 },
  { label: '#DCC487', stain: 0.3 }, { label: '#C9A964', stain: 0.45 }
];
function cassetteSvg(take, i) {
  const y = Object.assign({}, YELLOW[Math.min(3, Math.floor((take.degrade || 0) / 30))]);
  if (take.mode === 'phone' && !y.stain) y.label = '#CFE0EA'; // 留守電テープは青みのラベル
  if (take.mode === 'loop' && !y.stain) y.label = '#E3EAD6'; // LOOP で録ったテープは緑がかったラベル
  const stripe = take.mode === 'phone' ? '#6C93B8' : take.mode === 'loop' ? '#8FBF7A' : '#E8913A';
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
    .filter((t) => S.filter === 'all' || (S.filter === 'loop' ? t.mode === 'loop' : t.mode !== 'loop' && (S.filter === 'fresh' ? !t.worked : t.worked)));
  if (my !== shelfSeq) return; // 新しい描画が始まっていたら捨てる
  const box = $('shelf');
  box.innerHTML = takes.map((t, i) =>
    '<button class="tapebtn" data-id="' + esc(t.id) + '" aria-label="' + esc(t.code + ' ' + (t.memo || 'メモなし')) + '">' + cassetteSvg(t, i) +
    '<span class="memo">' + esc(t.memo || '(メモなし)') + '</span>' +
    '<span class="meta">' + fmtStamp(t.createdAt) + (t.mode === 'phone' ? '・端末の色' : t.mode === 'loop' ? '・LOOP' : '') + (t.markers.length ? '・印 ' + t.markers.length : '') + (t.recovered ? '・復元' : '') + '</span></button>'
  ).join('');
  $('shelf-empty').hidden = takes.length > 0;
  box.querySelectorAll('.tapebtn').forEach((b) => { b.onclick = () => openEdit(b.dataset.id); });
}
document.querySelectorAll('#shelf-filter .fchip').forEach((c) => {
  c.onclick = () => {
    S.filter = c.dataset.f;
    document.querySelectorAll('#shelf-filter .fchip').forEach((x) => { x.classList.toggle('on', x === c); x.setAttribute('aria-pressed', String(x === c)); });
    renderShelf();
  };
});

// ---------- 再生 ----------
let playToken = 0;
async function playTake(take, onEnd, from = 0) {
  const my = ++playToken;
  try {
    const file = await getTakeFile(take.id);
    if (!file) throw new Error('録音データが見つかりません');
    if (my !== playToken) return false;
    player.onEnd = onEnd;
    await player.playFile(file, take, from);
    if (my !== playToken) { player.stop(); return false; }
    kick();
    return true;
  } catch (e) {
    if (my === playToken) toast('再生できません: ' + errText(e));
    return false;
  }
}
// 素材以外のファイル(加工後の試聴)を鳴らす
async function playFileWith(file, info, onEnd, from = 0) {
  const my = ++playToken;
  try {
    player.onEnd = onEnd;
    await player.playFile(file, info, from);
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
  const names = await listTakeFiles();
  // 切り出し中(別の画面)は、書きかけ・未登録のファイルに触らない
  const sweep = async () => {
    for (const n of names.filter((x) => x.endsWith('.part'))) await deleteFileNamed(n).catch(() => {});
    await strays(names, known);
  };
  try {
    if (navigator.locks) await navigator.locks.request('field-render', { ifAvailable: true }, (lock) => (lock ? sweep() : null));
    else await sweep();
  } catch (e) { /* 次回 */ }
}
async function strays(names, known) {
  for (const name of names) {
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
idleFormat(); showRemain();
window.addEventListener('field-db-old', () => toast('新しい版が開かれました。この画面を閉じて開き直してください', 8000));
initEdit({ toast, errText, go, stopPlay, playTake, playFile: playFileWith, player, holdScreen, kick, showNextCode, isBusy: () => S.phase !== 'idle',
  refreshShelf: () => { if (screen === 'shelf') renderShelf(); } });
initDub({ toast, errText, isBusy: () => S.phase !== 'idle' });
$('ver').textContent = VERSION;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').then(watchUpdates).catch(() => {});
if (navigator.storage && navigator.storage.persisted) {
  navigator.storage.persisted().then((p) => { S.persisted = p ? true : null; $('persist').textContent = '保存の保護: ' + (p ? '有効' : '最初の録音で確認します'); }).catch(() => {});
}
housekeeping().catch((e) => toast('起動時の点検に失敗: ' + errText(e))).finally(showNextCode);
kick();
if (location.hash === '#shelf') { history.replaceState(null, '', location.pathname); go('shelf'); } // LOOP から戻ってきたときは棚を開く

// 録音中に LOOP へ移って録音が止まらないように
$('to-loop').addEventListener('click', (e) => { if (S.phase !== 'idle') { e.preventDefault(); toast('録音が終わってから開いてください'); } });

// 自動テスト用
window.__field = { S, recorder, player, listTakes, getTake, getPeaks, VERSION, editState, openEdit, renderJob, dubState, resolveDest, fileName };
