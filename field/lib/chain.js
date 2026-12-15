// チェーンの部品(モジュール)の一覧。画面と計算係(worker)の両方から使う。DOM には触らない
// 値は「主つまみ1本 → XYパッド → 詳細」の3段で触る。main がつまみ、xy がパッドの2つ

export const KINDS = {
  time: { label: '時間', color: '#4A90D9' },
  media: { label: '媒体', color: '#E8913A' },
  struct: { label: '構成', color: '#9B6BD6' }
};

// p(key, label, min, max, def, opts)
const p = (key, label, min, max, def, o = {}) => Object.assign({ key, label, min, max, def, step: 0, scale: 'lin', unit: '' }, o);
const e = (key, label, options, def) => ({ key, label, options, def, enum: true }); // options: [[値, 表示], ...]
const b = (key, label, def) => ({ key, label, def, bool: true });

export const TYPES = {
  // ---------- 時間(青) ----------
  pitch: {
    kind: 'time', label: 'ピッチと速度', main: 'speed', xy: ['speed', 'pitch'],
    params: [
      e('mode', 'つながり', [['tape', 'テープ風(連動)'], ['indep', '独立']], 'tape'),
      p('speed', '速度', 0.25, 4, 1, { scale: 'log', unit: '×' }),
      p('pitch', 'ピッチ', -24, 24, 0, { step: 0.1, unit: '半音' })
    ]
  },
  stretch: {
    kind: 'time', label: '伸縮', main: 'factor', xy: ['factor', 'win'],
    params: [
      p('factor', '伸縮率', 2, 50, 8, { scale: 'log', unit: '倍' }),
      p('win', '窓の長さ', 0.05, 1, 0.25, { scale: 'log', unit: '秒' }),
      p('maxLen', '長さの上限', 10, 600, 120, { scale: 'log', unit: '秒' })
    ]
  },
  grain: {
    kind: 'time', label: 'フリーズ / グラニュラー', main: 'pos', xy: ['grain', 'density'],
    params: [
      p('pos', '位置', 0, 1, 0.5, { unit: '' }),
      p('grain', '粒の長さ', 0.01, 0.5, 0.08, { scale: 'log', unit: '秒' }),
      p('density', '密度', 2, 200, 30, { scale: 'log', unit: '粒/秒' }),
      p('spread', 'ばらつき', 0, 1, 0.1),
      p('pitchJit', '音程のばらつき', 0, 12, 0, { unit: '半音' }),
      p('len', '出力の長さ', 1, 120, 10, { scale: 'log', unit: '秒' })
    ]
  },
  loop: {
    kind: 'time', label: 'ループ', main: 'len', xy: ['len', 'xf'],
    params: [
      p('len', 'ループ長', 0.05, 20, 1, { scale: 'log', unit: '秒' }),
      p('xf', 'クロスフェード', 0.002, 1, 0.05, { scale: 'log', unit: '秒' }),
      p('start', '始まりの位置', 0, 1, 0),
      p('repeats', '回数', 1, 32, 4, { step: 1, unit: '回' })
    ]
  },
  reverse: {
    kind: 'time', label: 'リバース', main: 'pieces', xy: null,
    params: [
      e('mode', 'かけ方', [['all', '全体'], ['seg', '区間ごと']], 'all'),
      p('pieces', '区間の数', 2, 32, 4, { step: 1, unit: '個' }),
      b('useMarks', '印で区切る', true)
    ]
  },
  curve: {
    kind: 'time', label: '速度カーブ', main: 'depth', xy: null, curve: true,
    params: [
      p('depth', '強さ', 0, 1, 1),
      { key: 'points', label: 'カーブ', def: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], curve: true } // log2(速度) -2〜+2
    ]
  },
  // ---------- 媒体(橙) ----------
  tape: {
    kind: 'media', label: 'テープ', main: 'degrade', xy: ['sat', 'wow'], seeded: true,
    params: [
      e('tape', '種類', [['pico', '極小カセット'], ['micro', 'マイクロカセット'], ['answer', '留守電テープ'], ['c90', 'すり切れC90']], 'c90'),
      p('degrade', '劣化度', 0, 100, 40, { step: 1 }),
      // ここから下は劣化度に連動する(null = 自動)。触ると個別に上書き
      p('sat', '飽和', 0, 1, null, { auto: true }),
      p('wow', '揺れ', 0, 1, null, { auto: true }),
      p('flutter', '速い揺れ', 0, 1, null, { auto: true }),
      p('hf', '高域の劣化', 0, 1, null, { auto: true }),
      p('hiss', 'ヒス・ハム', 0, 1, null, { auto: true }),
      p('drop', 'ドロップアウト', 0, 1, null, { auto: true }),
      p('print', '転写(前後にうすいエコー)', 0, 1, null, { auto: true }),
      p('stop', 'テープストップ', 0, 1, 0),
      p('gens', '世代', 1, 10, 1, { step: 1, unit: '回' }),
      b('progressive', '世代を並べる(周回ごとに崩れる)', false)
    ]
  },
  // ---------- 構成(紫) ----------
  cut: {
    kind: 'struct', label: '切る(カットアップ)', main: 'strength', xy: ['strength', 'drop'], seeded: true,
    params: [
      e('mode', 'やり方', [['kite', 'カイト(放り投げる)'], ['rule', '規則的']], 'kite'),
      p('strength', '投げる強さ', 0, 1, 0.5),
      p('pieces', '断片の数', 2, 64, 8, { step: 1, unit: '個' }),
      b('useMarks', '印で切る', true),
      e('pattern', '規則', [['rev', '逆順'], ['alt', '1つおきに反転'], ['zip', '両端から交互'], ['stut', '2回ずつ']], 'rev'),
      p('drop', '抜き取り', 0, 1, 0.1),
      p('tears', '引き裂き(別素材)', 0, 10, 0, { step: 1, unit: '回' }),
      p('silences', '急な無音', 0, 10, 0, { step: 1, unit: '回' }),
      p('jumps', '急な音量の跳ね上がり', 0, 10, 0, { step: 1, unit: '回' }),
      { key: 'tearSrc', label: '引き裂きの素材', def: '', take: true }
    ]
  },
  layer: {
    // 同じ音を時間でずらすとディレイに聞こえる。層ごとに速さ・向き・にじみを変えて「重なり」にする
    kind: 'struct', label: '重ねる', main: 'speedSpread', xy: ['speedSpread', 'blur'], seeded: true,
    params: [
      p('layers', '層の数', 2, 4, 3, { step: 1, unit: '層' }),
      p('speedSpread', '層の違い(速さ・高さ)', 0, 1, 0.5),
      p('blur', 'にじみ(輪郭を溶かす)', 0, 1, 0.5),
      b('mixRev', '逆回しを混ぜる', false),
      p('spread', '始まりのずらし', 0, 1, 0),
      p('gainFall', '奥の層の小ささ', 0, 1, 0.3),
      b('erase', '消し残り(古い層ほど薄くこもる)', false),
      b('drift', '移ろい(層ごとにゆっくり変わる)', false),
      b('phase', 'ずれるループ(長さの違うループ)', false),
      p('outLen', 'ずれるループの長さ', 5, 180, 30, { scale: 'log', unit: '秒' })
    ]
  }
};

export const ADD_MENU = {
  time: ['pitch', 'stretch', 'grain', 'loop', 'reverse', 'curve'],
  media: ['tape'],
  struct: ['cut', 'layer']
};

let uid = 0;
export function newSeed() { return (Math.random() * 0x7fffffff) | 0; }
export function makeModule(type, over = {}) {
  const t = TYPES[type];
  const params = {};
  for (const q of t.params) params[q.key] = Array.isArray(q.def) ? q.def.slice() : q.def;
  Object.assign(params, over);
  const m = { id: 'm' + Date.now().toString(36) + (uid++).toString(36), type, on: true, params };
  if (t.seeded) m.seed = newSeed();
  return m;
}
export const paramDef = (type, key) => TYPES[type].params.find((q) => q.key === key);

// つまみの位置(0〜1)と値の行き来
export function toUnit(q, v) {
  if (q.scale === 'log') return Math.log(v / q.min) / Math.log(q.max / q.min);
  return (v - q.min) / (q.max - q.min);
}
export function fromUnit(q, u) {
  u = Math.max(0, Math.min(1, u));
  let v = q.scale === 'log' ? q.min * Math.pow(q.max / q.min, u) : q.min + u * (q.max - q.min);
  if (q.step) v = Math.round(v / q.step) * q.step;
  return Math.max(q.min, Math.min(q.max, +v.toFixed(6)));
}
export function fmtVal(q, v) {
  if (q.enum) return (q.options.find((o) => o[0] === v) || [v, String(v)])[1];
  if (q.bool) return v ? 'オン' : 'オフ';
  if (v == null) return '自動';
  if (q.key === 'pos' || q.key === 'start' || (q.min === 0 && q.max === 1)) return Math.round(v * 100) + '%';
  if (q.unit === '秒') return (v < 1 ? (v * 1000).toFixed(0) + 'ms' : v.toFixed(v < 10 ? 2 : 1) + '秒');
  if (q.unit === '×') return '×' + v.toFixed(2);
  if (q.unit === '半音') return (v > 0 ? '+' : '') + v.toFixed(1) + '半音';
  if (q.step === 1 || Number.isInteger(v)) return Math.round(v) + q.unit;
  return v.toFixed(2) + q.unit;
}

// ---------- 媒体: 劣化度から各要素へ(テープの種類ごとに効き方を変える) ----------
// 各要素は 0〜1。w は劣化度に対する効きの強さ、base は劣化度0でも残る分
const PROFILES = {
  // 揺れは控えめ(大きいとコーラスやディレイのように聞こえる)。転写(前後のエコー)は自動ではかけない
  pico: { sat: [0.15, 1.0], wow: [0.04, 0.4], flutter: [0.08, 0.5], hf: [0.35, 0.65], hiss: [0.2, 0.8], drop: [0.05, 0.6], print: [0, 0], hp: 180, delay: 0.4 },
  micro: { sat: [0.1, 0.6], wow: [0.02, 0.3], flutter: [0.1, 0.45], hf: [0.45, 0.5], hiss: [0.2, 0.7], drop: [0.05, 0.5], print: [0, 0], hp: 300, delay: 0.6 },
  answer: { sat: [0.1, 0.7], wow: [0.04, 0.45], flutter: [0.05, 0.3], hf: [0.5, 0.45], hiss: [0.1, 0.5], drop: [0.1, 0.9], print: [0, 0], hp: 350, delay: 0.8 },
  c90: { sat: [0.05, 0.7], wow: [0.02, 0.3], flutter: [0.03, 0.3], hf: [0.05, 0.6], hiss: [0.1, 0.6], drop: [0.02, 0.8], print: [0, 0], hp: 40, delay: 1.4 }
};
export function tapeAuto(tape, degrade) {
  const pr = PROFILES[tape] || PROFILES.c90, d = Math.max(0, Math.min(100, degrade)) / 100;
  const o = {};
  for (const k of ['sat', 'wow', 'flutter', 'hf', 'hiss', 'drop', 'print']) o[k] = Math.min(1, pr[k][0] + pr[k][1] * Math.pow(d, 1.2));
  return o;
}
export const tapeProfile = (tape) => PROFILES[tape] || PROFILES.c90;

// 計算係に渡す形にする(自動の値を埋める)
export function resolve(m) {
  const t = TYPES[m.type], out = Object.assign({}, m.params);
  if (m.type === 'tape') {
    const a = tapeAuto(out.tape, out.degrade);
    for (const k of Object.keys(a)) if (out[k] == null) out[k] = a[k];
    const pr = tapeProfile(out.tape);
    out.hp = pr.hp; out.delay = pr.delay;
  }
  return { type: m.type, kind: t.kind, params: out, seed: m.seed || 1 };
}
export const activeChain = (chain) => (chain || []).filter((m) => m.on && TYPES[m.type]);
// 媒体の劣化の強さ(棚のラベルの黄ばみ用)
export function chainDegrade(chain) {
  let d = 0;
  for (const m of activeChain(chain)) if (m.type === 'tape') d = Math.max(d, Math.min(100, m.params.degrade * Math.sqrt(m.params.gens || 1)));
  return d;
}
// 一言の説明(閉じたカードに出す)
export function summary(m) {
  const t = TYPES[m.type], q = paramDef(m.type, t.main);
  const P = m.params;
  if (m.type === 'pitch') return P.mode === 'tape' ? fmtVal(q, P.speed) + '(テープ風)' : '速度 ' + fmtVal(q, P.speed) + '・' + fmtVal(paramDef('pitch', 'pitch'), P.pitch);
  if (m.type === 'tape') return fmtVal(paramDef('tape', 'tape'), P.tape) + '・劣化 ' + P.degrade + (P.gens > 1 ? '・' + P.gens + '世代' : '');
  if (m.type === 'cut') return P.mode === 'kite' ? 'カイト・強さ ' + Math.round(P.strength * 100) + '%' : '規則的・' + fmtVal(paramDef('cut', 'pattern'), P.pattern);
  if (m.type === 'reverse') return P.mode === 'all' ? '全体' : '区間ごと';
  return q.label + ' ' + fmtVal(q, P[t.main]);
}

// ---------- レシピ(組み込み) ----------
export const BUILTIN_RECIPES = [
  { id: 'r-decay', name: '減衰テープループ', note: '周回のたびに崩れていく', chain: [
    ['loop', { len: 2, xf: 0.08, repeats: 1 }], ['tape', { tape: 'c90', degrade: 35, gens: 8, progressive: true }]] },
  { id: 'r-magnet', name: '磁気の重なり', note: '参照: MAAAA『The Unmaking』', chain: [
    ['loop', { len: 3, xf: 0.1, repeats: 2 }], ['tape', { tape: 'c90', degrade: 55, sat: 0.95 }],
    ['layer', { layers: 3, erase: true, drift: true }], ['cut', { mode: 'kite', strength: 0.3, tears: 3, silences: 2, jumps: 1 }]] },
  { id: 'r-pico', name: '媒体まかせ', note: '参照: Ethan Chambers『PICO-NOISE』', chain: [
    ['tape', { tape: 'pico', degrade: 90 }]] },
  { id: 'r-drone', name: 'ドローン化', note: '伸ばしてループ', chain: [
    ['stretch', { factor: 20, win: 0.4 }], ['loop', { len: 8, xf: 1, repeats: 3 }]] }
];
export function recipeChain(r) {
  // 保存したレシピは種(投げた結果)もそのまま。id だけ新しくする
  return r.chain.map((x) => (Array.isArray(x) ? makeModule(x[0], x[1]) : Object.assign(JSON.parse(JSON.stringify(x)), { id: makeModule(x.type).id })));
}
