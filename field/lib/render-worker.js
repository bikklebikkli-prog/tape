// 切り出し係: 元の録音から区間を読み、フェード・リバース・ノーマライズをかけて新しいファイルに書く。
// 元のファイルは読むだけで変えない。長い録音でも1秒ずつ読むのでメモリを使いすぎない
const CHUNK = 48000; // フレーム

function curve(x) { return 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, x))); } // なめらかな立ち上がり

self.onmessage = async (e) => {
  const job = e.data;
  const opened = [];
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('takes', { create: true });
    const src = await (await dir.getFileHandle(job.srcId + '.f32')).getFile();
    const ch = job.channels, fb = 4 * ch, sr = job.sampleRate;
    const total = Math.floor(src.size / fb);
    const read = async (f0, f1) => new Float32Array(await src.slice(f0 * fb, f1 * fb).arrayBuffer());
    const clamp = (v) => Math.max(0, Math.min(total, Math.round(v)));

    // ゼロクロスに寄せる(前後5ms以内で、0をまたぐ一番近い位置)
    async function snap(pos) {
      const w = Math.round(sr * 0.005);
      const a = clamp(pos - w), b = clamp(pos + w);
      if (b - a < 2) return pos;
      const x = await read(a, b);
      let best = pos, dist = Infinity;
      for (let i = 1; i < b - a; i++) {
        const p = x[(i - 1) * ch], q = x[i * ch];
        if ((p <= 0 && q > 0) || (p >= 0 && q < 0)) {
          const at = a + i, d = Math.abs(at - pos);
          if (d < dist) { dist = d; best = at; }
        }
      }
      return best;
    }

    const allFrames = Math.max(1, job.outputs.reduce((a, o) => a + Math.max(0, clamp(o.end) - clamp(o.start)), 0));
    let doneFrames = 0, lastPost = 0;
    const results = [];
    for (let j = 0; j < job.outputs.length; j++) {
      const out = job.outputs[j];
      let s = clamp(out.start), en = clamp(out.end);
      if (job.ops.snap) { if (s > 0) s = await snap(s); if (en < total) en = await snap(en); } // 端は切り口ではない
      const n = en - s;
      if (n <= 0) { results.push({ outId: out.outId, frames: 0, peaks: [] }); continue; }

      // ノーマライズ: 区間の最大値を先に調べる(+24dB まで)
      let gain = 1;
      if (job.ops.normalize) {
        let peak = 0;
        for (let f = s; f < en; f += CHUNK) {
          const x = await read(f, Math.min(en, f + CHUNK));
          for (let i = 0; i < x.length; i++) { const m = x[i] < 0 ? -x[i] : x[i]; if (m > peak) peak = m; }
        }
        gain = peak > 1e-6 ? Math.min(0.98 / peak, 15.85) : 1;
      }
      // フェード(出力の頭とお尻)。切り口の柔らかさ(edge)より短くはしない。区間の半分まで
      const fin = Math.min(Math.floor(n / 2), Math.max(job.ops.fadeIn || 0, job.ops.edge || 0));
      const fout = Math.min(Math.floor(n / 2), Math.max(job.ops.fadeOut || 0, job.ops.edge || 0));

      // 書いている途中は .part。できあがってから .f32 に名前を変える(途中で落ちても素材と間違えない)
      const canMove = typeof FileSystemFileHandle !== 'undefined' && typeof FileSystemFileHandle.prototype.move === 'function';
      const tmpName = out.outId + (canMove ? '.part' : '.f32');
      const fh = await dir.getFileHandle(tmpName, { create: true });
      const h = await fh.createSyncAccessHandle();
      opened.push({ h, name: tmpName });
      h.truncate(0);
      const step = Math.max(1, Math.round(sr / 10));
      const peaks = [];
      let pAcc = 0, pN = 0;
      for (let o = 0; o < n; o += CHUNK) {
        const len = Math.min(CHUNK, n - o);
        let x;
        if (!job.ops.reverse) x = await read(s + o, s + o + len);
        else {
          const y = await read(en - o - len, en - o);
          x = new Float32Array(y.length);
          for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) x[i * ch + c] = y[(len - 1 - i) * ch + c];
        }
        for (let i = 0; i < len; i++) {
          const k = o + i;
          let g = gain;
          if (k < fin) g *= curve(k / fin);
          if (k >= n - fout) g *= curve((n - 1 - k) / fout);
          let m = 0;
          for (let c = 0; c < ch; c++) {
            const v = x[i * ch + c] * g;
            x[i * ch + c] = v;
            const a = v < 0 ? -v : v; if (a > m) m = a;
          }
          if (m > pAcc) pAcc = m;
          if (++pN >= step) { peaks.push(Math.min(255, Math.round(pAcc * 255))); pAcc = 0; pN = 0; }
        }
        const wrote = h.write(x, { at: o * fb });
        if (wrote !== x.byteLength) throw new Error('書き込みが途中で止まりました(空き容量を確認してください)');
        doneFrames += len;
        const now = Date.now();
        if (now - lastPost > 500) { lastPost = now; self.postMessage({ type: 'progress', ratio: doneFrames / allFrames }); }
      }
      if (pN > 0) peaks.push(Math.min(255, Math.round(pAcc * 255)));
      h.flush(); h.close(); opened.pop();
      if (canMove) await fh.move(out.outId + '.f32');
      results.push({ outId: out.outId, frames: n, peaks, start: s, end: en });
    }
    self.postMessage({ type: 'done', results });
  } catch (err) {
    for (const o of opened) {
      try { o.h.close(); } catch (x) { /* 閉じ済み */ }
      try { const root = await navigator.storage.getDirectory(); await (await root.getDirectoryHandle('takes')).removeEntry(o.name); } catch (x) { /* 起動時の掃除に任せる */ }
    }
    self.postMessage({ type: 'error', message: (err && (err.name + ': ' + err.message)) || String(err) });
  }
};
