// 録音データ(32bit float、チャンネル交互)を OPFS の takes/ に保存する
async function dir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('takes', { create: true });
}

export async function takeFileSize(id) {
  try {
    const fh = await (await dir()).getFileHandle(id + '.f32');
    return (await fh.getFile()).size;
  } catch (e) {
    if (e.name === 'NotFoundError') return -1;
    throw e;
  }
}

// チャンネルごとの Float32Array に戻す
export async function readTake(id, channels) {
  const fh = await (await dir()).getFileHandle(id + '.f32');
  const buf = await (await fh.getFile()).arrayBuffer();
  const all = new Float32Array(buf, 0, Math.floor(buf.byteLength / 4));
  const frames = Math.floor(all.length / channels);
  if (channels === 1) return [all.subarray(0, frames)];
  const planes = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0, p = 0; i < frames; i++) for (let c = 0; c < channels; c++) planes[c][i] = all[p++];
  return planes;
}

export async function deleteTakeFile(id) {
  try { await (await dir()).removeEntry(id + '.f32'); }
  catch (e) { if (e.name !== 'NotFoundError') throw e; }
}

export async function listTakeFiles() {
  const names = [];
  for await (const [name] of (await dir()).entries()) names.push(name);
  return names;
}
