// 媒体(橙): テープ。録る側の汚れ(飽和・帯域・揺れ)と、再生する側の汚れ(ドロップアウト・ヒス・転写)を、世代の数だけ重ねる
// 値(0〜1)は chain.js の resolve() で劣化度から埋まっている
import { biquad, filterArr, smoothNoise, planesOf, lenOf, edgeFade, kernel, readAt, mapOf } from './util.js';

// 速い tanh(誤差は小さく、音の違いは聞き分けられない程度)
const tanh = (x) => (x > 3 ? 1 : x < -3 ? -1 : (x * (27 + x * x)) / (27 + 9 * x * x));
// 4点の三次補間(揺れは小さなずれなので、これで十分)
function cubicAt(x, pos) {
  const i = Math.floor(pos), t = pos - i, n = x.length;
  const a = x[i - 1] || 0, b = i >= 0 && i < n ? x[i] : 0, c = x[i + 1] || 0, d = x[i + 2] || 0;
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

export function tape(planes, P, ctx) {
  const gens = Math.max(1, Math.min(10, Math.round(P.gens || 1)));
  const n = lenOf(planes);
  let cur = planes, res;
  if (P.progressive) {
    // 世代を並べる: 出力の上限までだけ作り、先に用意した入れ物へ順に書く(全部をためてからつながない)
    const total = Math.min(gens * n, ctx.maxOut), need = Math.ceil(total / Math.max(1, n));
    res = planesOf(planes.length, total);
    for (let g = 0; g < need; g++) {
      cur = generation(cur, P, ctx, g, (r) => ctx.progress((g + r) / need));
      const len = Math.min(n, total - g * n);
      for (let c = 0; c < res.length; c++) res[c].set(len === n ? cur[c] : cur[c].subarray(0, len), g * n);
    }
  } else {
    for (let g = 0; g < gens; g++) cur = generation(cur, P, ctx, g, (r) => ctx.progress((g + r) / gens));
    res = cur;
  }
  if (P.progressive && ctx.step) ctx.map = mapOf(lenOf(res), ctx.step, (o) => o % n); // 世代ごとに頭から
  if (P.stop > 0) res = tapeStop(res, P.stop, ctx.sr);
  return res;
}

// 1回のダビング
function generation(planes, P, ctx, g, progress) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length, r = ctx.rng;
  const sat = P.sat, wow = P.wow, flut = P.flutter, hf = P.hf, hiss = P.hiss, drop = P.drop, print = P.print;
  // ---- 揺れ(遅い揺れ・速い揺れ・ランダム)は左右で共通 ----
  const wowNoise = smoothNoise(r, sr, 0.7), flutNoise = smoothNoise(r, sr, 9);
  const wowF = 0.4 + r() * 0.8, flutF = 6 + r() * 5, ph0 = r() * 6.28, ph1 = r() * 6.28;
  const wowDepth = wow * 0.0025 * sr, flutDepth = flut * 0.00025 * sr; // 最大 2.5ms と 0.25ms のゆらぎ(テープらしい範囲)
  // ゆらぎは先に作って、左右で共有する
  const mod = new Float32Array(n), moving = wowDepth + flutDepth > 0.01;
  if (moving) {
    // 正弦は回転で作る(1サンプルごとに sin を計算しない)
    const wc = Math.cos((2 * Math.PI * wowF) / sr), ws = Math.sin((2 * Math.PI * wowF) / sr), fc = Math.cos((2 * Math.PI * flutF) / sr), fs = Math.sin((2 * Math.PI * flutF) / sr);
    let wx = Math.cos(ph0), wy = Math.sin(ph0), fx = Math.cos(ph1), fy = Math.sin(ph1);
    for (let i = 0; i < n; i++) {
      mod[i] = wowDepth * (0.6 * wy + 0.4 * wowNoise()) + flutDepth * (0.7 * fy + 0.3 * flutNoise());
      let t = wx * wc - wy * ws; wy = wx * ws + wy * wc; wx = t;
      t = fx * fc - fy * fs; fy = fx * fs + fy * fc; fx = t;
      if ((i & 4095) === 0) { const a = Math.hypot(wx, wy), b = Math.hypot(fx, fy); wx /= a; wy /= a; fx /= b; fy /= b; } // ずれ直し
    }
  }
  // ---- ドロップアウト: いつ・どれだけ落ちるか ----
  const env = new Float32Array(n).fill(1);
  if (drop > 0.01) {
    const rate = drop * drop * 4; // 1秒あたりの回数
    let t = Math.floor((-Math.log(1 - r()) / Math.max(1e-3, rate)) * sr);
    while (t < n) {
      const len = Math.floor((0.02 + r() * 0.25 * (0.3 + drop)) * sr), depth = 0.15 + r() * 0.85 * drop, a = Math.floor(sr * 0.004);
      for (let i = 0; i < len && t + i < n; i++) {
        const k = Math.min(1, i / a, (len - i) / a);
        env[t + i] = Math.min(env[t + i], 1 - depth * k);
      }
      t += len + Math.floor((-Math.log(1 - r()) / rate) * sr);
    }
  }
  // ---- 飽和の段: なだらか → 過入力(圧縮・倍音の潰れ・低域のふくらみ) ----
  // 小さい音はほぼそのまま、大きい音ほど潰れる(潰れた分を少し持ち上げる)
  const drive = 1 + sat * sat * 14, norm = drive / Math.pow(drive, 0.35), bias = 0.08 * sat;
  const low = sat > 0.05 ? sat * 6 : 0; // 低域を最大 +6dB
  const lpF = 18000 * Math.pow(1 - hf * 0.9, 2) + 900; // こもり
  const hpF = Math.max(20, P.hp || 30);
  const hissLv = hiss > 0 ? Math.pow(10, (-78 + hiss * 46) / 20) : 0; // -78dB 〜 -32dB
  const humLv = hiss > 0.4 ? Math.pow(10, (-80 + (hiss - 0.4) * 60) / 20) : 0;
  const printLv = print * 0.12, printD = Math.round((P.delay || 1) * sr);
  const out = planesOf(C, n);
  for (let c = 0; c < C; c++) {
    const x = planes[c], y = out[c];
    const lp1 = biquad('lp', lpF, sr, 0.6), lp2 = biquad('lp', lpF * 1.15, sr, 0.5), hp = biquad('hp', hpF, sr, 0.7);
    // 圧縮(過入力のとき)
    let envF = 0;
    const att = Math.exp(-1 / (0.003 * sr)), rel = Math.exp(-1 / (0.12 * sr)), thr = 0.35, comp = Math.max(0, sat - 0.55) * 2;
    // 録る側
    // 段ごとに配列をまとめて処理する(速い): 圧縮 → 低域 → 飽和 → こもり → 低域カット
    const rec = x.slice(), tb = tanh(bias);
    if (comp > 0) for (let i = 0; i < n; i++) {
      const v = rec[i], a = v < 0 ? -v : v;
      envF = a > envF ? att * envF + (1 - att) * a : rel * envF + (1 - rel) * a;
      if (envF > thr) rec[i] = v * Math.pow(thr / envF, comp * 0.6);
    }
    if (low > 0) filterArr(biquad('low', 90, sr, 0.7, low), rec);
    for (let i = 0; i < n; i++) { const u = drive * rec[i] + bias; rec[i] = ((u > 3 ? 1 : u < -3 ? -1 : (u * (27 + u * u)) / (27 + 9 * u * u)) - tb) / norm; }
    filterArr(lp1, rec); filterArr(lp2, rec); filterArr(hp, rec);
    // 再生する側: 揺れ(読み出し位置をゆらす)とドロップアウト
    for (let i = 0; i < n; i++) y[i] = (moving ? cubicAt(rec, i + mod[i]) : rec[i]) * env[i];
    // 転写: 少し前と後に、薄くこもった影
    if (printLv > 0.001 && printD < n) {
      const pre = filterArr(biquad('lp', 2500, sr, 0.7), rec.slice());
      for (let i = 0; i < n; i++) {
        let v = 0;
        if (i + printD < n) v += pre[i + printD] * printLv * 0.6; // 前に出る影(プリエコー)
        if (i - printD >= 0) v += pre[i - printD] * printLv;       // 後ろの影(ポストエコー)
        y[i] += v;
      }
    }
    progress((c + 0.7) / C);
  }
  // ヒス・ハム(左右で少し違うヒス)
  if (hissLv > 0 || humLv > 0) {
    for (let c = 0; c < C; c++) {
      const y = out[c], hh = biquad('hp', 1800, sr, 0.5), h2 = hissLv * 2;
      if (hissLv > 0) {
        const nz = new Float32Array(n);
        for (let i = 0; i < n; i++) nz[i] = r() * 2 - 1;
        filterArr(hh, nz);
        for (let i = 0; i < n; i++) y[i] += nz[i] * h2;
      }
      if (humLv > 0) {
        // ハム(60Hz と倍音)は回転で作る(sin を毎回計算しない)
        const osc = [1, 3, 5].map((h) => ({ c: Math.cos((2 * Math.PI * 60 * h) / sr), s: Math.sin((2 * Math.PI * 60 * h) / sr), x: 1, y: 0, g: humLv / h }));
        for (let i = 0; i < n; i++) {
          let v = 0;
          for (const o of osc) { const nx = o.x * o.c - o.y * o.s; o.y = o.x * o.s + o.y * o.c; o.x = nx; v += o.y * o.g; }
          y[i] += v;
        }
      }
    }
  }
  edgeFade(out, Math.round(sr * 0.003));
  progress(1);
  return out;
}

// テープストップ: 終わりに向かって減速して止まる
function tapeStop(planes, amount, sr) {
  const n = lenOf(planes), T = Math.min(n, Math.round(amount * 2 * sr)); // 最大2秒かけて止まる
  if (T < 64) return planes;
  const start = n - T, K = kernel(1);
  // 止まるまでの読み出し位置: 速度が 1 → 0 に二乗で落ちる。出力の長さは T のまま、読むのは T/3 だけ
  return planes.map((x) => {
    const y = x.slice(0, n);
    for (let i = 0; i < T; i++) {
      const u = i / T, pos = start + T * (u - u * u + u * u * u / 3);
      y[start + i] = readAt(x, pos, K) * (1 - u) * (1 - u); // 止まるときは音も消える(止まった位置で値が残らない)
    }
    return y;
  });
}
