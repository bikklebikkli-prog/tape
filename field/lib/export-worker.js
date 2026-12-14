// 書き出し係: 録音(32bit float)を読み、サンプリング周波数・チャンネル・ビット数を変えて WAV を書く。
// 少しずつ読んで少しずつ書くので、1時間の素材でもメモリを使いすぎない。
// job: { dir, items: [{ srcId, name, channels, sampleRate, frames }], opts: { rate, bits, ch, tame } }
// ch: 1 / 2 / 'keep'。tame: 音が大きすぎたら下げる
const READ = 65536;   // 一度に読むフレーム数
const BLOCK = 16384;  // 一度に書くフレーム数
let cancelled = false;

self.onmessage = (e) => {
  if (e.data && e.data.type === 'cancel') { cancelled = true; return; }
  run(e.data).catch((err) => self.postMessage({ type: 'error', message: msg(err) }));
};
const msg = (err) => (err && (err.name ? err.name + ': ' : '') + (err.message || '')) || String(err);

async function run(job) {
  cancelled = false;
  // 生きている知らせ。書き終わりの仕上げ(USB へのコピー)で長く黙っても、落ちたと思われないように
  const ping = setInterval(() => self.postMessage({ type: 'ping' }), 5000);
  try { await runItems(job); } finally { clearInterval(ping); }
}
async function runItems(job) {
  const root = await navigator.storage.getDirectory();
  const takes = await root.getDirectoryHandle('takes');
  const total = job.items.reduce((a, it) => a + it.frames, 0) || 1;
  let before = 0, last = 0;
  const results = [];
  for (let i = 0; i < job.items.length; i++) {
    const it = job.items[i];
    if (cancelled) { results.push({ srcId: it.srcId, ok: false, cancelled: true }); continue; }
    try {
      const r = await one(it, takes, job.dir, job.opts, (f) => {
        const now = Date.now();
        if (now - last > 250) { last = now; self.postMessage({ type: 'progress', item: i, ratio: (before + f) / total }); }
      });
      results.push(Object.assign({ srcId: it.srcId, ok: true }, r));
    } catch (err) {
      results.push({ srcId: it.srcId, ok: false, cancelled: cancelled, message: msg(err) });
    }
    before += it.frames;
    self.postMessage({ type: 'progress', item: i + 1, ratio: before / total });
  }
  self.postMessage({ type: 'done', results });
}

// 同じ名前があれば -2, -3… を付ける(上書きしない)
async function freeName(dir, name) {
  const dot = name.lastIndexOf('.');
  const stem = name.slice(0, dot), ext = name.slice(dot);
  for (let k = 1; k < 1000; k++) {
    const n = k === 1 ? name : stem + '-' + k + ext;
    try { await dir.getFileHandle(n); } catch (e) { if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') return n; throw e; }
  }
  throw new Error('同じ名前のファイルが多すぎます');
}

async function one(it, takes, dir, opts, progress) {
  const src = await (await takes.getFileHandle(it.srcId + '.f32')).getFile();
  const inCh = it.channels, fb = 4 * inCh;
  const n = Math.min(it.frames, Math.floor(src.size / fb));
  if (n <= 0) throw new Error('中身がありません');
  const outCh = opts.ch === 'keep' ? inCh : opts.ch;
  const wc = outCh === 1 ? 1 : inCh; // 変換の途中のチャンネル数(モノにするなら先に混ぜて軽くする)
  const rs = makeResampler(it.sampleRate, opts.rate);
  const outN = rs ? Math.floor((n * rs.p) / rs.q) : n;
  const bytes = opts.bits / 8;
  if (outN < 1) throw new Error('短すぎて書き出せません');
  if (44 + outN * outCh * bytes > 0xFFFFFFFF) throw new Error('4GB を超えるので書き出せません(区間を切ってから渡してください)');

  // 音が大きすぎるなら下げる(変換で少し大きくなる分も見込む)
  let gain = 1;
  if (opts.tame) {
    let peak = 0;
    for (let f = 0; f < n; f += READ) {
      const x = new Float32Array(await src.slice(f * fb, Math.min(n, f + READ) * fb).arrayBuffer());
      for (let i = 0; i < x.length; i++) { const a = x[i] < 0 ? -x[i] : x[i]; if (a > peak) peak = a; }
      progress(0); // 生きている知らせ(大きさを調べている間)
      if (cancelled) throw new Error('中止しました');
    }
    const ceil = rs ? 0.97 : 0.999;
    if (peak > ceil) gain = (ceil * 0.98) / peak;
  }

  const name = await freeName(dir, it.name);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable({ keepExistingData: false });
  let clipped = 0;
  try {
    const head = new ArrayBuffer(44);
    header(new DataView(head), opts.rate, outCh, opts.bits, outN);
    await w.write(head);

    const out = new Uint8Array(BLOCK * outCh * bytes);
    let o = 0, written = 0;
    let ready = []; // 書く順番を待っているかたまり
    const flush = async () => { for (const b of ready) await w.write(b); ready = []; };
    const emit = (frame /* 長さ wc の値 */) => {
      for (let c = 0; c < outCh; c++) {
        let x = frame[wc === 1 ? 0 : c] * gain;
        if (x > 1 || x < -1) { clipped++; x = x > 1 ? 1 : -1; }
        if (opts.bits === 16) {
          let v = Math.round(x * 32767 + (Math.random() - Math.random())); // TPDF ディザ
          v = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
          out[o++] = v & 255; out[o++] = (v >> 8) & 255;
        } else {
          let v = Math.round(x * 8388607);
          v = v > 8388607 ? 8388607 : v < -8388608 ? -8388608 : v;
          out[o++] = v & 255; out[o++] = (v >> 8) & 255; out[o++] = (v >> 16) & 255;
        }
      }
      if (o === out.length) { ready.push(out.slice(0)); o = 0; }
      written++;
    };
    const frame = new Float32Array(wc);

    // 入力を読む: wc チャンネルの平面にする
    let inPos = 0;
    const readChunk = async () => {
      const f1 = Math.min(n, inPos + READ);
      const x = new Float32Array(await src.slice(inPos * fb, f1 * fb).arrayBuffer());
      const len = f1 - inPos;
      const planes = Array.from({ length: wc }, () => new Float32Array(len));
      for (let i = 0; i < len; i++) {
        if (wc === 1) { let s = 0; for (let c = 0; c < inCh; c++) s += x[i * inCh + c]; planes[0][i] = s / inCh; }
        else for (let c = 0; c < wc; c++) planes[c][i] = x[i * inCh + c];
      }
      inPos = f1;
      return planes;
    };

    if (!rs) {
      while (inPos < n) {
        const pl = await readChunk();
        for (let i = 0; i < pl[0].length; i++) { for (let c = 0; c < wc; c++) frame[c] = pl[c][i]; emit(frame); }
        await flush();
        progress(inPos);
        if (cancelled) throw new Error('中止しました');
      }
    } else {
      // 窓付き sinc による変換(折り返しを防ぐ低域フィルター込み)。前後を0で埋めて、境目の判定をなくす
      const { p, q, half, taps, table } = rs;
      let bufStart = -half;            // buf[0] が指す入力の位置
      let buf = Array.from({ length: wc }, () => new Float32Array(half));
      let ended = false;
      const append = (pl) => {
        buf = buf.map((b, c) => { const nb = new Float32Array(b.length + pl[c].length); nb.set(b); nb.set(pl[c], b.length); return nb; });
      };
      let j = 0;
      while (j < outN) {
        if (!ended) {
          if (inPos < n) append(await readChunk());
          if (inPos >= n) { append(Array.from({ length: wc }, () => new Float32Array(half + 2))); ended = true; }
        }
        const bufEnd = bufStart + buf[0].length;
        for (; j < outN; j++) {
          const num = j * q, base = Math.floor(num / p), ph = num - base * p;
          if (base + half >= bufEnd) break; // 先の入力がまだ無い
          const k0 = base - half + 1 - bufStart, t0 = ph * taps;
          for (let c = 0; c < wc; c++) {
            const b = buf[c];
            let s = 0;
            for (let k = 0; k < taps; k++) s += b[k0 + k] * table[t0 + k];
            frame[c] = s;
          }
          emit(frame);
        }
        if (ended && j < outN) {
          // 最後まで読んだのに足りない(計算上は起きない)。残りは無音で埋める
          frame.fill(0);
          for (; j < outN; j++) emit(frame);
        }
        // もう使わない古い部分を捨てる
        const keepFrom = Math.max(bufStart, Math.floor((j * q) / p) - half + 1);
        const drop = keepFrom - bufStart;
        if (drop > 0) { buf = buf.map((b) => b.slice(drop)); bufStart = keepFrom; }
        await flush();
        progress(Math.min(n, (j * q) / p));
        if (cancelled) throw new Error('中止しました');
      }
    }
    await flush();
    if (o > 0) await w.write(out.slice(0, o));
    const dataSize = outN * outCh * bytes;
    if (dataSize % 2) await w.write(new Uint8Array(1));
    if (written !== outN) throw new Error('書き出した長さが合いません');
    self.postMessage({ type: 'finishing' }); // ここからは止めずに待つ(途中で止めると壊れたファイルが残る)
    await w.close();
    self.postMessage({ type: 'finished' });
    return { name, frames: outN, rate: opts.rate, channels: outCh, bits: opts.bits, bytes: 44 + dataSize + (dataSize % 2), gain, clipped };
  } catch (err) {
    try { await w.abort(); } catch (x) { /* 抜かれたなど */ }
    try { await dir.removeEntry(name); } catch (x) { /* 残っていなければよい */ }
    throw err;
  }
}

function header(v, rate, ch, bits, frames) {
  const bytes = bits / 8, data = frames * ch * bytes;
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + data + (data % 2), true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * ch * bytes, true); v.setUint16(32, ch * bytes, true); v.setUint16(34, bits, true);
  str(36, 'data'); v.setUint32(40, data, true);
}

// ---------- サンプリング周波数の変換(ポリフェーズ・カイザー窓 sinc) ----------
function gcd(a, b) { while (b) { const t = a % b; a = b; b = t; } return a; }
function i0(x) { let s = 1, t = 1; for (let k = 1; k < 30; k++) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; } return s; }
function makeResampler(inRate, outRate) {
  if (inRate === outRate) return null;
  const g = gcd(inRate, outRate), p = outRate / g, q = inRate / g;
  const r = Math.min(1, p / q);
  const fc = 0.5 * r * 0.92;          // 通す上限(入力の1サンプルあたりの周期)。行き先のナイキストの92%
  const half = Math.ceil(32 / r);     // 片側のタップ数(多いほど、行き先の上限近くまで素直に通して、折り返しを強く消す)
  const taps = 2 * half, beta = 8.6, ib = i0(beta);
  const table = new Float32Array(p * taps);
  for (let ph = 0; ph < p; ph++) {
    const frac = ph / p;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const x = k - half + 1 - frac;
      const s = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      const u = x / half;
      const wv = Math.abs(u) >= 1 ? 0 : i0(beta * Math.sqrt(1 - u * u)) / ib;
      table[ph * taps + k] = s * wv; sum += s * wv;
    }
    for (let k = 0; k < taps; k++) table[ph * taps + k] /= sum; // 直流の大きさを1に
  }
  return { p, q, half, taps, table };
}
