// 媒体(橙): テープ。録る側の汚れ(飽和・帯域・揺れ)と、再生する側の汚れ(ドロップアウト・ヒス・転写)を、世代の数だけ重ねる
// 値(0〜1)は chain.js の resolve() で劣化度から埋まっている
import { biquad, smoothNoise, planesOf, lenOf, edgeFade, kernel, readAt } from './util.js';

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
  const wowDepth = wow * 0.006 * sr, flutDepth = flut * 0.0004 * sr; // 最大 6ms と 0.4ms のゆらぎ
  // ゆらぎは先に作って、左右で共有する
  const mod = new Float32Array(n), moving = wowDepth + flutDepth > 0.01;
  if (moving) for (let i = 0; i < n; i++) {
    const t = i / sr;
    mod[i] = wowDepth * (0.6 * Math.sin(2 * Math.PI * wowF * t + ph0) + 0.4 * wowNoise()) + flutDepth * (0.7 * Math.sin(2 * Math.PI * flutF * t + ph1) + 0.3 * flutNoise());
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
  const K = kernel(1);
  for (let c = 0; c < C; c++) {
    const x = planes[c], y = out[c];
    const shelf = biquad('low', 90, sr, 0.7, low), lp1 = biquad('lp', lpF, sr, 0.6), lp2 = biquad('lp', lpF * 1.15, sr, 0.5), hp = biquad('hp', hpF, sr, 0.7);
    // 圧縮(過入力のとき)
    let envF = 0;
    const att = Math.exp(-1 / (0.003 * sr)), rel = Math.exp(-1 / (0.12 * sr)), thr = 0.35, comp = Math.max(0, sat - 0.55) * 2;
    // 録る側
    const rec = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = x[i];
      const a = Math.abs(v);
      envF = a > envF ? att * envF + (1 - att) * a : rel * envF + (1 - rel) * a;
      if (comp > 0 && envF > thr) v *= Math.pow(thr / envF, comp * 0.6);
      v = shelf(v);
      v = Math.tanh(drive * v + bias) / norm - Math.tanh(bias) / norm;
      v = hp(lp2(lp1(v)));
      rec[i] = v;
    }
    // 再生する側: 揺れ(読み出し位置をゆらす)とドロップアウト
    for (let i = 0; i < n; i++) y[i] = (moving ? readAt(rec, i + mod[i], K) : rec[i]) * env[i];
    // 転写: 少し前と後に、薄くこもった影
    if (printLv > 0.001 && printD < n) {
      const sh = biquad('lp', 2500, sr, 0.7), pre = new Float32Array(n);
      for (let i = 0; i < n; i++) pre[i] = sh(rec[i]);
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
      const y = out[c], hh = biquad('hp', 1800, sr, 0.5), mains = 60;
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        y[i] += hh(r() * 2 - 1) * hissLv * 2 + humLv * (Math.sin(2 * Math.PI * mains * t) + 0.5 * Math.sin(2 * Math.PI * mains * 3 * t) + 0.25 * Math.sin(2 * Math.PI * mains * 5 * t));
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
