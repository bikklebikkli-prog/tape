// 保存係: 録音の音を受け取り、OPFS に少しずつ書き足す。波形の概略(0.1秒ごとの最大値)も作る
let handle = null;
let channels = 1;
let frames = 0;
let peaks = [];
let peakAcc = 0, peakN = 0;
let peakEvery = 4800;
let lastFlush = 0;
let broken = false;

function fail(err) {
  if (broken) return; // 知らせるのは1回だけ
  broken = true;
  try { if (handle) { handle.flush(); handle.close(); } } catch (e) { /* 閉じ済み */ }
  handle = null;
  self.postMessage({ type: 'error', message: (err && (err.name + ': ' + err.message)) || String(err), frames });
}

function onChunk(planes) {
  const n = planes[0].length;
  const inter = new Float32Array(n * channels);
  if (channels === 1) inter.set(planes[0]);
  else for (let i = 0, p = 0; i < n; i++) for (let c = 0; c < channels; c++) inter[p++] = planes[c][i];
  const wrote = handle.write(inter, { at: frames * channels * 4 });
  if (wrote !== inter.byteLength) throw new Error('書き込みが途中で止まりました(空き容量を確認してください)');
  for (let i = 0; i < n; i++) {
    let a = 0;
    for (let c = 0; c < channels; c++) { const x = planes[c][i]; const m = x < 0 ? -x : x; if (m > a) a = m; }
    if (a > peakAcc) peakAcc = a;
    if (++peakN >= peakEvery) { peaks.push(Math.min(255, Math.round(peakAcc * 255))); peakAcc = 0; peakN = 0; }
  }
  frames += n;
  const now = performance.now();
  if (now - lastFlush > 3000) { handle.flush(); lastFlush = now; }
}

function onEnd() {
  if (peakN > 0) peaks.push(Math.min(255, Math.round(peakAcc * 255)));
  handle.flush();
  handle.close();
  handle = null;
  self.postMessage({ type: 'closed', frames, peaks });
}

self.onmessage = async (e) => {
  const d = e.data;
  if (d.cmd !== 'open') return;
  try {
    channels = d.channels; frames = 0; peaks = []; peakAcc = 0; peakN = 0; broken = false;
    peakEvery = Math.max(1, Math.round(d.sampleRate / 10));
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('takes', { create: true });
    const fh = await dir.getFileHandle(d.id + '.f32', { create: true });
    handle = await fh.createSyncAccessHandle();
    handle.truncate(0);
    lastFlush = performance.now();
    d.port.onmessage = (m) => {
      if (!handle || broken) return;
      try {
        if (m.data.type === 'chunk') onChunk(m.data.planes);
        else if (m.data.type === 'end') onEnd();
      } catch (err) { fail(err); }
    };
    self.postMessage({ type: 'opened' });
  } catch (err) {
    fail(err);
  }
};
