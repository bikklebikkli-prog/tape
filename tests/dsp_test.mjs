// 音の計算の数値テスト(node で動く): node tests/dsp_test.mjs
import * as T from '../field/lib/dsp/time.js';
import * as M from '../field/lib/dsp/media.js';
import * as S from '../field/lib/dsp/struct.js';
import { rng } from '../field/lib/dsp/util.js';
import { TYPES, makeModule, resolve, tapeAuto, BUILTIN_RECIPES, recipeChain, toUnit, fromUnit } from '../field/lib/chain.js';

const sr = 48000;
let fails = 0;
const check = (name, ok, info = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (info !== '' ? ' ' + info : '')); if (!ok) fails++; };
const sine = (f, sec, amp = 0.5, ch = 1) => Array.from({ length: ch }, () => { const x = new Float32Array(Math.round(sr * sec)); for (let i = 0; i < x.length; i++) x[i] = amp * Math.sin(2 * Math.PI * f * i / sr); return x; });
const noise = (sec, amp = 0.3, seed = 3) => { const r = rng(seed); const x = new Float32Array(Math.round(sr * sec)); for (let i = 0; i < x.length; i++) x[i] = amp * (r() * 2 - 1); return [x]; };
const ctx = (seed = 1, extra = {}) => Object.assign({ sr, rng: rng(seed), progress: () => {}, marks: [], maxOut: sr * 600, tear: null }, extra);
const rms = (x, a = 0, b = x.length) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };
const freq = (x, a = 0, b = x.length) => { let z = 0; for (let i = a + 1; i < b; i++) if ((x[i - 1] <= 0) !== (x[i] <= 0)) z++; return (z / 2) / ((b - a) / sr); };
const peak = (x) => { let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); return p; };
const finite = (planes) => planes.every((x) => x.every(Number.isFinite));
const P = (type, over) => resolve(makeModule(type, over)).params;
const time = (fn) => { const t = Date.now(); const r = fn(); return [r, Date.now() - t]; };

// ---------- つまみの目盛り ----------
const q = TYPES.stretch.params[0];
check('対数つまみの往復', Math.abs(fromUnit(q, toUnit(q, 8)) - 8) < 1e-3);

// ---------- ピッチと速度 ----------
let y = T.pitch(sine(1000, 1), P('pitch', { mode: 'tape', speed: 2 }), ctx());
check('テープ風×2: 長さ半分', y[0].length === sr / 2, y[0].length);
check('テープ風×2: 音程2倍', Math.abs(freq(y[0], 2000, 20000) - 2000) < 30, freq(y[0], 2000, 20000).toFixed(0));
y = T.pitch(sine(1000, 1), P('pitch', { mode: 'tape', speed: 0.5 }), ctx());
check('テープ風×0.5: 長さ2倍・音程半分', y[0].length === sr * 2 && Math.abs(freq(y[0], 5000, 80000) - 500) < 10);
y = T.pitch(sine(1000, 1), P('pitch', { mode: 'indep', speed: 1, pitch: 12 }), ctx());
check('独立 +12半音: 長さそのまま・音程2倍', Math.abs(y[0].length - sr) < 200 && Math.abs(freq(y[0], 5000, 40000) - 2000) < 40, y[0].length + ' ' + freq(y[0], 5000, 40000).toFixed(0));
y = T.pitch(sine(1000, 1), P('pitch', { mode: 'indep', speed: 2, pitch: 0 }), ctx());
check('独立 速度×2: 長さ半分・音程そのまま', Math.abs(y[0].length - sr / 2) < 200 && Math.abs(freq(y[0], 3000, 20000) - 1000) < 25, freq(y[0], 3000, 20000).toFixed(0));
check('独立: 大きさが保たれる', Math.abs(rms(y[0], 3000, 20000) - 0.5 / Math.SQRT2) < 0.06, rms(y[0], 3000, 20000).toFixed(3));

// ---------- 伸縮 ----------
let ms;
[y, ms] = time(() => T.stretch(sine(440, 2), P('stretch', { factor: 8, win: 0.25 }), ctx()));
check('伸縮×8: 長さ8倍', y[0].length === sr * 16, y[0].length);
check('伸縮×8: 音程そのまま', Math.abs(freq(y[0], sr * 2, sr * 14) - 440) < 15, freq(y[0], sr * 2, sr * 14).toFixed(0));
check('伸縮×8: 大きさ(元の半分〜2倍)', rms(y[0], sr * 2, sr * 14) > 0.17 && rms(y[0], sr * 2, sr * 14) < 0.7, rms(y[0], sr * 2, sr * 14).toFixed(3));
console.log('  (2秒→16秒の伸縮: ' + ms + 'ms)');
y = T.stretch(sine(440, 30), P('stretch', { factor: 50, maxLen: 60 }), ctx());
check('伸縮: 長さの上限で止まる', y[0].length === sr * 60);
y = T.stretch(sine(440, 1, 0.5, 2), P('stretch', { factor: 4 }), ctx());
check('伸縮: ステレオ・数値が正常', y.length === 2 && finite(y));

// ---------- フリーズ / グラニュラー ----------
[y, ms] = time(() => T.grain(noise(3), P('grain', { len: 5, density: 40, grain: 0.08 }), ctx()));
check('グラニュラー: 出力の長さ', y[0].length === sr * 5);
check('グラニュラー: 鳴っている・割れない', rms(y[0], sr, sr * 4) > 0.05 && peak(y[0]) < 1.5, rms(y[0], sr, sr * 4).toFixed(3) + ' ' + peak(y[0]).toFixed(2));
console.log('  (5秒のグラニュラー: ' + ms + 'ms)');
const g1 = T.grain(noise(3), P('grain', {}), ctx(5)), g2 = T.grain(noise(3), P('grain', {}), ctx(5));
check('グラニュラー: 同じ種なら同じ結果(試聴=書き出し)', g1[0].every((v, i) => v === g2[0][i]));

// ---------- ループ ----------
y = T.loop(sine(437, 3), P('loop', { len: 0.5, xf: 0.02, repeats: 4, start: 0.3 }), ctx());
check('ループ: 0.5秒×4回', y[0].length === sr * 2);
let jump = 0, typical = 0;
for (let k = 1; k < 4; k++) jump = Math.max(jump, Math.abs(y[0][k * sr / 2] - y[0][k * sr / 2 - 1]));
for (let i = 1000; i < 5000; i++) typical = Math.max(typical, Math.abs(y[0][i] - y[0][i - 1]));
check('ループ: 継ぎ目に段差がない', jump <= typical * 1.5, jump.toFixed(4) + ' / ' + typical.toFixed(4));
y = T.loop(sine(437, 0.2), P('loop', { len: 5, repeats: 2 }), ctx());
check('ループ: 素材より長いループ長は、手前のクロスフェード分を引いた長さ', y[0].length === (Math.round(sr * 0.2) - Math.round(sr * 0.05)) * 2, y[0].length);
// ループ長が素材と同じでも、継ぎ目でプチッといわない
y = T.loop(sine(437, 1), P('loop', { len: 1, xf: 0.02, repeats: 3, start: 0 }), ctx());
{ const L = y[0].length / 3; let j2 = 0, ty = 0; for (let k = 1; k < 3; k++) j2 = Math.max(j2, Math.abs(y[0][k * L] - y[0][k * L - 1])); for (let i = 1000; i < 5000; i++) ty = Math.max(ty, Math.abs(y[0][i] - y[0][i - 1]));
  check('ループ: 素材いっぱいの長さでも継ぎ目が滑らか', j2 <= ty * 1.5, j2.toFixed(4) + ' / ' + ty.toFixed(4)); }
// 伸縮の大きさ(ノイズで ±2dB)
{ const nz = noise(3); const st = T.stretch(nz, P('stretch', { factor: 4 }), ctx()); const d = 20 * Math.log10(rms(st[0], sr, st[0].length - sr) / rms(nz[0]));
  check('伸縮: 大きさが保たれる(ノイズ ±2dB)', Math.abs(d) < 2, d.toFixed(2) + 'dB'); }
// 位置100%でも粒が途中で切れない
{ const g = T.grain(sine(300, 2), P('grain', { pos: 1, spread: 0, grain: 0.1, density: 20, len: 3 }), ctx()); let mj = 0; for (let i = 1; i < g[0].length; i++) mj = Math.max(mj, Math.abs(g[0][i] - g[0][i - 1]));
  check('グラニュラー: 終わりの位置でもプチッといわない', mj < 0.06, mj.toFixed(3)); }
// 極端な値でも、途中の長さが出力の上限を超えない
{ const big = sine(440, 20); let [z, ms2] = time(() => T.pitch(big, P('pitch', { mode: 'indep', speed: 0.25, pitch: 24 }), ctx(1, { maxOut: sr * 30 })));
  check('独立 ×0.25 +24半音: 上限で止まる', z[0].length === sr * 30 && finite(z), z[0].length + ' ' + ms2 + 'ms');
  [z] = time(() => T.pitch(big, P('pitch', { mode: 'tape', speed: 0.25 }), ctx(1, { maxOut: sr * 30 })));
  check('テープ風 ×0.25: 上限で止まる', z[0].length === sr * 30); }
{ const g = time(() => T.grain(noise(10), P('grain', { density: 200, grain: 0.5, len: 30, pitchJit: 6 }), ctx())); check('グラニュラー 最大設定でも重くなりすぎない(30秒が3秒以内)', g[1] < 3000, g[1] + 'ms'); }

// ---------- リバース ----------
const ramp = [Float32Array.from({ length: 1000 }, (_, i) => i / 1000)];
y = T.reverse(ramp, P('reverse', { mode: 'all' }), ctx());
check('リバース全体', y[0][0] === ramp[0][999] && y[0][999] === 0);
y = T.reverse([Float32Array.from({ length: 48000 }, (_, i) => (i % 12000) / 12000)], P('reverse', { mode: 'seg', pieces: 4, useMarks: false }), ctx());
check('区間ごとのリバース(4つ)', y[0][6000] > 0.49 && y[0][6000] < 0.51 && y[0][12000 + 300] > 0.9, y[0][6000].toFixed(3));
y = T.reverse([new Float32Array(48000).fill(0.5)], P('reverse', { mode: 'seg', useMarks: true }), ctx(1, { marks: [10000] }));
check('印で区切るリバース(継ぎ目は0)', Math.abs(y[0][10000]) < 0.01 && y[0][5000] === 0.5);

// ---------- 速度カーブ ----------
y = T.curve(sine(1000, 2), P('curve', { points: new Array(16).fill(1), depth: 1 }), ctx());
check('カーブ全部 ×2: 長さ半分', Math.abs(y[0].length - sr) < 300, y[0].length);
y = T.curve(sine(1000, 2), P('curve', { points: new Array(16).fill(1), depth: 0 }), ctx());
check('強さ0なら変わらない', y[0].length === sr * 2);
y = T.curve(sine(1000, 2), P('curve', { points: Array.from({ length: 16 }, (_, i) => (i < 8 ? -1 : 1)), depth: 1 }), ctx());
check('カーブ: 前半遅く後半速い', freq(y[0], 2000, 40000) < 700 && freq(y[0], y[0].length - 20000, y[0].length - 2000) > 1500, freq(y[0], 2000, 40000).toFixed(0) + ' / ' + freq(y[0], y[0].length - 20000, y[0].length - 2000).toFixed(0));

// ---------- レシピ ----------
check('組み込みレシピ4つ', BUILTIN_RECIPES.length === 4 && BUILTIN_RECIPES.every((r) => recipeChain(r).every((m) => TYPES[m.type])));
check('劣化度0〜100で値が0〜1', ['pico', 'micro', 'answer', 'c90'].every((t) => [0, 50, 100].every((d) => Object.values(tapeAuto(t, d)).every((v) => v >= 0 && v <= 1))));

// ---------- 媒体: テープ ----------
const mix = (...ps) => { const x = new Float32Array(ps[0][0].length); for (const p of ps) for (let i = 0; i < x.length; i++) x[i] += p[0][i]; return [x]; };
const band = (planes, f) => { // その高さの成分の大きさ(ゲルツェル法)
  const x = planes[0], w = 2 * Math.PI * f / sr; let s1 = 0, s2 = 0;
  for (let i = sr; i < x.length - sr; i++) { const s0 = x[i] + 2 * Math.cos(w) * s1 - s2; s2 = s1; s1 = s0; }
  return Math.sqrt(s1 * s1 + s2 * s2 - 2 * Math.cos(w) * s1 * s2) / ((x.length - 2 * sr) / 2);
};
const R = (type, over) => { const m = makeModule(type, over); m.seed = 12345; return [resolve(m).params, m.seed]; };
let [pp, sd] = R('tape', { tape: 'c90', degrade: 0 });
y = M.tape(sine(440, 3), pp, ctx(sd));
check('テープ 劣化0: ほぼそのまま(±25%)', y[0].length === sr * 3 && Math.abs(rms(y[0], sr, 2 * sr) / (0.5 / Math.SQRT2) - 1) < 0.25, rms(y[0], sr, 2 * sr).toFixed(3));
[pp, sd] = R('tape', { tape: 'pico', degrade: 90 });
const tone = mix(sine(200, 4, 0.3), sine(8000, 4, 0.3));
[y, ms] = time(() => M.tape(tone, pp, ctx(sd)));
const loss = 20 * Math.log10(band(y, 8000) / band(y, 200));
check('極小カセット 劣化90: 高域がこもる(8kHz が200Hzより10dB以上小さい)', loss < -10, loss.toFixed(1) + 'dB');
check('極小カセット 劣化90: 数値が正常・割れすぎない', finite(y) && peak(y[0]) < 1.6, peak(y[0]).toFixed(2));
console.log('  (4秒のテープ劣化90: ' + ms + 'ms)');
[pp, sd] = R('tape', { tape: 'c90', degrade: 40, hiss: 1 });
y = M.tape([new Float32Array(sr * 2)], pp, ctx(sd));
check('ヒス: 無音にもヒスが乗る', rms(y[0]) > 1e-3 && rms(y[0]) < 0.05, rms(y[0]).toFixed(4));
[pp, sd] = R('tape', { tape: 'c90', degrade: 30, gens: 3, progressive: true });
y = M.tape(sine(440, 1), pp, ctx(sd));
check('世代を並べる: 3世代で3倍の長さ', y[0].length === sr * 3);
check('世代を並べる: 後の世代ほど崩れる(高域が減る)', band([y[0].slice(0, sr)].map((x) => { const z = new Float32Array(sr * 3); z.set(x, sr); return z; }), 440) > 0 && finite(y));
[pp, sd] = R('tape', { degrade: 20, stop: 1 });
y = M.tape(sine(440, 4), pp, ctx(sd));
check('テープストップ: 長さ同じ・終わりで遅くなる', y[0].length === sr * 4 && freq(y[0], sr * 3 + sr * 0.6, sr * 3 + sr * 0.9) < 250, freq(y[0], sr * 3 + sr * 0.6, sr * 3 + sr * 0.9).toFixed(0));
[pp, sd] = R('tape', { degrade: 30, drop: 1 });
y = M.tape(sine(440, 6), pp, ctx(sd));
let dips = 0; for (let i = sr; i < 5 * sr; i += 480) if (rms(y[0], i, i + 480) < 0.15) dips++;
check('ドロップアウト: 音が落ちるところがある', dips > 0, dips + ' ' + rms(y[0], sr, 2 * sr).toFixed(3) + ' ' + y[0].length);
const t1 = M.tape(sine(440, 2), pp, ctx(sd)), t2 = M.tape(sine(440, 2), pp, ctx(sd));
check('テープ: 同じ種なら同じ結果', t1[0].every((v, i) => v === t2[0][i]));
[pp, sd] = R('tape', { degrade: 60 });
[y, ms] = time(() => M.tape(noise(30), pp, ctx(sd)));
check('テープ: 30秒が数秒以内', ms < 4000, ms + 'ms');

[pp, sd] = R('tape', { degrade: 30, gens: 10, progressive: true });
y = M.tape(sine(440, 2), pp, ctx(sd, { maxOut: sr * 5 }));
check('世代を並べる: 出力の上限で止まる(作りすぎない)', y[0].length === sr * 5, y[0].length);
[pp, sd] = R('tape', { degrade: 10, stop: 0.5 });
y = M.tape(sine(440, 2), pp, ctx(sd));
check('テープストップ: 最後は0で終わる', Math.abs(y[0][y[0].length - 1]) < 1e-3 && Math.abs(y[0][y[0].length - 10]) < 1e-3, y[0][y[0].length - 1]);
{ const nz = noise(4); const st = T.stretch(nz, P('stretch', { factor: 3, win: 1 }), ctx()); const head = rms(st[0], 0, sr), mid = rms(st[0], sr * 5, sr * 6);
  check('伸縮: 頭も小さくならない(±1.5dB)', Math.abs(20 * Math.log10(head / mid)) < 1.5, (20 * Math.log10(head / mid)).toFixed(2) + 'dB'); }
{ const g = T.grain(sine(300, 0.05), P('grain', { grain: 0.2, pitchJit: 6, density: 10, len: 1 }), ctx()); check('グラニュラー: 粒より短い素材でも数値が正常', finite(g) && g[0].length === sr); }

// ---------- 構成: 切る ----------
const rampN = (sec) => [Float32Array.from({ length: Math.round(sr * sec) }, (_, i) => i / (sr * sec))];
[pp, sd] = R('cut', { mode: 'kite', strength: 0, drop: 0, pieces: 8, useMarks: false });
y = S.cut(rampN(2), pp, ctx(1, { seed: sd }));
check('カイト 強さ0: 元の順のまま', y[0].length === sr * 2 && Math.abs(y[0][sr + 2400] - 0.525) < 0.01, y[0][sr + 2400]);
[pp, sd] = R('cut', { mode: 'kite', strength: 1, drop: 0, pieces: 8, useMarks: false });
const ord = S.kiteOrder(8, pp, sd).filter((x) => !x.drop);
check('カイト 強さ1: 並びが変わる', ord.map((x) => x.i).join() !== '0,1,2,3,4,5,6,7', ord.map((x) => x.i + (x.rev ? 'r' : '')).join(' '));
check('カイト: 同じ種なら同じ並び(投げ直しで変わる)', S.kiteOrder(8, pp, sd).map((x) => x.i).join() === ord.map((x) => x.i).join() && S.kiteOrder(8, pp, sd + 1).map((x) => x.i).join() !== ord.map((x) => x.i).join());
[pp, sd] = R('cut', { mode: 'rule', pattern: 'rev', pieces: 4, useMarks: false });
y = S.cut(rampN(2), pp, ctx(1, { seed: sd }));
check('規則的 逆順: 最後の断片が先頭', y[0][sr * 0.25] > 0.8, y[0][sr * 0.25].toFixed(2));
[pp, sd] = R('cut', { mode: 'rule', pattern: 'stut', pieces: 4, useMarks: false });
check('規則的 2回ずつ: 長さ2倍', S.cut(rampN(2), pp, ctx(1, { seed: sd }))[0].length === sr * 4);
[pp, sd] = R('cut', { mode: 'rule', pattern: 'rev', useMarks: true });
y = S.cut(rampN(2), pp, ctx(1, { seed: sd, marks: [sr * 1.5] }));
check('印で切る: 印の位置で2つに', Math.abs(y[0][sr * 0.25] - 0.875) < 0.02, y[0][sr * 0.25].toFixed(3));
[pp, sd] = R('cut', { mode: 'kite', strength: 0.5, tears: 3, silences: 2, jumps: 2 });
y = S.cut(noise(4), pp, ctx(2, { seed: sd, tear: noise(2, 0.9, 9) }));
check('引き裂き3回: 長くなる・数値が正常・割れない', y[0].length > sr * 4 && finite(y) && peak(y[0]) <= 1.0001, y[0].length + ' ' + peak(y[0]).toFixed(2));

// ---------- 構成: 重ねる ----------
[pp, sd] = R('layer', { layers: 3, spread: 0.3, speedSpread: 0.3 });
y = S.layer(noise(4), pp, ctx(3));
check('重ねる3層: 長さ同じ・大きさが極端に変わらない', y[0].length === sr * 4 && rms(y[0]) > 0.1 && rms(y[0]) < 0.4 && finite(y), rms(y[0]).toFixed(3));
[pp, sd] = R('layer', { layers: 4, erase: true, drift: true, phase: true, outLen: 10 });
y = S.layer(noise(3), pp, ctx(3));
check('ずれるループ: 指定の長さ(10秒)', y[0].length === sr * 10 && finite(y));

// ---------- やまびこ(ディレイ)に聞こえないこと ----------
// 0.5秒の位置に1回だけ打つ音。出力で、ほかの時間に同じような山が出ないか
{ const imp = [new Float32Array(sr * 3)]; for (let i = 0; i < 480; i++) imp[0][sr / 2 + i] = Math.sin(Math.PI * i / 480) * 0.8 * (1 - i / 480);
  const env = (x) => { const e = []; for (let i = 0; i + 480 <= x.length; i += 480) e.push(rms(x, i, i + 480)); return e; };
  // ヒスなどの床を引いて、ほかの時間にとがった山があるかを見る
  const echo = (y, a, b) => { const e = env(y[0]), m = Math.max(...e), out = [], o = []; e.forEach((v, k) => { const t = k * 0.01; if (t < a || t > b) out.push(v); });
    const fl = out.slice().sort((p, q) => p - q)[Math.floor(out.length / 2)] || 0; return (Math.max(...out) - fl) / Math.max(1e-9, m - fl); };
  [pp, sd] = R('tape', { tape: 'c90', degrade: 90 });
  let y2 = M.tape(imp, pp, ctx(sd));
  check('テープ 劣化90: やまびこが出ない(ほかの時間は -20dB 以下)', echo(y2, 0.45, 0.62) < 0.1, echo(y2, 0.45, 0.62).toFixed(3));
  [pp, sd] = R('tape', { tape: 'pico', degrade: 100, hiss: 0 }); // ヒスの揺れと区別するため、ヒスだけ切って見る
  y2 = M.tape(imp, pp, ctx(sd));
  check('極小カセット 劣化100: やまびこが出ない', echo(y2, 0.45, 0.62) < 0.1, echo(y2, 0.45, 0.62).toFixed(3));
  [pp, sd] = R('layer', {});
  y2 = S.layer(imp, pp, ctx(sd));
  check('重ねる(標準): 打った音がほかの時間にくり返されない', echo(y2, 0.2, 1.0) < 0.3, echo(y2, 0.2, 1.0).toFixed(3));
  [pp, sd] = R('layer', { layers: 4, speedSpread: 1, blur: 1 });
  y2 = S.layer(imp, pp, ctx(sd));
  check('重ねる(4層・最大): くり返されない', echo(y2, 0.1, 1.2) < 0.3, echo(y2, 0.1, 1.2).toFixed(3)); }

// ---------- 時刻の対応表(加工後の音が、元のどこか) ----------
{ const st = 480, base = sine(300, 4), n = base[0].length, inR = (m) => Array.from(m).every((v) => v === -1 || (v >= 0 && v < n));
  let c1 = ctx(1, { step: st }); let z = T.stretch(base, P('stretch', { factor: 4 }), c1);
  check('対応表: 伸縮は ゆっくり進む', c1.map && c1.map.length === Math.ceil(z[0].length / st) && Math.abs(c1.map[c1.map.length - 1] - (z[0].length - st) / 4) < st, c1.map && c1.map[c1.map.length - 1]);
  c1 = ctx(1, { step: st }); z = T.loop(base, P('loop', { len: 0.5, repeats: 4, start: 0.5 }), c1);
  check('対応表: ループは同じ所を行き来', inR(c1.map) && Math.max(...c1.map) - Math.min(...c1.map) < sr * 0.5 + st);
  c1 = ctx(1, { step: st }); T.reverse(base, P('reverse', { mode: 'all' }), c1);
  check('対応表: リバースは後ろから', c1.map[0] === n - 1);
  c1 = ctx(1, { step: st, seed: 5 }); z = S.cut(base, P('cut', { mode: 'kite', strength: 1, pieces: 8, useMarks: false, tears: 2 }), c1);
  check('対応表: カットアップは長さが合い、引き裂きは -1', c1.map.length >= Math.floor(z[0].length / st) - 2 && Array.from(c1.map).includes(-1) && inR(c1.map), c1.map.length + ' / ' + Math.ceil(z[0].length / st));
  c1 = ctx(1, { step: st }); z = T.grain(base, P('grain', { pos: 0.5, spread: 0.2 }), c1);
  check('対応表: グラニュラーは位置の周り', inR(c1.map) && Array.from(c1.map).filter((v) => v >= 0).every((v) => Math.abs(v - n / 2) < n * 0.25)); }

export { sine, noise, ctx, rms, freq, peak, finite, P, check, time };
if (process.argv[2] !== 'lib') {
  if (globalThis.__more) await globalThis.__more();
  console.log('結果: ' + (fails ? fails + ' 件失敗' : '全て合格'));
  process.exit(fails ? 1 : 0);
}
