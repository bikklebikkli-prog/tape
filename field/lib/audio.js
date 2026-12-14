// 音声の入口と出口: 共通の AudioContext、録音、試聴
let ctx = null;
let ready = null;

export async function getCtx() {
  if (!ctx) ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
  if (ctx.state !== 'running') await ctx.resume();
  if (!ready) ready = ctx.audioWorklet.addModule(new URL('./rec-worklet.js', import.meta.url));
  await ready;
  return ctx;
}

export const MODES = {
  mat: { echoCancellation: { exact: false }, noiseSuppression: { exact: false }, autoGainControl: { exact: false } },
  phone: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
};

export class Recorder {
  constructor() {
    this.onLevel = null;
    this.onError = null;
    this.active = false;
  }

  async start({ id, mode }) {
    if (this.active) throw new Error('すでに録音中です');
    this.active = true;
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: Object.assign({ channelCount: { ideal: 2 } }, MODES[mode]) });
      } catch (e) {
        if (mode !== 'mat' || e.name !== 'OverconstrainedError') throw e;
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      }
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      const st = track.getSettings ? track.getSettings() : {};
      const c = await getCtx();
      this.channels = Math.min(2, st.channelCount || 1);
      this.sampleRate = c.sampleRate;
      this.src = c.createMediaStreamSource(stream);
      this.node = new AudioWorkletNode(c, 'field-recorder', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: this.channels, channelCountMode: 'explicit' });
      this.worker = new Worker(new URL('./rec-worker.js', import.meta.url));
      const ch = new MessageChannel();
      const opened = new Promise((res, rej) => {
        this.worker.onmessage = (e) => {
          const d = e.data;
          if (d.type === 'opened') res();
          else if (d.type === 'error') { rej(new Error(d.message)); if (this.onError) this.onError(new Error(d.message)); }
          else if (d.type === 'closed' && this.closedRes) this.closedRes(d);
        };
      });
      this.worker.postMessage({ cmd: 'open', id, channels: this.channels, sampleRate: this.sampleRate, port: ch.port2 }, [ch.port2]);
      await opened;
      this.node.port.postMessage({ type: 'port', port: ch.port1 }, [ch.port1]);
      this.node.port.onmessage = (e) => { if (e.data.type === 'level' && this.onLevel) this.onLevel(e.data); };
      this.src.connect(this.node);
      this.t0 = c.currentTime;
      return {
        channels: this.channels, sampleRate: this.sampleRate, deviceLabel: track.label,
        processingOff: st.echoCancellation === false && st.noiseSuppression === false && st.autoGainControl === false
      };
    } catch (e) {
      this.cleanup();
      throw e;
    }
  }

  elapsed() {
    return this.active && ctx ? Math.max(0, ctx.currentTime - this.t0) : 0;
  }

  async stop() {
    if (!this.active || !this.node) return null;
    const closed = new Promise((res) => { this.closedRes = res; });
    this.node.port.postMessage('stop');
    const timeout = new Promise((res) => setTimeout(() => res(null), 5000));
    const result = await Promise.race([closed, timeout]);
    this.cleanup();
    return result; // { frames, peaks } / 失敗時は null
  }

  cleanup() {
    try { if (this.src) this.src.disconnect(); } catch (e) { /* 済み */ }
    try { if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); } } catch (e) { /* 済み */ }
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.worker) this.worker.terminate();
    this.src = this.node = this.stream = this.worker = this.closedRes = null;
    this.active = false;
  }
}

export class Player {
  constructor() { this.source = null; this.onEnd = null; }
  async play(planes, sampleRate, from = 0) {
    this.stop();
    const c = await getCtx();
    const buf = c.createBuffer(planes.length, planes[0].length, sampleRate);
    planes.forEach((p, i) => buf.copyToChannel(p, i));
    const s = c.createBufferSource();
    s.buffer = buf;
    s.connect(c.destination);
    s.onended = () => { if (this.source === s) { this.source = null; if (this.onEnd) this.onEnd(); } };
    s.start(0, from);
    this.source = s;
    this.t0 = c.currentTime - from;
    this.duration = buf.duration;
  }
  position() { return this.source && ctx ? Math.min(this.duration, ctx.currentTime - this.t0) : 0; }
  playing() { return !!this.source; }
  stop() {
    if (this.source) { const s = this.source; this.source = null; try { s.stop(); } catch (e) { /* 済み */ } s.disconnect(); }
  }
}
