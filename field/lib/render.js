// 切り出し係(render-worker.js)を呼ぶ窓口
export function render(job, onProgress) {
  return new Promise((res, rej) => {
    const w = new Worker(new URL('./render-worker.js', import.meta.url));
    const end = () => w.terminate();
    w.onerror = (e) => { e.preventDefault(); end(); rej(new Error('切り出し係を起動できません')); };
    w.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') { if (onProgress) onProgress(d.ratio); }
      else if (d.type === 'done') { end(); res(d.results); }
      else if (d.type === 'error') { end(); rej(new Error(d.message)); }
    };
    w.postMessage(job);
  });
}

// 切る角度 → 切り口の柔らかさ(秒)。値はアプリ独自の置き換え
export const ANGLES = { 90: 0, 60: 0.01, 45: 0.02 };
