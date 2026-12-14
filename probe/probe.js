// TAPE 試験ページ: PWA で要件を満たせるかを実機で確かめる
const VERSION = 'probe-2';
const $ = (id) => document.getElementById(id);
$('ver').textContent = VERSION;

const results = { version: VERSION, ua: navigator.userAgent, items: {} };

function render() { $('t-result').value = JSON.stringify(results, null, 1); }
function item(key) { return (results.items[key] = results.items[key] || {}); }
function setResult(key, status, detail) {
  const it = item(key);
  if (status === 'run') delete it.error; // 前回の失敗を持ち越さない
  Object.assign(it, detail || {}, { status });
  const b = $('b-' + key);
  if (b) {
    b.textContent = { ok: 'OK', warn: '要確認', ng: 'NG', run: '実行中' }[status] || status;
    b.className = 'badge ' + (status === 'run' ? '' : status);
  }
  render();
}
function log(key, text) {
  const el = $('o-' + key);
  el.textContent += (el.textContent ? '\n' : '') + text;
}
function errText(e) { return (e && (e.name + ': ' + e.message)) || String(e); }

// 実行中はボタンを押せないようにして、二重実行を防ぐ
async function busy(ids, fn) {
  const btns = ids.map($);
  if (btns.some((b) => b.disabled)) return;
  btns.forEach((b) => { b.disabled = true; });
  try { await fn(); } finally { btns.forEach((b) => { b.disabled = false; }); }
}

// ---------- 共通の AudioContext(録音・負荷試験用) ----------
let ctx = null;
let workletLoaded = null;
const ctxStates = [];
async function getCtx() {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    ctx.onstatechange = () => { ctxStates.push(ctx.state); };
  }
  if (ctx.state !== 'running') await ctx.resume();
  if (!workletLoaded) workletLoaded = ctx.audioWorklet.addModule('worklet.js');
  await workletLoaded;
  return ctx;
}

// ---------- 0. インストール ----------
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  $('btn-install').disabled = false;
});
$('btn-install').onclick = async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  const r = await deferredPrompt.userChoice;
  log('install', 'インストール: ' + r.outcome);
  deferredPrompt = null;
  $('btn-install').disabled = true;
};
function checkInstall() {
  const standalone = matchMedia('(display-mode: standalone)').matches;
  const sw = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  setResult('install', standalone && sw ? 'ok' : 'warn', { standalone, serviceWorker: sw });
  $('o-install').textContent =
    'アプリとして起動: ' + (standalone ? 'はい' : 'いいえ(ホーム画面のアイコンから開き直してください)') +
    '\nオフライン準備: ' + (sw ? 'できています(機内モードで開き直して確認)' : 'まだです(一度再読み込み)');
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', checkInstall);
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(checkInstall).catch((e) => {
    log('install', 'service worker 失敗: ' + errText(e));
    setResult('install', 'ng', { error: errText(e) });
  });
} else {
  setResult('install', 'ng', { error: 'serviceWorker 非対応' });
}

// ---------- 1. マイク ----------
const takes = {}; // raw / phone -> { file, url }

function encodeWav(channels, sampleRate, bits) {
  const nCh = channels.length;
  const len = channels[0].length;
  const bytesPer = bits / 8;
  const dataSize = len * nCh * bytesPer;
  const buf = new ArrayBuffer(44 + dataSize + (dataSize % 2));
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataSize + (dataSize % 2), true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * nCh * bytesPer, true);
  v.setUint16(32, nCh * bytesPer, true); v.setUint16(34, bits, true);
  str(36, 'data'); v.setUint32(40, dataSize, true);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < nCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      if (bits === 16) { v.setInt16(o, Math.round(s * 32767), true); o += 2; }
      else {
        const x = Math.round(s * 8388607);
        v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255); o += 3;
      }
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

async function recordTake(mode) {
  const key = 'mic';
  const raw = mode === 'raw';
  setResult(key, 'run');
  const want = raw
    ? { echoCancellation: { exact: false }, noiseSuppression: { exact: false }, autoGainControl: { exact: false } }
    : { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  let stream;
  let exactWorked = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: Object.assign({ channelCount: { ideal: 2 } }, want) });
  } catch (e) {
    if (raw && e.name === 'OverconstrainedError') {
      exactWorked = false;
      log(key, '処理オフの厳密指定が通らず、ゆるい指定で再試行: ' + errText(e));
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } } });
    } else {
      throw e;
    }
  }
  let src = null, rec = null;
  const chunks = [];
  let peak = 0, sumSq = 0, count = 0;
  let c, st, track, stateBefore;
  try {
    track = stream.getAudioTracks()[0];
    st = track.getSettings ? track.getSettings() : {};
    c = await getCtx();
    stateBefore = c.state;
    const statesFrom = ctxStates.length;
    src = c.createMediaStreamSource(stream);
    const nCh = Math.min(2, st.channelCount || 1);
    rec = new AudioWorkletNode(c, 'recorder', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: nCh, channelCountMode: 'explicit' });
    let stopped = null;
    const done = new Promise((r) => { stopped = r; });
    rec.port.onmessage = (ev) => {
      if (ev.data === 'done') { stopped(); return; }
      const ch = ev.data;
      chunks.push(ch);
      for (const x of ch[0]) { const a = Math.abs(x); if (a > peak) peak = a; sumSq += x * x; count++; }
      $('m-level').value = Math.min(1, Math.sqrt(sumSq / Math.max(1, count)) * 4);
    };
    src.connect(rec);
    await new Promise((r) => setTimeout(r, 5000));
    rec.port.postMessage('stop'); // 残りを送ってから止める
    await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
    var stateChanges = ctxStates.slice(statesFrom);
  } finally {
    if (src) src.disconnect();
    if (rec) { rec.port.onmessage = null; rec.disconnect(); }
    stream.getTracks().forEach((t) => t.stop());
  }
  if (chunks.length === 0) {
    throw new Error('録音データが届きませんでした(音声処理が止まっていた可能性)');
  }
  const total = chunks.reduce((n, ch) => n + ch[0].length, 0);
  const out = [];
  for (let ch = 0; ch < chunks[0].length; ch++) {
    const a = new Float32Array(total); let o = 0;
    for (const k of chunks) { a.set(k[ch], o); o += k[ch].length; }
    out.push(a);
  }
  const blob = encodeWav(out, c.sampleRate, 24);
  const name = 'PROBE_' + (raw ? 'RAW' : 'PHONE') + '.wav';
  if (takes[mode]) URL.revokeObjectURL(takes[mode].url);
  const url = URL.createObjectURL(blob);
  takes[mode] = { file: new File([blob], name, { type: 'audio/wav' }), url };
  const audio = $(raw ? 'a-raw' : 'a-phone');
  audio.src = url; audio.hidden = false;
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  let inputs = [];
  try { inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput').map((d) => d.label || '(名前なし)'); } catch (e) { /* 取得不可 */ }
  const seconds = +(total / c.sampleRate).toFixed(2);
  const info = {
    echoCancellation: st.echoCancellation, noiseSuppression: st.noiseSuppression, autoGainControl: st.autoGainControl,
    channelCount: st.channelCount, sampleRate: st.sampleRate || c.sampleRate, ctxRate: c.sampleRate,
    exactConstraintAccepted: exactWorked, seconds, ctxStateBefore: stateBefore, ctxStateChanges: stateChanges,
    deviceLabel: track.label, inputs,
    peakDb: +(20 * Math.log10(peak || 1e-9)).toFixed(1), rmsDb: +(20 * Math.log10(rms || 1e-9)).toFixed(1)
  };
  const it = item(key);
  it[mode] = info;
  log(key, (raw ? '[素材] ' : '[端末の色] ') + JSON.stringify(info));
  const short = seconds < 4.8;
  if (short) log(key, '→ 録音が途中で止まりました(' + seconds + '秒)。画面を点けたまま、もう一度試してください。');
  if (raw) {
    it.rawOffReported = info.echoCancellation === false && info.noiseSuppression === false && info.autoGainControl === false;
    it.rawShort = short;
    log(key, it.rawOffReported
      ? '→ 「処理オフ」の申告がありました。最終判断は聴き比べで(素材の方が自然で、音量が勝手に上下しないか)。'
      : '→ 一部の処理が残っている申告です。');
  }
  // 判定: 素材の申告と、録音が最後まで録れたか
  let status;
  if (!it.raw) status = 'warn';
  else status = it.rawOffReported && !it.rawShort ? 'ok' : 'warn';
  setResult(key, status, {});
}
function micRun(mode) {
  return busy(['btn-rec-raw', 'btn-rec-phone'], () => recordTake(mode).catch((e) => {
    setResult('mic', 'ng', { error: errText(e) });
    log('mic', '失敗: ' + errText(e) + (e.name === 'NotAllowedError' ? '(マイクの許可を確認してください)' : ''));
  }));
}
$('btn-rec-raw').onclick = () => micRun('raw');
$('btn-rec-phone').onclick = () => micRun('phone');

// ---------- 2. フォルダ書き出し ----------
function testFile() {
  const t = takes.raw || takes.phone;
  if (t) return t.file;
  const sr = 48000, n = sr; const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = 0.3 * Math.sin(2 * Math.PI * 440 * i / sr);
  return new File([encodeWav([a], sr, 24)], 'PROBE_TONE.wav', { type: 'audio/wav' });
}
async function sameBytes(a, b) {
  if (a.size !== b.size) return false;
  const n = Math.min(4096, a.size);
  const parts = [[0, n], [a.size - n, a.size]];
  for (const [s, e] of parts) {
    const x = new Uint8Array(await a.slice(s, e).arrayBuffer());
    const y = new Uint8Array(await b.slice(s, e).arrayBuffer());
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}
async function writeOnce(sub, file) {
  const fh = await sub.getFileHandle(file.name, { create: true });
  const w = await fh.createWritable();
  await w.write(file); await w.close();
  return fh.getFile();
}
$('btn-folder').onclick = () => busy(['btn-folder', 'btn-share'], async () => {
  const key = 'folder';
  if (!('showDirectoryPicker' in window)) {
    setResult(key, 'ng', { picker: false });
    log(key, 'フォルダ選択に非対応です。「共有で送る」を試してください。');
    return;
  }
  setResult(key, 'run');
  let dir;
  try {
    dir = await window.showDirectoryPicker({ mode: 'readwrite' });
  } catch (e) {
    setResult(key, 'warn', { picker: true, error: errText(e) });
    log(key, 'フォルダを選べませんでした: ' + errText(e) + '\n自分でキャンセルしていなければ、この結果をそのまま送ってください。');
    return;
  }
  try {
    const names = [];
    for await (const [name] of dir.entries()) { names.push(name); if (names.length >= 12) break; }
    log(key, '選んだフォルダ: ' + dir.name + '\n中身(一部): ' + (names.join(', ') || '(空)'));
    const sub = await dir.getDirectoryHandle('TAPE_TEST', { create: true });
    const file = testFile();
    const back1 = await writeOnce(sub, file);
    const same1 = await sameBytes(file, back1);
    const back2 = await writeOnce(sub, file); // 上書きも試す
    const same2 = await sameBytes(file, back2);
    const left = [];
    for await (const [name] of sub.entries()) left.push(name);
    const junk = left.filter((n) => n !== file.name);
    const ok = same1 && same2 && junk.length === 0;
    setResult(key, ok ? 'ok' : 'warn', { picker: true, folder: dir.name, written: file.size, readBack: back2.size, sameBytes: same1 && same2, overwrite: same2, junkFiles: junk });
    log(key, (ok ? '書き込み成功(上書きも成功): ' : '書き込みに問題あり: ') + 'TAPE_TEST/' + file.name + '(' + back2.size + ' バイト)' +
      (junk.length ? '\n余計なファイルが残りました: ' + junk.join(', ') : '') + '\nPC や Lofi で開けるかも確かめてください。');
  } catch (e) {
    setResult(key, 'ng', { picker: true, folder: dir && dir.name, error: errText(e) });
    log(key, '書き込み失敗: ' + errText(e));
  }
});
$('btn-share').onclick = () => busy(['btn-folder', 'btn-share'], async () => {
  const key = 'folder';
  const file = testFile();
  const can = !!(navigator.canShare && navigator.canShare({ files: [file] }));
  const it = item(key);
  it.shareFiles = can;
  if (!can) { it.shareResult = 'unsupported'; log(key, '共有でのファイル送信に非対応'); }
  else {
    try { await navigator.share({ files: [file], title: file.name }); it.shareResult = 'ok'; log(key, '共有できました'); }
    catch (e) { it.shareResult = e.name; log(key, '共有: ' + errText(e)); }
  }
  if (!('showDirectoryPicker' in window) || !it.status || it.status === 'run') {
    setResult(key, it.shareResult === 'ok' ? 'warn' : 'ng', {}); // 共有だけでは「代わりの方法」なので最大でも要確認
  } else render();
});

// ---------- 3. 保存 ----------
$('btn-store').onclick = () => busy(['btn-store'], async () => {
  const key = 'store';
  setResult(key, 'run');
  let worker = null;
  try {
    const persisted = navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : null;
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : {};
    const freeBytes = (est.quota || 0) - (est.usage || 0);
    const need10min = 5 * 48000 * 2 * 3 * 600;
    log(key, '消されにくい保存: ' + (persisted ? '許可' : '未許可(ホーム画面に追加してから、もう一度)') +
      '\n使える容量の目安: ' + (freeBytes / 1e9).toFixed(1) + ' GB(10分×5本に ' + (need10min / 1e9).toFixed(2) + ' GB 必要)');
    worker = new Worker('opfs-worker.js');
    const r = await new Promise((res, rej) => {
      worker.onmessage = (e) => res(e.data);
      worker.onerror = (e) => rej(new Error(e.message));
      worker.postMessage({ seconds: 60, files: 5 });
    });
    if (r.error) throw new Error(r.error);
    const needMBs = 5 * 48000 * 2 * 3 / 1e6;
    const gotMBs = r.bytes / 1e6 / (r.ms / 1000);
    const margin = gotMBs / needMBs;
    const sizeOk = r.size === r.bytes;
    log(key, '書き込み速さ: ' + gotMBs.toFixed(1) + ' MB/秒(必要 ' + needMBs.toFixed(2) + ' MB/秒、余裕 ' + margin.toFixed(1) + ' 倍)' +
      (sizeOk ? '' : '\n書いたサイズが合いません'));
    const roomOk = freeBytes >= need10min;
    setResult(key, persisted && roomOk && sizeOk && margin >= 5 ? 'ok' : (margin >= 2 && sizeOk ? 'warn' : 'ng'),
      { persisted, freeGB: +(freeBytes / 1e9).toFixed(1), roomFor10min: roomOk, writeMBs: +gotMBs.toFixed(1), marginX: +margin.toFixed(1), sizeOk });
  } catch (e) {
    setResult(key, 'ng', { error: errText(e) });
    log(key, '失敗: ' + errText(e));
  } finally {
    if (worker) worker.terminate();
  }
});

// ---------- 4. リアルタイム ----------
let rtNode = null, rtVoices = 0, rtStart = 0;
let sharedWaves = null;
function makeWaves() {
  // 波形はメインスレッドで作り、音声スレッドの負担にしない
  if (sharedWaves) return sharedWaves;
  sharedWaves = [];
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let v = 0; v < 4; v++) {
    const len = Math.floor(48000 * (1.5 + v * 0.37));
    const data = new Float32Array(len);
    let lp = 0; const f = 110 * (1 + v);
    for (let i = 0; i < len; i++) { lp += 0.05 * ((rnd() * 2 - 1) - lp); data[i] = 0.6 * lp + 0.25 * Math.sin(2 * Math.PI * f * i / 48000); }
    const xf = 480;
    for (let i = 0; i < xf; i++) { const t = i / xf; data[i] = data[i] * t + data[len - xf + i] * (1 - t); }
    sharedWaves.push(data);
  }
  return sharedWaves;
}
function confirmClean() {
  // 次へ進む・止めるまで途切れなかった本数を「きれいに鳴った」と確定する
  if (rtNode && rtVoices && Date.now() - rtStart > 2500) {
    const it = item('rt');
    it.tested = Array.from(new Set((it.tested || []).concat([rtVoices])));
    it.maxClean = Math.max(it.maxClean || 0, rtVoices);
  }
}
function finishRt() {
  const it = item('rt');
  const top = it.glitchAt ? (it.maxClean || 0) : (it.maxClean || 0);
  setResult('rt', top >= 8 ? 'ok' : (top >= 4 ? 'warn' : 'ng'), {});
}
function stopNode() {
  if (rtNode) { rtNode.port.postMessage('stop'); rtNode.disconnect(); rtNode = null; }
  if (ctx && ctx.renderCapacity) { try { ctx.renderCapacity.stop(); } catch (e) { /* 非対応 */ } }
}
async function startRt(n) {
  const key = 'rt';
  const c = await getCtx();
  confirmClean();
  stopNode();
  rtNode = new AudioWorkletNode(c, 'tape-loops', { numberOfInputs: 0, outputChannelCount: [2], processorOptions: { voices: n, waves: makeWaves() } });
  rtNode.connect(c.destination);
  rtVoices = n; rtStart = Date.now();
  setResult(key, 'run', { lastVoices: n });
  log(key, n + '本で再生中(鳴り始めの2秒は判断に入れません)');
  if (c.renderCapacity) {
    try {
      c.renderCapacity.onupdate = (e) => { item('rt')['load' + n] = +(e.averageLoad * 100).toFixed(0); render(); };
      c.renderCapacity.start({ updateInterval: 1 });
    } catch (e) { /* 非対応 */ }
  }
}
function stopRt() {
  confirmClean();
  stopNode();
  if (ctx && ctx.playbackStats) {
    try { item('rt').underruns = ctx.playbackStats.underrunEvents; } catch (e) { /* 非対応 */ }
  }
  rtVoices = 0;
  finishRt();
}
[4, 8, 16, 32].forEach((n) => {
  $('btn-rt' + n).onclick = () => startRt(n).catch((e) => { setResult('rt', 'ng', { error: errText(e) }); log('rt', errText(e)); });
});
$('btn-rtstop').onclick = stopRt;
$('btn-rtglitch').onclick = () => {
  if (!rtVoices) return;
  const it = item('rt');
  it.glitchAt = rtVoices;
  it.tested = Array.from(new Set((it.tested || []).concat([rtVoices])));
  log('rt', rtVoices + '本で途切れた');
  stopNode(); rtVoices = 0;
  finishRt();
};

// ---------- 5. 遅れ ----------
$('btn-lat').onclick = () => busy(['btn-lat'], async () => {
  // 今つながっている出力先(Bluetooth)で測るため、測定専用に新しく作る
  const c = new AudioContext({ latencyHint: 'interactive' });
  try {
    await c.resume();
    const o = c.createOscillator(); const g = c.createGain();
    g.gain.value = 0.0005; o.connect(g).connect(c.destination); o.start();
    await new Promise((r) => setTimeout(r, 1200)); // 鳴らしている状態で読む
    const base = c.baseLatency || 0;
    const out = typeof c.outputLatency === 'number' ? c.outputLatency : null;
    let tsMs = null;
    if (c.getOutputTimestamp) {
      const ts = c.getOutputTimestamp();
      if (ts && ts.contextTime != null) tsMs = Math.round((c.currentTime - ts.contextTime) * 1000);
    }
    o.stop();
    const totalMs = Math.round((base + (out || 0)) * 1000);
    const valid = out != null && out > 0;
    const it = item('lat');
    Object.assign(it, { baseLatencyMs: Math.round(base * 1000), outputLatencyMs: out == null ? null : Math.round(out * 1000), timestampLagMs: tsMs, totalMs, numberStatus: valid ? (totalMs <= 120 ? 'ok' : 'warn') : 'warn' });
    setResult('lat', it.feelStatus || it.numberStatus, {});
    log('lat', '処理の遅れ ' + Math.round(base * 1000) + ' ms / 出力の遅れ ' + (out == null ? '取得不可' : Math.round(out * 1000) + ' ms') +
      ' / 合計 ' + totalMs + ' ms' + (valid ? '' : '(数値が取れないため要確認)'));
  } finally {
    c.close();
  }
});
$('btn-click').onclick = async () => {
  const c = await getCtx();
  const o = c.createOscillator(); const g = c.createGain();
  o.frequency.value = 1500; g.gain.setValueAtTime(0.5, c.currentTime); g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.04);
  o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + 0.05);
};
[['lat-ok', '気にならない', 'ok'], ['lat-mid', '少し気になる', 'warn'], ['lat-ng', '演奏できない', 'ng']].forEach(([id, label, s]) => {
  $(id).onclick = () => {
    Object.assign(item('lat'), { feel: label, feelStatus: s });
    setResult('lat', s, {}); // 体感を優先して判定する
    log('lat', '体感: ' + label);
  };
});

// ---------- 6. 画面を消さない ----------
let wakeLock = null;
async function takeWake(again) {
  wakeLock = await navigator.wakeLock.request('screen');
  wakeLock.addEventListener('release', () => {
    item('wake').released = true; render();
    log('wake', '解除されました(画面が消えた・アプリを切り替えた)');
  });
  if (again) { item('wake').reacquired = true; log('wake', '戻ってきたので取り直しました'); render(); }
}
$('btn-wake').onclick = () => busy(['btn-wake'], async () => {
  if (wakeLock && !wakeLock.released) { log('wake', 'すでに有効です'); return; }
  try {
    await takeWake(false);
    setResult('wake', 'ok', {});
    log('wake', '画面を消さない設定: 有効(このページを開いている間)');
  } catch (e) {
    setResult('wake', 'ng', { error: errText(e) });
    log('wake', '失敗: ' + errText(e));
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wakeLock && wakeLock.released) {
    takeWake(true).catch((e) => { item('wake').reacquireError = errText(e); render(); });
  }
});

// ---------- 結果 ----------
$('btn-copy').onclick = async () => {
  const pending = Object.keys(results.items).filter((k) => results.items[k].status === 'run');
  results.unfinished = pending; // 実行中のまま残った項目
  const text = JSON.stringify(results, null, 1);
  $('t-result').value = text;
  try { await navigator.clipboard.writeText(text); $('btn-copy').textContent = 'コピーしました'; }
  catch (e) { $('t-result').select(); $('btn-copy').textContent = '選択しました(長押しでコピー)'; }
};
render();

// テスト用の窓口(自動テストでのみ使う)
window.__probe = { results, encodeWav, getCtx };
