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
  if (end - start < 0.1 * sr) throw new Error('区間が短すぎます(0.1秒以上にしてください)');
  const xf = Math.max(8, Math.min(Math.round(XF * sr), Math.floor((end - start) / 4)));
  // 継ぎ目: 区間の手前(なければ後ろ)の音とクロスフェードする
  const pre = start >= xf, post = !pre && end + xf <= total;
  const a = pre ? start - xf : start, b = post ? end + xf : end;
  let [L, R] = await readFrames(file, ch, a, b);
  // 速さ(サンプリング周波数)の変換は継ぎ目を作る前に。後で変換すると継ぎ目に小さなクリックが出る
  let x = xf;
  if (Math.abs(sr - rate) > 1) { [L, R] = resample([L, R], sr / rate); x = Math.max(4, Math.round((xf * rate) / sr)); }
  const seam = (X) => {
    const xf = x;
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
  return { L, R, frames: L.length, seconds: L.length / rate };
}

// ---------- 録音を FIELD の棚に入れる ----------
const dateKey = (d) => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
export async function nextLoopCode(d = new Date()) {
  const prefix = 'LP_' + dateKey(d) + '_';
  let max = 0;
  for (const t of await listTakes()) if (t.code && t.code.startsWith(prefix)) { const k = parseInt(t.code.slice(prefix.length), 10); if (k > max) max = k; }
  // まだ棚に入っていない録音(落ちて残ったもの)とも番号がぶつからないように
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('loop-rec');
    for await (const [name, h] of dir.entries()) {
      if (!name.endsWith('.json')) continue;
      try { const c = JSON.parse(await (await h.getFile()).text()).codeBase || ''; if (c.startsWith(prefix)) { const k = parseInt(c.slice(prefix.length), 10); if (k > max) max = k; } } catch (e) { /* 壊れた情報 */ }
    }
  } catch (e) { /* 置き場がまだない */ }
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

// info: { base, codeBase, sampleRate, createdAt, peaks[5], used[5], memo[5] }
// 1本ずつ: ① 棚に「録音中」で登録 → ② ファイルを移す → ③「済み」にする。
// 途中で落ちても、FIELD の起動時の点検(録音中の復元)か、次に LOOP を開いたときの復元で棚に入る
export async function shelveRecording(info) {
  const root = await navigator.storage.getDirectory();
  const src = await root.getDirectoryHandle('loop-rec', { create: true });
  const dst = await root.getDirectoryHandle('takes', { create: true });
  const made = [];
  const has = async (dir, name) => { try { return await (await dir.getFileHandle(name)).getFile(); } catch (e) { return null; } };
  for (let k = 0; k < STEMS.length; k++) {
    const name = info.base + '_' + STEMS[k] + '.f32', id = 'lp' + info.base + '_' + STEMS[k];
    if (!info.used[k]) { await src.removeEntry(name).catch(() => {}); continue; } // 復元のときは、中身のないものだけがここに来る
    const work = async () => {
      const old = await getTake(id);
      const sf = await has(src, name);
      if (old && old.status === 'done') { if (sf) await src.removeEntry(name).catch(() => {}); return true; } // もう入っている
      const rec = {
        id, code: info.codeBase + '_' + STEMS[k], createdAt: info.createdAt + (STEMS.length - 1 - k), mode: 'loop', sampleRate: info.sampleRate, channels: 2,
        frames: 0, markers: [], memo: info.memo[k], status: 'recording', degrade: 0, worked: true, source: 'loop'
      };
      if (sf) {
        if (!sf.size) { await src.removeEntry(name).catch(() => {}); return false; }
        await putTake(rec);
        await moveInto(src, name, dst, id + '.f32');
      }
      const df = await has(dst, id + '.f32');
      if (!df || !df.size) return false;
      rec.frames = Math.floor(df.size / 8);
      let peaks = info.peaks && info.peaks[k];
      if (!peaks || !peaks.length) peaks = await peaksFromFile(df, 2, info.sampleRate).catch(() => new Uint8Array(0));
      await putPeaks(id, peaks);
      rec.status = 'done';
      await putTake(rec);
      return true;
    };
    // FIELD の起動時の点検が、登録前のファイルを「迷子」と思わないよう、鍵を持って移す
    const ok = navigator.locks ? await navigator.locks.request('rec-' + id, work) : await work();
    if (ok) made.push(id);
  }
  await src.removeEntry(info.base + '.json').catch(() => {});
  return made;
}

// 落ちて残った録音を棚に入れる(次に開いたとき)
export async function recoverRecordings(isBusy) {
  const root = await navigator.storage.getDirectory();
  let dir;
  try { dir = await root.getDirectoryHandle('loop-rec'); } catch (e) { return 0; }
  const metas = [];
  for await (const [name, h] of dir.entries()) if (name.endsWith('.json') && h.kind === 'file') metas.push(h);
  let count = 0;
  for (const h of metas) {
    try {
      const meta = JSON.parse(await (await h.getFile()).text());
      if (isBusy && isBusy(meta.base)) continue;
      const sizes = [];
      for (const s of STEMS) { try { sizes.push((await (await dir.getFileHandle(meta.base + '_' + s + '.f32')).getFile()).size); } catch (e) { sizes.push(0); } }
      // 移し終わったものも含めて、残っているものだけ棚に入れる(全体が先に移っていても、ステムは消さない)
      const used = [];
      for (let k = 0; k < STEMS.length; k++) {
        let moved = false;
        if (!sizes[k]) { try { moved = (await (await (await root.getDirectoryHandle('takes')).getFileHandle('lp' + meta.base + '_' + STEMS[k] + '.f32')).getFile()).size > 0; } catch (e) { moved = false; } }
        used.push(sizes[k] > 0 || moved);
      }
      const made = await shelveRecording({ ...meta, peaks: null, used, memo: STEMS.map((s) => 'ループ ' + (s === 'mix' ? '全体' : s) + '(復元)') });
      if (made.length) count++;
    } catch (e) { /* 次回 */ }
  }
  return count;
}

export async function storageFree() {
  try { const e = await navigator.storage.estimate(); return Math.max(0, (e.quota || 0) - (e.usage || 0)); } catch (e) { return Infinity; }
}
