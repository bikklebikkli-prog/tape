// 録音用の AudioWorklet。音のかたまりは保存係(Worker)へ直接送り、音量だけをメイン画面へ送る
class FieldRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null;          // 保存係へのポート
    this.size = 4096;
    this.buf = null;
    this.n = 0;
    this.stopping = false;
    this.lvSum = 0; this.lvPeak = 0; this.lvN = 0;
    this.port.onmessage = (e) => {
      const d = e.data;
      if (d && d.type === 'port') this.out = d.port;
      else if (d === 'stop') this.stopping = true;
    };
  }
  flush() {
    if (this.out && this.buf && this.n > 0) {
      const planes = this.buf.map((b) => b.slice(0, this.n));
      this.out.postMessage({ type: 'chunk', planes }, planes.map((p) => p.buffer));
    }
    this.n = 0;
  }
  take(input) {
    if (!this.buf || this.buf.length !== input.length) {
      this.flush();
      this.buf = input.map(() => new Float32Array(this.size));
    }
    const len = input[0].length;
    for (let c = 0; c < input.length; c++) this.buf[c].set(input[c], this.n);
    this.n += len;
    const x0 = input[0];
    for (let i = 0; i < len; i++) { const a = x0[i] < 0 ? -x0[i] : x0[i]; this.lvSum += a * a; if (a > this.lvPeak) this.lvPeak = a; }
    this.lvN += len;
  }
  process(inputs) {
    const input = inputs[0];
    const has = this.out && input && input.length > 0 && input[0];
    if (has) this.take(input);
    if (this.stopping) {
      this.flush(); // 最後の一片まで送ってから終える
      if (this.out) this.out.postMessage({ type: 'end' });
      this.port.postMessage({ type: 'done' });
      return false;
    }
    if (!has) return true;
    if (this.lvN >= 2048) {
      this.port.postMessage({ type: 'level', rms: Math.sqrt(this.lvSum / this.lvN), peak: this.lvPeak });
      this.lvSum = 0; this.lvPeak = 0; this.lvN = 0;
    }
    if (this.n + 128 > this.size) this.flush();
    return true;
  }
}
registerProcessor('field-recorder', FieldRecorder);
