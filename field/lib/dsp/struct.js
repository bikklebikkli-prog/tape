// 構成(紫): 切る(カットアップ・カイト・引き裂き)と、重ねる
import { rng, resample, biquad, smoothNoise, planesOf, lenOf, edgeFade, concat, slicePlanes } from './util.js';

// ---------- 切る ----------
// カイトの並び: 断片を放り投げ、落ちた順に並べる。強さ 0 でほぼ元の順、1 でバラバラ
// 画面の表示にも使うので、乱数は種から別に作る
export function kiteOrder(N, P, seed) {
  const r = rng((seed ^ 0x5bd1e995) >>> 0), s = Math.max(0, Math.min(1, P.strength));
  let items = Array.from({ length: N }, (_, i) => ({ i, key: i + r.gauss() * s * N * 0.6, rev: r() < s * 0.5, drop: r() < P.drop * (0.3 + s * 0.7) }));
  if (P.mode === 'rule') {
    items = Array.from({ length: N }, (_, i) => ({ i, rev: false, drop: false }));
    if (P.pattern === 'rev') items.reverse();
    else if (P.pattern === 'alt') items.forEach((x, k) => { x.rev = k % 2 === 1; });
    else if (P.pattern === 'zip') { const z = []; for (let a = 0, b = N - 1; a <= b; a++, b--) { z.push(items[a]); if (a !== b) z.push(items[b]); } items = z; }
    else if (P.pattern === 'stut') items = items.flatMap((x) => [x, Object.assign({}, x)]);
    return items;
  }
  items.sort((a, b) => a.key - b.key);
  if (items.every((x) => x.drop)) items[0].drop = false; // 全部抜けないように
  return items; // 抜いた断片も drop の印つきで返す(画面に見せるため)
}

export function cut(planes, P, ctx) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length, r = ctx.rng;
  let b = P.useMarks && ctx.marks && ctx.marks.length ? ctx.marks.filter((m) => m > 0 && m < n) : [];
  if (!b.length) { const N = Math.max(2, Math.round(P.pieces)); b = Array.from({ length: N - 1 }, (_, i) => Math.round(((i + 1) * n) / N)); }
  b = [0].concat(b, [n]);
  const N = b.length - 1;
  const f = Math.round(sr * 0.003);
  const pieces = [];
  for (const it of kiteOrder(N, P, ctx.seed != null ? ctx.seed : 1).filter((x) => !x.drop)) {
    let p = slicePlanes(planes, b[it.i], b[it.i + 1]);
    if (it.rev) p = p.map((x) => x.reverse());
    edgeFade(p, f);
    pieces.push(p);
  }
  let out = concat(pieces, C);
  ctx.progress(0.5);
  // 引き裂き: 別素材(なければこの素材)の激しい断片を、クロスフェードなしで差し込む
  const src = ctx.tear || planes;
  for (let k = 0; k < Math.round(P.tears || 0); k++) {
    const sn = lenOf(src), len = Math.min(sn, Math.round((0.03 + r() * 0.27) * sr));
    if (len < 8) break;
    let best = 0, bestE = -1;
    for (let t = 0; t < 8; t++) { // いちばん激しいところを探す
      const a = Math.floor(r() * (sn - len)); let e = 0;
      for (let i = 0; i < len; i += 16) e += Math.abs(src[0][a + i]);
      if (e > bestE) { bestE = e; best = a; }
    }
    const frag = Array.from({ length: C }, (_, c) => src[c % src.length].slice(best, best + len));
    const at = Math.floor(r() * lenOf(out));
    out = concat([slicePlanes(out, 0, at), frag, slicePlanes(out, at, lenOf(out))], C);
  }
  // 急な無音
  const m = lenOf(out);
  for (let k = 0; k < Math.round(P.silences || 0); k++) {
    const len = Math.round((0.05 + r() * 0.55) * sr), at = Math.floor(r() * Math.max(1, m - len));
    for (const x of out) x.fill(0, at, Math.min(m, at + len));
  }
  // 急な音量の跳ね上がり(割れすぎないよう、なだらかに頭を抑える)
  for (let k = 0; k < Math.round(P.jumps || 0); k++) {
    const len = Math.round((0.05 + r() * 0.35) * sr), at = Math.floor(r() * Math.max(1, m - len)), g = 2 + r() * 2;
    for (const x of out) for (let i = at; i < Math.min(m, at + len); i++) x[i] = Math.tanh(x[i] * g);
  }
  ctx.progress(1);
  return lenOf(out) > ctx.maxOut ? out.map((x) => x.slice(0, ctx.maxOut)) : out;
}

// ---------- 重ねる ----------
export function layer(planes, P, ctx) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length, r = ctx.rng;
  const L = Math.max(2, Math.min(4, Math.round(P.layers)));
  const outLen = Math.min(ctx.maxOut, P.phase ? Math.round(P.outLen * sr) : n);
  const out = planesOf(C, outLen);
  let g2 = 0;
  for (let k = 0; k < L; k++) {
    let gain = Math.pow(1 - P.gainFall * 0.9, k);
    const speed = k === 0 ? 1 : Math.pow(2, ((r() * 2 - 1) * P.speedSpread * 6) / 12); // 最大 ±半オクターブ
    let lay = Math.abs(speed - 1) > 1e-3 ? resample(planes, speed) : planes.map((x) => x.slice());
    // 消し残り: 古い層ほど薄く、こもる
    if (P.erase && k > 0) {
      gain *= Math.pow(0.6, k);
      lay = lay.map((x) => { const lp = biquad('lp', 9000 / (k + 1), sr, 0.6), lp2 = biquad('lp', 9000 / (k + 1), sr, 0.6); return x.map((v) => lp2(lp(v))); });
    }
    if (!lenOf(lay)) continue;
    // ずれるループ: 層ごとに少しずつ長さの違うループ(継ぎ目は短くフェード)
    if (P.phase) lay = lay.map((x) => x.slice(0, Math.max(64, Math.round(x.length * (1 - k * 0.07)))));
    const ln = lenOf(lay), loopLen = ln;
    edgeFade(lay, Math.round(sr * 0.01));
    const off = Math.round((k * P.spread * n) / L);
    const drift = P.drift ? smoothNoise(r, sr, 0.12 + r() * 0.1) : null;
    for (let i = 0; i < outLen; i++) {
      const j = P.phase ? (i + off) % loopLen : (i - off + ln * 4) % ln; // ずらして、はみ出した分は頭に回す
      const gg = gain * (drift ? 0.65 + 0.35 * drift() : 1);
      for (let c = 0; c < C; c++) out[c][i] += lay[c][j] * gg;
    }
    g2 += gain * gain;
    ctx.progress((k + 1) / L);
  }
  const norm = 1 / Math.sqrt(Math.max(1, g2));
  for (const x of out) for (let i = 0; i < outLen; i++) x[i] *= norm;
  return out;
}
