// 音の計算の道具(計算係の中で使う)。音は「チャンネルごとの Float32Array の配列(planes)」で扱う

// 決まった種から同じ乱数を出す(試聴と書き出しで同じ結果にするため)
export function rng(seed) {
  let a = (seed >>> 0) || 1;
  const r = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  r.gauss = () => { let u = 0, v = 0; while (u === 0) u = r(); v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  return r;
}

// ゆっくり動く乱数(0付近を行き来する -1〜1)。rate は1秒あたりの変化の回数
export function smoothNoise(r, sr, rate) {
  let a = r() * 2 - 1, b = r() * 2 - 1, ph = 0;
  const inc = rate / sr;
  return () => {
    ph += inc;
    if (ph >= 1) { ph -= 1; a = b; b = r() * 2 - 1; }
    const s = ph * ph * (3 - 2 * ph);
    return a + (b - a) * s;
  };
}

// 時刻の対応表: 出力の step フレームごとに「入力のどのフレームの音か」(-1 = 素材の外の音)
// 再生中の位置を元の波形の上に出すために使う(計算はほとんどかからない)
export function mapOf(nOut, step, f) {
  const m = new Float32Array(Math.ceil(nOut / step));
  for (let j = 0; j < m.length; j++) m[j] = f(j * step);
  return m;
}
export const planesOf = (ch, n) => Array.from({ length: ch }, () => new Float32Array(n));
export const lenOf = (planes) => (planes.length ? planes[0].length : 0);

// ---------- 帯域を制限した補間(窓付き sinc)。速度を変えて読むときに使う ----------
const SUB = 256, HALF = 12;
const kernels = new Map();
function i0(x) { let s = 1, t = 1; for (let k = 1; k < 25; k++) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; } return s; }
// fc: 通す上限(入力のナイキストに対する割合 0〜1)。段階に丸めて使い回す
export function kernel(fc) {
  const q = Math.max(0.03, Math.min(1, Math.round(fc * 40) / 40));
  if (kernels.has(q)) return kernels.get(q);
  const half = Math.min(64, Math.ceil(HALF / q)), taps = 2 * half, beta = 7, ib = i0(beta);
  const table = new Float32Array((SUB + 1) * taps);
  for (let s = 0; s <= SUB; s++) {
    const frac = s / SUB;
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      const t = k - half + 1 - frac, x = q * 0.95 * t;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const u = t / half, w = Math.abs(u) >= 1 ? 0 : i0(beta * Math.sqrt(1 - u * u)) / ib;
      table[s * taps + k] = sinc * w; sum += sinc * w;
    }
    for (let k = 0; k < taps; k++) table[s * taps + k] /= sum;
  }
  const K = { half, taps, table };
  kernels.set(q, K);
  return K;
}
// pos(小数)の位置の値。範囲外は0
export function readAt(x, pos, K) {
  const i = Math.floor(pos), s = Math.round((pos - i) * SUB), b = i - K.half + 1, n = x.length, t = K.table, o = s * K.taps;
  let acc = 0;
  if (b >= 0 && b + K.taps <= n) { for (let k = 0; k < K.taps; k++) acc += x[b + k] * t[o + k]; }
  else for (let k = 0; k < K.taps; k++) { const j = b + k; if (j >= 0 && j < n) acc += x[j] * t[o + k]; }
  return acc;
}

// 一定の速さで読み直す(rate>1 で速く・高く、短くなる)
export function resample(planes, rate, progress, maxOut = Infinity) {
  const n = lenOf(planes), m = Math.max(1, Math.min(maxOut, Math.floor(n / rate)));
  const K = kernel(Math.min(1, 1 / rate));
  const out = planesOf(planes.length, m);
  for (let j = 0; j < m; j++) {
    const pos = j * rate;
    for (let c = 0; c < planes.length; c++) out[c][j] = readAt(planes[c], pos, K);
    if (progress && (j & 32767) === 0) progress(j / m);
  }
  return out;
}

// 速さを変えながら読む。rateAt(入力の位置) が速さ。maxOut を超えたら打ち切る
export function resampleVar(planes, rateAt, maxOut, progress, rec, step) {
  const n = lenOf(planes), C = planes.length;
  // 先に長さだけ数える(読まないので速い)。ちょうどの大きさで作って、無駄に大きく取らない
  let cnt = 0;
  for (let p = 0, r = 1; p < n && cnt < maxOut; cnt++, p += r) if ((cnt & 127) === 0) r = Math.max(0.01, rateAt(p));
  const out = planesOf(C, Math.max(1, cnt));
  let pos = 0, j = 0, K = kernel(1), rate = 1;
  while (pos < n && j < cnt) {
    if ((j & 127) === 0) { rate = Math.max(0.01, rateAt(pos)); K = kernel(Math.min(1, 1 / rate)); }
    for (let c = 0; c < C; c++) out[c][j] = readAt(planes[c], pos, K);
    if (rec && j % step === 0) rec.push(pos);
    j++; pos += rate;
    if (progress && (j & 32767) === 0) progress(Math.min(1, pos / n));
  }
  return j === cnt ? out : out.map((o) => o.slice(0, j));
}

// ---------- 音程を変えずに長さを変える(WSOLA) ----------
// factor = 出力の長さ / 入力の長さ
export function wsola(planes, factor, sr, progress, maxOut = Infinity) {
  const n = lenOf(planes), C = planes.length;
  const N = Math.pow(2, Math.round(Math.log2(sr * 0.046))), Hs = N >> 1, Ha = Hs / factor, D = N >> 2;
  const outLen = Math.max(1, Math.min(maxOut, Math.round(n * factor)));
  const wsum = new Float32Array(outLen + N); // 窓の重なりで割って、頭と終わりが小さくならないように
  const out = planesOf(C, outLen + N);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  // 位置合わせは左右を混ぜたもので(4つに1つに間引いて速くする)
  // 前後に余白をつけた混ぜた信号(範囲の確認をせずに速く読む)
  const PAD = D + N + 16, mono = new Float32Array(n + 2 * PAD);
  for (let c = 0; c < C; c++) { const x = planes[c]; for (let i = 0; i < n; i++) mono[PAD + i] += x[i] / C; }
  const maxPos = n + PAD - Hs - 8; // これより後ろは読まない
  const corr = (a, b, step) => {
    let s = 0;
    for (let i = 0; i < Hs; i += step) s += mono[a + i] * mono[b + i];
    return s;
  };
  let prev = 0; // 前に選んだ位置
  for (let k = 0, o = 0; o < outLen; k++, o += Hs) {
    const nominal = Math.round(k * Ha);
    let best = nominal;
    if (k > 0) {
      const tg = Math.min(maxPos, prev + Hs + PAD); // 自然な続き
      // 粗く探して(8つおき)、まわりを細かく探す
      let bestScore = -Infinity, bd = 0;
      for (let d = -D; d <= D; d += 8) { const a = Math.max(0, Math.min(maxPos, nominal + d + PAD)), sc = corr(a, tg, 8); if (sc > bestScore) { bestScore = sc; bd = d; } }
      bestScore = -Infinity;
      for (let d = bd - 7; d <= bd + 7; d++) { const a = Math.max(0, Math.min(maxPos, nominal + d + PAD)), sc = corr(a, tg, 2); if (sc > bestScore) { bestScore = sc; best = nominal + d; } }
    }
    prev = best;
    for (let c = 0; c < C; c++) {
      const x = planes[c], y = out[c];
      for (let i = 0; i < N; i++) { const j = best + i; if (j >= 0 && j < n && o + i < y.length) y[o + i] += x[j] * win[i]; }
    }
    for (let i = 0; i < N && o + i < wsum.length; i++) wsum[o + i] += win[i];
    if (progress && (k & 63) === 0) progress(o / outLen);
  }
  return out.map((y) => { const z = y.slice(0, outLen); for (let i = 0; i < outLen; i++) z[i] /= Math.max(wsum[i], 0.05); return z; });
}

// ---------- FFT(基数2)。大きさごとに回転の表とビット反転の表を作って使い回す ----------
const fftTables = new Map();
function fftTable(n) {
  let t = fftTables.get(n);
  if (t) return t;
  const cos = new Float64Array(n >> 1), sin = new Float64Array(n >> 1), rev = new Uint32Array(n);
  for (let i = 0; i < n >> 1; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  t = { cos, sin, rev };
  if (fftTables.size > 8) fftTables.clear();
  fftTables.set(n, t);
  return t;
}
export function fft(re, im, inverse) {
  const n = re.length, { cos, sin, rev } = fftTable(n);
  for (let i = 0; i < n; i++) { const j = rev[i]; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  const sg = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const wr = cos[t], wi = sg * sin[t];
        const a = i + k, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// ---------- 双二次フィルター(RBJ) ----------
export function biquad(type, f, sr, q = 0.707, gainDb = 0) {
  const w = (2 * Math.PI * Math.min(f, sr * 0.49)) / sr, cs = Math.cos(w), sn = Math.sin(w), al = sn / (2 * q), A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
  else if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
  else if (type === 'bp') { b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
  else { // 'low' シェルフ
    const s = 2 * Math.sqrt(A) * al;
    b0 = A * ((A + 1) - (A - 1) * cs + s); b1 = 2 * A * ((A - 1) - (A + 1) * cs); b2 = A * ((A + 1) - (A - 1) * cs - s);
    a0 = (A + 1) + (A - 1) * cs + s; a1 = -2 * ((A - 1) + (A + 1) * cs); a2 = (A + 1) + (A - 1) * cs - s;
  }
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const f1 = (x) => { const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
  f1.reset = () => { x1 = x2 = y1 = y2 = 0; };
  f1.coef = [B0, B1, B2, A1, A2];
  return f1;
}

// 配列をまとめてフィルターに通す(1サンプルずつ関数を呼ぶより速い)。その場で書き換える
export function filterArr(f, x) {
  const c = f.coef;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const B0 = c[0], B1 = c[1], B2 = c[2], A1 = c[3], A2 = c[4];
  for (let i = 0, n = x.length; i < n; i++) { const v = x[i], y = B0 * v + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y; }
  return x;
}

// 端のプチッを防ぐ短いフェード
export function edgeFade(planes, frames) {
  const n = lenOf(planes), f = Math.min(frames, n >> 1);
  for (const x of planes) for (let i = 0; i < f; i++) { const g = 0.5 - 0.5 * Math.cos((Math.PI * i) / f); x[i] *= g; x[n - 1 - i] *= g; }
}
export function concat(list, C) {
  const n = list.reduce((a, p) => a + lenOf(p), 0), out = planesOf(C, n);
  let o = 0;
  for (const p of list) { for (let c = 0; c < C; c++) out[c].set(p[c % p.length], o); o += lenOf(p); }
  return out;
}
export const slicePlanes = (planes, a, b) => planes.map((x) => x.slice(Math.max(0, a), Math.max(0, Math.min(x.length, b))));
