// 構成(紫): 切る(カットアップ・カイト・引き裂き)と、重ねる
import { rng, resample, biquad, smoothNoise, planesOf, lenOf, edgeFade, concat, slicePlanes, mapOf } from './util.js';
import { stretch, pitch } from './time.js';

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
  const pieces = [], segs = []; // segs: 並んだ断片の [入力の始まり, 終わり, 逆向きか]
  for (const it of kiteOrder(N, P, ctx.seed != null ? ctx.seed : 1).filter((x) => !x.drop)) {
    segs.push([b[it.i], b[it.i + 1], it.rev]);
    let p = slicePlanes(planes, b[it.i], b[it.i + 1]);
    if (it.rev) p = p.map((x) => x.reverse());
    edgeFade(p, f);
    pieces.push(p);
  }
  let out = concat(pieces, C);
  ctx.progress(0.5);
  // 対応表: 断片ごとに、入力のどこか(逆向きなら後ろから)
  let tm = null;
  if (ctx.step) {
    const st = ctx.step;
    tm = new Float32Array(Math.ceil(lenOf(out) / st));
    let O = 0, k = 0;
    for (let j = 0; j < tm.length; j++) {
      const o = j * st;
      while (k < segs.length - 1 && o >= O + (segs[k][1] - segs[k][0])) { O += segs[k][1] - segs[k][0]; k++; }
      const [a, e, rv] = segs[k];
      tm[j] = rv ? e - 1 - (o - O) : a + (o - O);
    }
  }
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
    if (tm) { // 差し込んだ別素材は「素材の外」(-1)
      const j0 = Math.floor(at / ctx.step), add = Math.round(len / ctx.step), z = new Float32Array(tm.length + add);
      z.set(tm.subarray(0, j0)); z.fill(-1, j0, j0 + add); z.set(tm.subarray(j0), j0 + add);
      tm = z;
    }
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
  if (tm) ctx.map = tm;
  return lenOf(out) > ctx.maxOut ? out.map((x) => x.slice(0, ctx.maxOut)) : out;
}

// ---------- 重ねる ----------
// 同じ音を時間だけずらすとディレイ(やまびこ)に聞こえるので、層ごとに
// 速さ(高さ)を変え、ひとつおきに逆回しにし、輪郭をにじませて「重なった層」にする
export function layer(planes, P, ctx) {
  const { sr } = ctx, n = lenOf(planes), C = planes.length, r = ctx.rng;
  const L = Math.max(2, Math.min(4, Math.round(P.layers)));
  const outLen = Math.min(ctx.maxOut, P.phase ? Math.round(P.outLen * sr) : n);
  const out = planesOf(C, outLen);
  const diff = P.speedSpread == null ? 0.5 : P.speedSpread, blur = P.blur == null ? 0 : P.blur;
  let g2 = 0;
  for (let k = 0; k < L; k++) {
    let gain = Math.pow(1 - P.gainFall * 0.9, k);
    // 上の層と下の層を交互に(±最大7半音)。同じ高さが重ならないよう少しばらす
    const semis = k === 0 ? 0 : (k % 2 ? 1 : -1) * (0.4 + 0.6 * r()) * diff * 7;
    // 高さだけ変えて、長さはそろえる(時間がずれていかない → やまびこにならない)
    let lay = Math.abs(semis) > 0.05 ? pitch(planes, { mode: 'indep', speed: 1, pitch: semis }, { sr, rng: r, progress: () => {}, maxOut: n + sr }) : planes.map((x) => x.slice());
    if (lenOf(lay) > n) lay = lay.map((x) => x.slice(0, n));
    if (k > 0 && P.mixRev && k % 2 === 1) lay = lay.map((x) => x.reverse());
    // にじみ: 位相をばらして輪郭(アタック)を溶かす。くり返しが「やまびこ」に聞こえなくなる
    if (k > 0 && blur > 0.01 && lenOf(lay) > 64) {
      lay = stretch(lay, { factor: 1, win: 0.04 + blur * 0.36, maxLen: 1e9 }, { sr, rng: r, progress: () => {}, maxOut: lenOf(lay) });
    }
    // 消し残り: 古い層ほど薄く、こもる
    if (P.erase && k > 0) {
      gain *= Math.pow(0.6, k);
      lay = lay.map((x) => { const lp = biquad('lp', 9000 / (k + 1), sr, 0.6), lp2 = biquad('lp', 9000 / (k + 1), sr, 0.6); return x.map((v) => lp2(lp(v))); });
    }
    if (!lenOf(lay)) continue;
    // ずれるループ: 層ごとに少しずつ長さの違うループ(継ぎ目は短くフェード)
    if (P.phase) lay = lay.map((x) => x.slice(0, Math.max(64, Math.round(x.length * (1 - k * 0.07)))));
    const ln = lenOf(lay);
    edgeFade(lay, Math.round(sr * 0.01));
    const off = k === 0 || !P.spread ? 0 : Math.floor(r() * P.spread * ln); // 始まりのずらし(規則的にしない)
    const drift = P.drift ? smoothNoise(r, sr, 0.12 + r() * 0.1) : null;
    for (let i = 0; i < outLen; i++) {
      const j = P.phase ? (i + off) % ln : i < ln ? (i + off) % ln : -1;
      if (j < 0) break;
      const gg = gain * (drift ? 0.65 + 0.35 * drift() : 1);
      for (let c = 0; c < C; c++) out[c][i] += lay[c][j] * gg;
    }
    g2 += gain * gain;
    ctx.progress((k + 1) / L);
  }
  if (P.phase && ctx.step) ctx.map = mapOf(outLen, ctx.step, (o) => o % n); // いちばん上の層の位置
  const norm = 1 / Math.sqrt(Math.max(1, g2));
  for (const x of out) for (let i = 0; i < outLen; i++) x[i] *= norm;
  return out;
}
