// チェーンの計算係(module worker)。区間を読み、モジュールを上から順にかけて、ファイルに書く
// job: { kind: 'preview' | 'make', srcId, channels, sampleRate,
//        outputs: [{ outId, start, end, marks }], pre: { edge, snap, reverse }, post: { fadeIn, fadeOut, normalize },
//        chain: [resolve() の結果], tear: { id, channels, sampleRate, frames } | null, maxIn, maxOut }
import * as T from './dsp/time.js';
import * as M from './dsp/media.js';
import * as S from './dsp/struct.js';
import { rng, planesOf, lenOf, resample } from './dsp/util.js';

const FN = { pitch: T.pitch, stretch: T.stretch, grain: T.grain, loop: T.loop, reverse: T.reverse, curve: T.curve, tape: M.tape, cut: S.cut, layer: S.layer };

// 途中の段の結果を覚えておく(試聴のとき)。後ろのモジュールだけ変えたら、前の段は計算し直さない
const CACHE_MAX = 96 * 1024 * 1024; // バイト(スマホのメモリを使いすぎない)
let cache = []; // { key, planes, marks, bytes }
const bytesOf = (planes) => planes.reduce((a, x) => a + x.byteLength, 0);
function remember(key, planes, marks, pos) {
  const b = bytesOf(planes);
  if (b > CACHE_MAX / 2) return;
  cache = cache.filter((c) => c.key !== key);
  cache.push({ key, planes, marks, pos, bytes: b });
  let total = cache.reduce((a, c) => a + c.bytes, 0);
  while (total > CACHE_MAX && cache.length) total -= cache.shift().bytes; // 古いものから捨てる
}
function recall(key) {
  const i = cache.findIndex((c) => c.key === key);
  if (i < 0) return null;
  const c = cache[i];
  cache.splice(i, 1); cache.push(c); // 最近使った印
  return c;
}

let current = 0;
self.onmessage = (e) => {
  const id = e.data.id || 0;
  current = id;
  const post = self.postMessage.bind(self);
  run(e.data, (msg) => post(Object.assign({ id }, msg))).catch((err) => post({ id, type: 'error', message: (err && (err.message || err.name)) || String(err) }));
};

async function readRange(file, ch, s, e) {
  const x = new Float32Array(await file.slice(s * 4 * ch, e * 4 * ch).arrayBuffer());
  const n = Math.floor(x.length / ch), planes = planesOf(ch, n);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) planes[c][i] = x[i * ch + c];
  return planes;
}

async function run(job, send) {
  const useCache = job.kind === 'preview';
  const root = await navigator.storage.getDirectory();
  const takes = await root.getDirectoryHandle('takes');
  const src = await (await takes.getFileHandle(job.srcId + '.f32')).getFile();
  const ch = job.channels, sr = job.sampleRate, total = Math.floor(src.size / (4 * ch));
  const outDir = job.kind === 'preview' ? await root.getDirectoryHandle('preview', { create: true }) : takes;
  // 引き裂き用の別素材(先頭から最大60秒)
  let tear = null;
  if (job.tear) {
    try {
      const tf = await (await takes.getFileHandle(job.tear.id + '.f32')).getFile();
      const tn = Math.min(job.tear.frames, Math.floor(tf.size / (4 * job.tear.channels)), sr * 60);
      let tp = await readRange(tf, job.tear.channels, 0, tn);
      if (job.tear.sampleRate && job.tear.sampleRate !== sr) tp = resample(tp, job.tear.sampleRate / sr); // 高さが変わらないように
      tear = Array.from({ length: ch }, (_, c) => tp[c % tp.length]);
    } catch (err) { tear = null; }
  }
  const results = [];
  const nOut = job.outputs.length;
  for (let j = 0; j < nOut; j++) {
    const o = job.outputs[j];
    const prog = (a, b) => (r) => send({ type: 'progress', ratio: (j + a + (b - a) * Math.max(0, Math.min(1, r))) / nOut });
    let s = Math.max(0, Math.min(total, o.start)), en = Math.max(s, Math.min(total, o.end));
    if (en - s > job.maxIn) en = s + job.maxIn;
    // 90°: 切り口をゼロクロスへ(端では寄せない)
    if (job.pre.snap) {
      const near = async (pos) => {
        const w = Math.round(sr * 0.005), a = Math.max(0, pos - w), b = Math.min(total, pos + w);
        const x = await readRange(src, ch, a, b);
        let best = pos, bd = Infinity;
        for (let i = 1; i < lenOf(x); i++) {
          let v0 = 0, v1 = 0; for (let c = 0; c < ch; c++) { v0 += x[c][i - 1]; v1 += x[c][i]; }
          if ((v0 <= 0 && v1 > 0) || (v0 >= 0 && v1 < 0)) { const d = Math.abs(a + i - pos); if (d < bd) { bd = d; best = a + i; } }
        }
        return best;
      };
      if (s > 0) s = await near(s);
      if (en < total) en = await near(en);
    }
    let planes = await readRange(src, ch, s, en);
    if (!lenOf(planes)) { results.push({ outId: o.outId, frames: 0, start: s, end: en }); continue; }
    // 下ごしらえ: 切り口のフェード、反転
    edge(planes, job.pre.edge);
    if (job.pre.reverse) planes = planes.map((x) => x.slice().reverse());
    // チェーン
    const mods = job.chain, per = 0.9 / Math.max(1, mods.length);
    // 次がループ(始まり0)なら、その前のモジュールはループに要る長さだけ作れば足りる(ドローン化などが速くなる)
    // 長さを決めても頭の部分が変わらないモジュール(伸縮・ピッチ・速度カーブ)だけ。終わりのフェードが届かないよう2秒の余裕
    const PREFIX_SAFE = { stretch: 1, pitch: 1, curve: 1 };
    const caps = mods.map((m, k) => {
      const nx = mods[k + 1];
      if (PREFIX_SAFE[m.type] && nx && nx.type === 'loop' && !nx.params.start) return Math.min(job.maxOut, Math.round(nx.params.len * sr) + Math.round(nx.params.xf * sr) + 2 * sr);
      return job.maxOut;
    });
    // 時刻の対応表(0.01秒ごとに、元の素材のどのフレームか)。再生中の位置を元の波形に出すため
    const step = Math.round(sr / 100), n0 = lenOf(planes);
    let pos = new Float32Array(Math.ceil(n0 / step));
    for (let q = 0; q < pos.length; q++) pos[q] = job.pre.reverse ? en - 1 - q * step : s + q * step;
    const follow = (local, nIn, nOut) => {
      const m = local || new Float32Array(Math.ceil(nOut / step)).map((_, q) => (q * step * nIn) / Math.max(1, nOut));
      const np = new Float32Array(m.length);
      for (let q = 0; q < m.length; q++) {
        const v = m[q];
        if (v < 0) { np[q] = -1; continue; }
        const u = v / step, a = Math.floor(u), f = u - a, pa = pos[Math.min(pos.length - 1, a)], pb = pos[Math.min(pos.length - 1, a + 1)];
        np[q] = pa < 0 || pb < 0 ? pa : pa + (pb - pa) * f;
      }
      pos = np;
    };
    let marks = (o.marks || []).map((x) => x - s); // 印が使えるのは、長さが変わるまで
    if (job.pre.reverse) marks = marks.map((x) => lenOf(planes) - x).reverse();
    // 覚えている段のうち、いちばん後ろから始める
    const keyOf = (k) => JSON.stringify([job.srcId, total, s, en, job.pre, o.marks || [], j, mods.slice(0, k + 1), caps.slice(0, k + 1)]);
    let k0 = 0;
    if (useCache) for (let k = mods.length - 1; k >= 0; k--) {
      const c = recall(keyOf(k));
      if (c) { planes = c.planes; marks = c.marks; pos = c.pos; k0 = k + 1; break; }
    }
    for (let k = k0; k < mods.length; k++) {
      const m = mods[k], fn = FN[m.type];
      if (!fn) continue;
      const ctx = {
        sr, step, rng: rng(m.seed + j * 7919), seed: m.seed + j * 7919, progress: prog(0.05 + k * per, 0.05 + (k + 1) * per),
        marks, maxOut: caps[k], tear, index: j
      };
      const before = lenOf(planes);
      planes = fn(planes, m.params, ctx);
      follow(ctx.map, before, lenOf(planes));
      if (lenOf(planes) !== before || m.type === 'cut') marks = [];
      else if (m.type === 'reverse' && m.params.mode === 'all') marks = marks.map((x) => before - x).reverse();
      if (lenOf(planes) > job.maxOut) planes = planes.map((x) => x.slice(0, job.maxOut));
      if (pos.length > Math.ceil(lenOf(planes) / step)) pos = pos.slice(0, Math.ceil(lenOf(planes) / step));
      if (useCache) remember(keyOf(k), planes, marks, pos);
      if (!lenOf(planes)) break;
    }
    // 覚えた結果を仕上げで書き換えないよう、写してから仕上げる
    if (useCache && mods.length) planes = planes.map((x) => x.slice());
    const n = lenOf(planes);
    // 仕上げ: フェード、ノーマライズ
    fade(planes, Math.round(job.post.fadeIn), Math.round(job.post.fadeOut));
    let peak = 0;
    for (const x of planes) for (let i = 0; i < n; i++) { const a = x[i] < 0 ? -x[i] : x[i]; if (a > peak) peak = a; }
    if (job.post.normalize && peak > 1e-6) {
      const g = Math.min(0.98 / peak, 16);
      for (const x of planes) for (let i = 0; i < n; i++) x[i] *= g;
      peak *= g;
    }
    // 書く(作るときは .part に書いてから名前を変える)
    const canMove = typeof FileSystemFileHandle !== 'undefined' && typeof FileSystemFileHandle.prototype.move === 'function';
    const tmp = job.kind === 'make' && canMove ? o.outId + '.part' : o.outId + '.f32';
    const fh = await outDir.getFileHandle(tmp, { create: true });
    const h = await fh.createSyncAccessHandle();
    const peaks = new Uint8Array(Math.ceil(n / Math.round(sr / 10)));
    try {
      h.truncate(0);
      const B = 48000, buf = new Float32Array(B * ch);
      const pstep = Math.round(sr / 10);
      for (let f = 0; f < n; f += B) {
        const len = Math.min(B, n - f);
        for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) {
          const v = planes[c][f + i];
          buf[i * ch + c] = v;
          const a = v < 0 ? -v : v, pi = Math.floor((f + i) / pstep), pv = Math.min(255, Math.round(Math.min(1, a) * 255));
          if (pv > peaks[pi]) peaks[pi] = pv;
        }
        const view = len === B ? buf : buf.subarray(0, len * ch);
        if (h.write(view, { at: f * 4 * ch }) !== view.byteLength) throw new Error('書き込みが途中で止まりました(空き容量を確認してください)');
      }
      h.flush();
    } finally { h.close(); }
    if (tmp.endsWith('.part')) await fh.move(o.outId + '.f32');
    results.push({ outId: o.outId, frames: n, start: s, end: en, peaks, peak, tmap: pos, tstep: step });
    send({ type: 'progress', ratio: (j + 1) / nOut });
  }
  send({ type: 'done', results });
}

function edge(planes, f) {
  const n = lenOf(planes);
  f = Math.min(Math.round(f), n >> 1);
  if (f <= 0) return;
  for (const x of planes) for (let i = 0; i < f; i++) { const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / f); x[i] *= g; x[n - 1 - i] *= g; }
}
function fade(planes, fi, fo) {
  const n = lenOf(planes);
  fi = Math.min(fi, n >> 1); fo = Math.min(fo, n >> 1);
  for (const x of planes) {
    for (let i = 0; i < fi; i++) x[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fi);
    for (let i = 0; i < fo; i++) x[n - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fo);
  }
}
