// 10分×5本のステム録音を想定した、端末内(OPFS)への書き込み速さの試験。終わったら必ず消す
self.onmessage = async (e) => {
  const { seconds, files } = e.data;
  const chunkBytes = 48000 * 2 * 3 / 10; // 0.1秒分(48kHz/ステレオ/24bit)
  const handles = [];
  let root = null;
  const cleanup = async () => {
    for (const h of handles) { try { h.close(); } catch (x) { /* 閉じ済み */ } }
    if (root) { try { await root.removeEntry('probe-test', { recursive: true }); } catch (x) { /* 無ければよい */ } }
  };
  try {
    root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('probe-test', { create: true });
    for (let i = 0; i < files; i++) {
      const fh = await dir.getFileHandle('stem' + i + '.raw', { create: true });
      const ah = await fh.createSyncAccessHandle();
      ah.truncate(0);
      handles.push(ah);
    }
    const buf = new Uint8Array(chunkBytes);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31) & 255;
    const steps = seconds * 10;
    let written = 0;
    const t0 = performance.now();
    for (let k = 0; k < steps; k++) {
      for (const h of handles) written += h.write(buf, { at: k * chunkBytes });
    }
    for (const h of handles) h.flush();
    const ms = performance.now() - t0;
    let size = 0;
    for (const h of handles) size += h.getSize();
    await cleanup();
    self.postMessage({ ms, bytes: steps * chunkBytes * files, written, size });
  } catch (err) {
    await cleanup();
    self.postMessage({ error: (err && (err.name + ': ' + err.message)) || String(err) });
  }
};
