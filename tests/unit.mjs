// 純粋な処理の単体テスト: node tests/unit.mjs
import { encodeWav, decodeWav } from '../field/lib/wav.js';
import { nextCode, shortCode, fmtTime, fmtLen } from '../field/lib/names.js';

let fails = 0;
function check(name, cond, info) {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || info === undefined ? '' : ' ' + JSON.stringify(info)));
  if (!cond) fails++;
}

// WAV: 書いて読み戻すと元に戻る
for (const bits of [16, 24, 32]) {
  for (const ch of [1, 2]) {
    const n = 1001; // 奇数長(16bitモノでデータ長が奇数にはならないが、24bitモノでは奇数になる)
    const planes = Array.from({ length: ch }, (_, c) => Float32Array.from({ length: n }, (_, i) => Math.sin(i * 0.05 + c) * 0.8));
    const buf = encodeWav(planes, 48000, bits);
    const d = decodeWav(buf);
    let err = 0;
    for (let c = 0; c < ch; c++) for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(d.planes[c][i] - planes[c][i]));
    const tol = bits === 16 ? 1 / 16000 : bits === 24 ? 1 / 4000000 : 1e-7;
    check(`WAV ${bits}bit ${ch}ch 往復`, d.sampleRate === 48000 && d.channels === ch && d.planes[0].length === n && err <= tol, { err });
    check(`WAV ${bits}bit ${ch}ch 偶数長のRIFF`, buf.byteLength % 2 === 0);
  }
}
// 範囲外の値はクリップされる
{
  const d = decodeWav(encodeWav([Float32Array.from([1.5, -1.5, 0])], 48000, 24));
  check('24bit クリップ', Math.abs(d.planes[0][0] - 1) < 1e-6 && Math.abs(d.planes[0][1] + 1) < 1e-6);
}

// 名前
const day = new Date(2026, 11, 14, 9);
check('最初の番号', nextCode([], day) === 'FR_20261214_001');
check('最大値+1(欠番があっても重ならない)', nextCode(['FR_20261214_001', 'FR_20261214_005', 'FR_20261213_009'], day) === 'FR_20261214_006');
check('別の日は数えない', nextCode(['FR_20261213_009'], day) === 'FR_20261214_001');
check('短い名前', shortCode('FR_20261214_003') === 'FR_1214_003');
check('時間表示', fmtTime(65.9) === '01:05' && fmtLen(59.6) === '1:00' && fmtLen(38.2) === '0:38');

// Service Worker のキャッシュ名と版、保存するファイルの一覧がそろっているか
import { readFileSync, readdirSync, statSync } from 'node:fs';
{
  const sw = readFileSync(new URL('../field/sw.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../field/main.js', import.meta.url), 'utf8');
  const cache = /const CACHE = '([^']+)'/.exec(sw)[1];
  const ver = /export const VERSION = '([^']+)'/.exec(main)[1];
  check('キャッシュ名 = 版', cache === ver, { cache, ver });
  const listed = new Set(JSON.parse('[' + /const FILES = \[([\s\S]*?)\]/.exec(sw)[1].replace(/'/g, '"') + ']'));
  const root = new URL('../field/', import.meta.url).pathname;
  const walk = (d) => readdirSync(d).flatMap((n) => statSync(d + n).isDirectory() ? walk(d + n + '/') : [(d + n).slice(root.length)]);
  const actual = walk(root).filter((f) => f !== 'sw.js');
  const missing = actual.filter((f) => !listed.has(f));
  check('オフライン用の一覧に漏れがない', missing.length === 0, missing);
}

// LOOP: 版とキャッシュ名、自分のファイルと、使っている FIELD の部品がすべて一覧にあるか
{
  const base = new URL('../loop/', import.meta.url);
  const sw = readFileSync(new URL('sw.js', base), 'utf8');
  const main = readFileSync(new URL('main.js', base), 'utf8');
  check('LOOP: キャッシュ名 = 版', /const CACHE = '([^']+)'/.exec(sw)[1] === /export const VERSION = '([^']+)'/.exec(main)[1]);
  const listed = new Set(JSON.parse('[' + /const FILES = \[([\s\S]*?)\]/.exec(sw)[1].replace(/'/g, '"') + ']'));
  const root = base.pathname;
  const walk = (d) => readdirSync(d).flatMap((n) => statSync(d + n).isDirectory() ? walk(d + n + '/') : [(d + n).slice(root.length)]);
  const missing = walk(root).filter((f) => f !== 'sw.js' && !listed.has(f));
  // import をたどって、FIELD 側の部品も
  const seen = new Set(), todo = ['main.js', 'lib/library.js'];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = readFileSync(new URL(f, base), 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)) {
      const rel = new URL(m[1], new URL(f, base)).pathname, r = rel.startsWith(root) ? rel.slice(root.length) : '../' + rel.slice(new URL('../', base).pathname.length);
      todo.push(r);
    }
  }
  for (const f of seen) if (!listed.has(f)) missing.push(f);
  check('LOOP: オフライン用の一覧に漏れがない(FIELD の部品も)', missing.length === 0, missing);
}

console.log(fails ? `\n${fails} 件失敗` : '\n全て合格');
process.exit(fails ? 1 : 0);
