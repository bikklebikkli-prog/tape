// FIELD とのつながり: 棚のカセットを読む・ループ用に切り出す・録音を棚に入れる
// FIELD と同じ場所(同じオリジン)で動くので、FIELD のデータベースとファイルをそのまま使う
import { listTakes, getTake, getPeaks, putTake, putPeaks, getSetting, putSetting } from '../../field/lib/db.js';
import { getTakeFile, peaksFromFile } from '../../field/lib/store.js';
import { resample } from '../../field/lib/dsp/util.js';

export { listTakes, getTake, getPeaks, getSetting, putSetting, getTakeFile };

export const MAX_LOOP = 30;   // 秒。1本あたりの最長(安定のため)
export const XF = 0.02;       // 秒。ループの継ぎ目のクロスフェード

export async function materials() {
  return (await listTakes()).filter((t) => t.status === 'done' && t.frames > 0);
}

async function readFrames(file, ch, a, b) {
  const x = new Float32Array(await file.slice(a * 4 * ch, b * 4 * ch).arrayBuffer());
  const n = Math.floor(x.length / ch), L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = x[i * ch]; R[i] = x[i * ch + (ch > 1 ? 1 : 0)]; }
  return [L, R];
}

// 区間をループ用に読み込む。ステレオにそろえ、再生の周波数に合わせ、継ぎ目をなめらかにする
export async function loadRegion(take, start, end, rate) {
  const file = await getTakeFile(take.id);
  if (!file) throw new Error('録音データが見つかりません');
  const sr = take.sampleRate, ch = take.channels, total = Math.min(take.frames, Math.floor(file.size / (4 * ch)));
  start = Math.max(0, Math.min(total - 1, Math.round(start)));
  end = Math.max(start + 1, Math.min(total, Math.round(end), start + MAX_LOOP * sr));
  const xf = Math.max(8, Math.min(Math.round(XF * sr), Math.floor((end - start) / 4)));
  // 継ぎ目: 区間の手前(なければ後ろ)の音とクロスフェードする
  const pre = start >= xf, post = !pre && end + xf <= total;
  const a = pre ? start - xf : start, b = post ? end + xf : end;
  let [L, R] = await readFrames(file, ch, a, b);
  const seam = (X) => {
    if (pre) { // [手前xf | 区間]: 区間の終わり xf を、手前の xf と混ぜる → 終わりから頭へ自然につながる
      const y = X.slice(xf), n = y.length;
      for (let i = 0; i < xf; i++) { const u = (i + 0.5) / xf; y[n - xf + i] = y[n - xf + i] * Math.cos((u * Math.PI) / 2) + X[i] * Math.sin((u * Math.PI) / 2); }
      return y;
    }
    if (post) { // [区間 | 後ろxf]: 区間の頭 xf に、後ろの xf を混ぜる
      const n = X.length - xf, y = X.slice(0, n);
      for (let i = 0; i < xf; i++) { const u = (i + 0.5) / xf; y[i] = y[i] * Math.sin((u * Math.PI) / 2) + X[n + i] * Math.cos((u * Math.PI) / 2); }
      return y;
    }
    // どちらも無い(素材がちょうど区間の長さ): 少し短くして、頭と終わりを混ぜる
    const n = X.length - xf, y = X.slice(0, n);
    for (let i = 0; i < xf; i++) { const u = (i + 0.5) / xf; y[i] = y[i] * Math.sin((u * Math.PI) / 2) + X[n + i] * Math.cos((u * Math.PI) / 2); }
    return y;
  };
  L = seam(L); R = seam(R);
  if (Math.abs(sr - rate) > 1) [L, R] = resample([L, R], sr / rate);
  return { L, R, frames: L.length, seconds: L.length / rate };
}

// ---------- 録音を FIELD の棚に入れる ----------
const dateKey = (d) => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
export async function nextLoopCode(d = new Date()) {
  const prefix = 'LP_' + dateKey(d) + '_';
  let max = 0;
  for (const t of await listTakes()) if (t.code && t.code.startsWith(prefix)) { const k = parseInt(t.code.slice(prefix.length), 10); if (k > max) max = k; }
  return prefix + String(max + 1).padStart(3, '0');
}
export const STEMS = ['mix', 'L1', 'L2', 'L3', 'L4'];

async function moveInto(srcDir, name, dstDir, newName) {
  const fh = await srcDir.getFileHandle(name);
  if (typeof fh.move === 'function') { await fh.move(dstDir, newName); return; }
  // move が無いときは写してから消す
  const f = await fh.getFile(), w = await (await dstDir.getFileHandle(newName, { create: true })).createWritable();
  for (let o = 0; o < f.size; o += 8 << 20) await w.write(await f.slice(o, o + (8 << 20)).arrayBuffer());
  await w.close();
  await srcDir.removeEntry(name);
}

// info: { base, codeBase, sampleRate, createdAt, frames, peaks[5], used[5], memo[5] }
export async function shelveRecording(info) {
  const root = await navigator.storage.getDirectory();
  const src = await root.getDirectoryHandle('loop-rec', { create: true });
  const dst = await root.getDirectoryHandle('takes', { create: true });
  const made = [];
  for (let k = 0; k < STEMS.length; k++) {
    const name = info.base + '_' + STEMS[k] + '.f32';
    if (!info.used[k] || info.frames <= 0) { await src.removeEntry(name).catch(() => {}); continue; }
    const id = 'lp' + info.base + '_' + STEMS[k];
    // FIELD の起動時の掃除が、登録前のファイルを「迷子」と思わないよう、鍵を持って移す
    const work = async () => {
      await moveInto(src, name, dst, id + '.f32');
      let peaks = info.peaks && info.peaks[k];
      if (!peaks || !peaks.length) peaks = await peaksFromFile(await (await dst.getFileHandle(id + '.f32')).getFile(), 2, info.sampleRate);
      await putPeaks(id, peaks);
      await putTake({
        id, code: info.codeBase + '_' + STEMS[k], createdAt: info.createdAt + (STEMS.length - 1 - k), mode: 'loop', sampleRate: info.sampleRate, channels: 2,
        frames: info.frames, markers: [], memo: info.memo[k], status: 'done', degrade: 0, worked: true, source: 'loop'
      });
    };
    if (navigator.locks) await navigator.locks.request('rec-' + id, work); else await work();
    made.push(id);
  }
  await src.removeEntry(info.base + '.json').catch(() => {});
  return made;
}

// 落ちて残った録音を棚に入れる(次に開いたとき)
export async function recoverRecordings(isBusy) {
  const root = await navigator.storage.getDirectory();
  let dir;
  try { dir = await root.getDirectoryHandle('loop-rec'); } catch (e) { return 0; }
  let count = 0;
  for await (const [name, h] of dir.entries()) {
    if (!name.endsWith('.json') || h.kind !== 'file') continue;
    try {
      const meta = JSON.parse(await (await h.getFile()).text());
      if (isBusy && isBusy(meta.base)) continue;
      const sizes = [];
      for (const s of STEMS) { try { sizes.push((await (await dir.getFileHandle(meta.base + '_' + s + '.f32')).getFile()).size); } catch (e) { sizes.push(0); } }
      const frames = Math.floor(Math.min(...sizes.filter((x) => x > 0).concat([sizes[0]])) / 8);
      await shelveRecording({ ...meta, frames, peaks: null, used: sizes.map((x) => x > 0 && frames > 0), memo: STEMS.map((s) => 'ループ ' + (s === 'mix' ? '全体' : s) + '(復元)') });
      count++;
    } catch (e) { /* 次回 */ }
  }
  return count;
}

export async function storageFree() {
  try { const e = await navigator.storage.estimate(); return Math.max(0, (e.quota || 0) - (e.usage || 0)); } catch (e) { return Infinity; }
}
