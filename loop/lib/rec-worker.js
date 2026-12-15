// 録音係(Worker): 全体ミックスとステム4本(どれもステレオ)を、OPFS の loop-rec/ に 32bit float で書く
// 音の処理とは別のところで書くので、書き込みが遅れても音は途切れない
// 書き終わったら、画面の側で FIELD の棚(takes/)に移して登録する
const NAMES = ['mix', 'L1', 'L2', 'L3', 'L4'];
let st = null; // { handles, frames, peaks, step, cur }

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'start') {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('loop-rec', { create: true });
      // 落ちても後から棚に入れられるよう、情報を先に書く
      const meta = { base: m.base, codeBase: m.codeBase, sampleRate: m.sampleRate, createdAt: m.createdAt, stemsPre: m.stemsPre };
      const mh = await (await dir.getFileHandle(m.base + '.json', { create: true })).createSyncAccessHandle();
      const bytes = new TextEncoder().encode(JSON.stringify(meta));
      mh.truncate(0); mh.write(bytes, { at: 0 }); mh.flush(); mh.close();
      const handles = [];
      for (const nm of NAMES) {
        const fh = await dir.getFileHandle(m.base + '_' + nm + '.f32', { create: true });
        const h = await fh.createSyncAccessHandle();
        h.truncate(0);
        handles.push(h);
      }
      st = { handles, frames: 0, step: Math.round(m.sampleRate / 10), peaks: NAMES.map(() => []), cur: NAMES.map(() => 0), n: 0, flushAt: 0, sr: m.sampleRate, max: m.maxFrames };
      m.port.onmessage = (ev) => data(ev.data);
      self.postMessage({ type: 'started' });
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message || String(err) });
  }
};

function data(d) {
  if (!st) return;
  try {
    const x = d.data, n = x.length / 10, s = st;
    const take = Math.min(n, s.max - s.frames); // 上限(10分)を超えた分は書かない
    if (take > 0) {
      const buf = new Float32Array(take * 2);
      for (let k = 0; k < 5; k++) {
        for (let i = 0; i < take; i++) {
          const a = x[i * 10 + k * 2], b = x[i * 10 + k * 2 + 1];
          buf[i * 2] = a; buf[i * 2 + 1] = b;
          const v = Math.max(a < 0 ? -a : a, b < 0 ? -b : b);
          if (v > s.cur[k]) s.cur[k] = v;
          if ((s.frames + i + 1) % s.step === 0) { s.peaks[k].push(Math.min(255, Math.round(Math.min(1, s.cur[k]) * 255))); s.cur[k] = 0; }
        }
        const w = s.handles[k].write(buf, { at: s.frames * 8 });
        if (w !== buf.byteLength) throw new Error('書き込みが途中で止まりました(空き容量を確認してください)');
      }
      s.frames += take;
      if (s.frames - s.flushAt > s.sr * 3) { for (const h of s.handles) h.flush(); s.flushAt = s.frames; }
      self.postMessage({ type: 'progress', frames: s.frames });
    }
    if (d.last || s.frames >= s.max) finish();
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message || String(err) });
    finish();
  }
}

function finish() {
  const s = st;
  if (!s) return;
  st = null;
  for (let k = 0; k < 5; k++) { if (s.frames % s.step) s.peaks[k].push(Math.min(255, Math.round(Math.min(1, s.cur[k]) * 255))); }
  for (const h of s.handles) { try { h.flush(); h.close(); } catch (e) { /* 閉じ済み */ } }
  self.postMessage({ type: 'done', frames: s.frames, peaks: s.peaks.map((p) => Uint8Array.from(p)) });
}
