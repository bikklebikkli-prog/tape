// 録音データ(32bit float、チャンネル交互)を OPFS の takes/ に保存する。
// 長い録音でもメモリを使いすぎないよう、全体を一度に読まない
async function dir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('takes', { create: true });
}

// ディスク上のデータを指す File(中身はまだ読まない)。無ければ null
export async function getTakeFile(id) {
  try {
    return await (await (await dir()).getFileHandle(id + '.f32')).getFile();
  } catch (e) {
    if (e.name === 'NotFoundError') return null;
    throw e;
  }
}

export async function takeFileSize(id) {
  const f = await getTakeFile(id);
  return f ? f.size : -1;
}

// 波形の概略(0.1秒ごとの最大値 0〜255)を、8MB ずつ読みながら作る
export async function peaksFromFile(file, channels, sampleRate) {
  const frameBytes = 4 * channels;
  const step = Math.max(1, Math.round(sampleRate / 10));
  const chunkFrames = Math.floor((8 * 1024 * 1024) / frameBytes / step) * step;
  const total = Math.floor(file.size / frameBytes);
  const out = [];
  for (let f0 = 0; f0 < total; f0 += chunkFrames) {
    const f1 = Math.min(total, f0 + chunkFrames);
    const a = new Float32Array(await file.slice(f0 * frameBytes, f1 * frameBytes).arrayBuffer());
    for (let i = 0; i < a.length; i += step * channels) {
      let m = 0;
      const end = Math.min(a.length, i + step * channels);
      for (let k = i; k < end; k++) { const x = a[k] < 0 ? -a[k] : a[k]; if (x > m) m = x; }
      out.push(Math.min(255, Math.round(m * 255)));
    }
  }
  return out;
}

export async function deleteTakeFile(id) {
  try { await (await dir()).removeEntry(id + '.f32'); }
  catch (e) { if (e.name !== 'NotFoundError') throw e; }
}

export async function deleteFileNamed(name) {
  try { await (await dir()).removeEntry(name); } catch (e) { if (e.name !== 'NotFoundError') throw e; }
}

export async function listTakeFiles() {
  const names = [];
  for await (const [name] of (await dir()).entries()) names.push(name);
  return names;
}
