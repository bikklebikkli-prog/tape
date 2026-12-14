// 録音: 入力を約2048フレームずつまとめてメインスレッドへ送る。'stop' で残りを送って終了する
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = null;
    this.n = 0;
    this.size = 2048;
    this.stopping = false;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.stopping = true; };
  }
  flush() {
    if (this.buf && this.n > 0) this.port.postMessage(this.buf.map((b) => b.slice(0, this.n)));
    this.n = 0;
  }
  process(inputs) {
    if (this.stopping) { this.flush(); this.port.postMessage('done'); return false; }
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) return true;
    if (!this.buf || this.buf.length !== input.length) {
      this.flush();
      this.buf = input.map(() => new Float32Array(this.size));
      this.n = 0;
    }
    const len = input[0].length;
    for (let c = 0; c < input.length; c++) this.buf[c].set(input[c], this.n);
    this.n += len;
    if (this.n + 128 > this.size) this.flush();
    return true;
  }
}
registerProcessor('recorder', Recorder);

// 負荷試験: テープ風の処理(速度・揺れ・飽和・高域の劣化・ヒス・ドロップアウト)をかけたループを N 本
// 波形はメインスレッドで作ったものを受け取る(音声スレッドでの重い準備を避ける)
class TapeLoops extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    const n = o.voices || 4;
    const waves = o.waves;
    const rates = [1, -1, 0.5, 2, 0.75, -0.5, 1.5, 0.25];
    this.voices = [];
    for (let v = 0; v < n; v++) {
      const data = waves[v % waves.length];
      const len = data.length;
      this.voices.push({
        data, len, pos: (v * 7919) % len, rate: rates[v % rates.length],
        wowPhase: v * 0.7, flutPhase: v * 1.3, lp: 0, drive: 1.5 + (v % 3), cut: 0.15 + 0.1 * (v % 3),
        drop: 1, pan: (v % 2) ? 0.3 : 0.7, seed: 99 + v
      });
    }
    this.gain = 0.35 / Math.sqrt(n);
    this.alive = true;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.alive = false; };
  }
  process(inputs, outputs) {
    if (!this.alive) return false;
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0];
    const frames = L.length;
    L.fill(0); if (R !== L) R.fill(0);
    const wowInc = 2 * Math.PI * 0.6 / sampleRate;
    const flutInc = 2 * Math.PI * 9 / sampleRate;
    for (const v of this.voices) {
      const d = v.data, len = v.len;
      for (let i = 0; i < frames; i++) {
        v.wowPhase += wowInc; v.flutPhase += flutInc;
        const sp = v.rate * (1 + 0.004 * Math.sin(v.wowPhase) + 0.0015 * Math.sin(v.flutPhase));
        v.pos += sp;
        if (v.pos >= len) v.pos -= len; else if (v.pos < 0) v.pos += len;
        const i0 = v.pos | 0;
        const i1 = i0 + 1 >= len ? 0 : i0 + 1;
        const fr = v.pos - i0;
        let x = d[i0] + (d[i1] - d[i0]) * fr;
        x = Math.tanh(x * v.drive) / v.drive;          // 飽和
        v.lp += v.cut * (x - v.lp); x = v.lp;           // 高域の劣化
        v.seed = (v.seed * 1664525 + 1013904223) >>> 0; // ヒス
        x += ((v.seed / 4294967296) - 0.5) * 0.004;
        if ((v.seed & 0xffff) === 7) v.drop = 0.2;      // まれにドロップアウト
        v.drop += (1 - v.drop) * 0.0005;
        x *= v.drop * this.gain;
        L[i] += x * (1 - v.pan);
        R[i] += x * v.pan;
      }
    }
    return true;
  }
}
registerProcessor('tape-loops', TapeLoops);
