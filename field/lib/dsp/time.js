// 時間(青)のモジュール。どれも (planes, 値, ctx) → planes
// ctx: { sr, rng, progress(0〜1), marks(区間の中の印の位置), maxOut(出力の上限フレーム) }
import { resample, resampleVar, wsola, fft, planesOf, lenOf, edgeFade, concat, readAt, kernel, mapOf } from './util.js';

// ピッチと速度。テープ風は速度と音程が一緒に変わる。独立は別々に変える
export function pitch(planes, P, ctx) {
  const s = P.speed;
  if (P.mode === 'tape') return Math.abs(s - 1) < 1e-4 ? planes : resample(planes, s, ctx.progress, ctx.maxOut);
  const pf = Math.pow(2, P.pitch / 12);
  if (Math.abs(pf - 1) < 1e-4 && Math.abs(s - 1) < 1e-4) return planes;
  if (Math.abs(pf - 1) < 1e-4) return wsola(planes, 1 / s, ctx.sr, ctx.progress, ctx.maxOut);
  // 音程を上げるときは先に速く読んで(短くして)から伸ばす。下げるときは先に伸ばしてから遅く読む
  // どちらでも途中の長さが出力より長くならない → 長さは 1/s、音程は pf 倍
  if (pf > 1) {
    const hi = resample(planes, pf, (r) => ctx.progress(r * 0.3));
    return wsola(hi, pf / s, ctx.sr, (r) => ctx.progress(0.3 + r * 0.7), ctx.maxOut);
  }
  const st = wsola(planes, pf / s, ctx.sr, (r) => ctx.progress(r * 0.7), Math.ceil(ctx.maxOut * pf) + 64);
  return resample(st, pf, (r) => ctx.progress(0.7 + r * 0.3), ctx.maxOut);
}

// 伸縮(Paulstretch 系)。周波数ごとの大きさを残し、位相をばらばらにして長く引き延ばす
// 速くするため: 実数の信号2つ(左右、またはモノの隣り合う2枠)を1回の複素FFTでまとめて計算する
const PH = 4096, PHC = new Float64Array(PH), PHS = new Float64Array(PH);
for (let i = 0; i < PH; i++) { PHC[i] = Math.cos((2 * Math.PI * i) / PH); PHS[i] = Math.sin((2 * Math.PI * i) / PH); }
export function stretch(planes, P, ctx) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length;
  let W = Math.pow(2, Math.round(Math.log2(Math.max(256, P.win * sr))));
  W = Math.min(W, 1 << 17);
  const H = W >> 1; // 出力の進み(半分ずつ重ねる)
  const outLen = Math.min(Math.round(n * P.factor), Math.round(P.maxLen * sr), ctx.maxOut);
  const out = planesOf(C, outLen + W);
  const win = new Float32Array(W);
  for (let i = 0; i < W; i++) { const x = (2 * i) / (W - 1) - 1; win[i] = Math.pow(Math.max(0, 1 - x * x), 1.25); }
  // 大きさの補正: 位相がばらばらの枠どうしは、足すと2乗で効く
  let w2 = 0; for (let i = 0; i < W; i++) w2 += win[i] * win[i];
  const norm = 1 / ((w2 / W) * Math.sqrt(W / H));
  const re = new Float64Array(W), im = new Float64Array(W), N2 = W >> 1;
  const phA = new Uint16Array(N2 + 1), phB = new Uint16Array(N2 + 1);
  const r = ctx.rng;
  const frames = Math.ceil(outLen / H) + 3;
  const inAt = (f) => {
    let p = Math.floor((Math.max(0, f) * H) / P.factor) - (W >> 1);
    if (n >= W) p = Math.max(0, Math.min(n - W, p)); // 端でも窓いっぱいに音が入るように
    return p;
  };
  // 計算の単位(枠, チャンネル)を2つずつ組にする。ステレオは左右、モノは隣の枠
  const units = [];
  for (let f = -1; f < frames; f++) for (let c = 0; c < C; c++) units.push([f, c]);
  let lastF = null;
  for (let u = 0; u < units.length; u += 2) {
    const [fa, ca] = units[u], ub = units[u + 1], fb = ub ? ub[0] : null, cb = ub ? ub[1] : 0;
    // 枠ごとの位相(左右で同じ)
    if (fa !== lastF) { for (let k = 0; k <= N2; k++) phA[k] = (r() * PH) | 0; lastF = fa; }
    if (fb !== null && fb !== fa) { for (let k = 0; k <= N2; k++) phB[k] = (r() * PH) | 0; lastF = fb; }
    const pb = fb === fa ? phA : phB;
    const xa = planes[ca], pa0 = inAt(fa), xb = ub ? planes[cb] : null, pb0 = ub ? inAt(fb) : 0;
    for (let i = 0; i < W; i++) {
      const ja = pa0 + i; re[i] = ja >= 0 && ja < n ? xa[ja] * win[i] : 0;
      if (xb) { const jb = pb0 + i; im[i] = jb >= 0 && jb < n ? xb[jb] * win[i] : 0; } else im[i] = 0;
    }
    fft(re, im, false);
    // 2つの信号のスペクトルに分けて、大きさだけ残して位相を入れ替え、また1つにまとめる
    for (let k = 0; k <= N2; k++) {
      const m = k === 0 ? 0 : W - k;
      const zr = re[k], zi = im[k], wr = re[m], wi = im[m];
      const ar = (zr + wr) / 2, ai = (zi - wi) / 2, br = (zi + wi) / 2, bi = (wr - zr) / 2;
      let ma = Math.sqrt(ar * ar + ai * ai), mb = Math.sqrt(br * br + bi * bi);
      let cA = PHC[phA[k]], sA = PHS[phA[k]], cB = PHC[pb[k]], sB = PHS[pb[k]];
      if (k === 0 || k === N2) { sA = 0; sB = 0; cA = cA < 0 ? -1 : 1; cB = cB < 0 ? -1 : 1; }
      const yar = ma * cA, yai = ma * sA, ybr = mb * cB, ybi = mb * sB;
      // Y[k] = YA[k] + i YB[k]、Y[N-k] = conj(YA[k]) + i conj(YB[k])
      re[k] = yar - ybi; im[k] = yai + ybr;
      if (k !== 0 && k !== N2) { re[W - k] = yar + ybi; im[W - k] = -yai + ybr; }
    }
    fft(re, im, true);
    const ya = out[ca], oa = fa * H - (W >> 1);
    for (let i = 0; i < W; i++) { const j = oa + i; if (j >= 0 && j < ya.length) ya[j] += re[i] * win[i] * norm; }
    if (ub) {
      const yb = out[cb], ob = fb * H - (W >> 1);
      for (let i = 0; i < W; i++) { const j = ob + i; if (j >= 0 && j < yb.length) yb[j] += im[i] * win[i] * norm; }
    }
    if ((u & 31) === 0) ctx.progress(u / units.length);
  }
  const res = out.map((y) => y.slice(0, outLen));
  edgeFade(res, Math.round(sr * 0.01));
  if (ctx.step) ctx.map = mapOf(outLen, ctx.step, (o) => Math.min(n - 1, o / P.factor));
  return res;
}

// フリーズ / グラニュラー。位置の周りから短い粒を拾い、重ねて敷き詰める
export function grain(planes, P, ctx) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length, r = ctx.rng;
  const outLen = Math.min(Math.round(P.len * sr), ctx.maxOut);
  const out = planesOf(C, outLen);
  const st = ctx.step, gmap = st ? new Float32Array(Math.ceil(outLen / st)).fill(-1) : null, gstart = st ? new Float32Array(gmap.length).fill(-1) : null;
  const g = Math.max(16, Math.min(n, Math.round(P.grain * sr)));
  // 重なりは最大16枚まで(それ以上は聞こえ方がほぼ変わらず、計算だけ重くなる)
  const count = Math.max(1, Math.min(Math.round(P.density * (outLen / sr)), Math.floor((outLen * 16) / g)));
  const overlap = Math.max(1, (count * g) / outLen);
  const amp = 1 / Math.sqrt(overlap);
  for (let k = 0; k < count; k++) {
    const t = Math.floor(r() * Math.max(1, outLen - g));
    const center = P.pos * n + (r() * 2 - 1) * P.spread * n * 0.5;
    const rate = P.pitchJit > 0 ? Math.pow(2, ((r() * 2 - 1) * P.pitchJit) / 12) : 1;
    const gg = Math.max(16, Math.min(g, Math.floor((n - 2) / rate))); // 素材より長い粒は、素材に収まる長さに
    const src0 = Math.max(0, Math.min(n - 2 - gg * rate, center - (gg * rate) / 2)); // 粒が途中で切れないように
    if (gmap) for (let j = Math.ceil(t / st); j * st < t + gg && j < gmap.length; j++) if (t >= gstart[j]) { gstart[j] = t; gmap[j] = src0 + (j * st - t) * rate; }
    for (let i = 0; i < gg && t + i < outLen; i++) {
      const w = (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / gg)) * amp, pos = src0 + i * rate;
      if (pos >= n - 1) break;
      const p0 = Math.floor(pos), fr = pos - p0;
      for (let c = 0; c < C; c++) { const x = planes[c]; out[c][t + i] += (fr ? x[p0] + (x[p0 + 1] - x[p0]) * fr : x[p0]) * w; }
    }
    if ((k & 255) === 0) ctx.progress(k / count);
  }
  edgeFade(out, Math.round(sr * 0.01));
  if (gmap) ctx.map = gmap;
  return out;
}

// 継ぎ目のないループ。終わりを、始まりの手前の音とクロスフェードしてつなぐ
export function loop(planes, P, ctx) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length;
  const L = Math.max(32, Math.min(n, Math.round(P.len * sr)));
  let xf = Math.max(8, Math.min(Math.round(P.xf * sr), L >> 1));
  // 始まりの手前に、クロスフェードの分だけ音が必要。足りなければループを短くする
  let Lc = L;
  if (n - Lc < xf) Lc = Math.max(32, n - xf);
  xf = Math.max(8, Math.min(xf, Lc >> 1, n - Lc));
  let s = Math.max(xf, Math.round(P.start * Math.max(0, n - Lc)));
  if (s + Lc > n) s = n - Lc;
  const cyc = planesOf(C, Lc);
  for (let c = 0; c < C; c++) {
    const x = planes[c], y = cyc[c];
    for (let i = 0; i < Lc; i++) y[i] = x[s + i] || 0;
    if (s >= xf) {
      // ループの最後の xf を、始まりの手前 xf と混ぜる(一定の大きさで)
      for (let i = 0; i < xf; i++) {
        const a = (i + 0.5) / xf, gIn = Math.sin((a * Math.PI) / 2), gOut = Math.cos((a * Math.PI) / 2);
        y[Lc - xf + i] = (x[s + Lc - xf + i] || 0) * gOut + (x[s - xf + i] || 0) * gIn;
      }
    }
  }
  const reps = Math.max(1, Math.min(Math.round(P.repeats), Math.floor(ctx.maxOut / Lc)));
  if (ctx.step) ctx.map = mapOf(reps * Lc, ctx.step, (o) => s + (o % Lc));
  return concat(Array.from({ length: reps }, () => cyc), C);
}

// リバース。全体、または区間ごと(印、なければ等分)
export function reverse(planes, P, ctx) {
  const n = lenOf(planes);
  if (P.mode === 'all') { if (ctx.step) ctx.map = mapOf(n, ctx.step, (o) => n - 1 - o); return planes.map((x) => x.slice().reverse()); }
  let cuts = P.useMarks && ctx.marks && ctx.marks.length ? ctx.marks.filter((m) => m > 0 && m < n) : [];
  if (!cuts.length) cuts = Array.from({ length: Math.max(1, Math.round(P.pieces) - 1) }, (_, i) => Math.round(((i + 1) * n) / Math.round(P.pieces)));
  const b = [0].concat(cuts, [n]);
  const f = Math.round(ctx.sr * 0.004);
  if (ctx.step) ctx.map = mapOf(n, ctx.step, (o) => { let k = 0; while (k < b.length - 2 && o >= b[k + 1]) k++; return b[k + 1] - 1 - (o - b[k]); });
  return planes.map((x) => {
    const y = new Float32Array(n);
    for (let k = 0; k < b.length - 1; k++) {
      const a = b[k], e = b[k + 1], len = e - a;
      for (let i = 0; i < len; i++) {
        let v = x[e - 1 - i];
        const d = Math.min(i, len - 1 - i);
        if (d < f) v *= d / f;
        y[a + i] = v;
      }
    }
    return y;
  });
}

// 速度カーブ。指で描いた線(log2 速度 -2〜+2 を16点)どおりに速さを変えて読む
export function curve(planes, P, ctx) {
  const n = lenOf(planes), pts = P.points || [], m = pts.length;
  if (!m || P.depth === 0 || pts.every((v) => v === 0)) return planes;
  const at = (pos) => {
    const u = Math.max(0, Math.min(1, pos / n)) * (m - 1), i = Math.floor(u), f = u - i;
    const v = (pts[i] || 0) * (1 - f) + (pts[Math.min(m - 1, i + 1)] || 0) * f;
    return Math.pow(2, Math.max(-2, Math.min(2, v)) * P.depth);
  };
  const rec = ctx.step ? [] : null;
  const out = resampleVar(planes, at, ctx.maxOut, ctx.progress, rec, ctx.step);
  if (rec) ctx.map = Float32Array.from(rec);
  edgeFade(out, Math.round(ctx.sr * 0.005));
  return out;
}
