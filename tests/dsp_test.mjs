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
check('ループ: 素材より長いループ長は素材の長さ', y[0].length === Math.round(sr * 0.2) * 2, y[0].length);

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

export { sine, noise, ctx, rms, freq, peak, finite, P, check, time };
if (process.argv[2] !== 'lib') {
  if (globalThis.__more) await globalThis.__more();
  console.log('結果: ' + (fails ? fails + ' 件失敗' : '全て合格'));
  process.exit(fails ? 1 : 0);
}
