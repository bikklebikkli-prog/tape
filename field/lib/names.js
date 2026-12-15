// 素材の名前とラベル表示
const pad = (n, w = 2) => String(n).padStart(w, '0');

export function dateKey(d) {
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate());
}

// FR_20261214_001 形式。同じ日の既存の番号の最大値 + 1(削除しても番号が重ならない)
export function nextCode(existingCodes, d) {
  const prefix = 'FR_' + dateKey(d) + '_';
  let max = 0;
  for (const c of existingCodes) {
    if (c && c.startsWith(prefix)) {
      const n = parseInt(c.slice(prefix.length), 10);
      if (n > max) max = n;
    }
  }
  return prefix + pad(max + 1, 3);
}

// 棚に出す短い名前: FR_1214_003
export function shortCode(code) {
  const m = /^FR_\d{4}(\d{4})_(\d+)$/.exec(code || '');
  if (m) return 'FR_' + m[1] + '_' + m[2];
  const l = /^LP_\d{4}(\d{4})_(\d+)_(\w+)$/.exec(code || ''); // LOOP の録音: LP_1215_001 mix
  return l ? 'LP_' + l[1] + '_' + l[2] + ' ' + l[3] : (code || '');
}

export function fmtTime(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return pad(m) + ':' + pad(s);
}

export function fmtLen(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  if (s === 60) return (m + 1) + ':00';
  return m + ':' + pad(s);
}

export function fmtStamp(ms) {
  const d = new Date(ms);
  return pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
