// 音声の入口と出口: 録音(AudioWorklet + 保存係)と試聴(audio 要素でディスクから直接)
import { wavHeader } from './wav.js';

let ctx = null;
let ready = null;
let idleTimer = 0;
let busy = false; // 録音中は止めない

// 決まった時間で終わらない待ちを、時間切れで打ち切る
export function withTimeout(promise, ms, message) {
  let t = 0;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(message)), ms); })])
    .finally(() => clearTimeout(t));
}

// 画面に触れた瞬間に呼ぶ(ブラウザの自動再生の制限を外すため)。使われなければ3秒後に止まる
export function primeCtx() {
  if (!ctx) ctx = new AudioContext({ latencyHint: 'playback' });
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  idleCtx();
}
export async function getCtx() {
  primeCtx();
  if (ctx.state !== 'running') await withTimeout(ctx.resume(), 8000, '音声の準備ができません(もう一度押してください)');
  if (!ready) ready = ctx.audioWorklet.addModule(new URL('./rec-worklet.js', import.meta.url)).catch((e) => { ready = null; throw e; });
  await ready;
  return ctx;
}
// 使い終わったら少し待って音声の出力を止める(電池のため)
export function idleCtx() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (ctx && !busy && ctx.state === 'running') ctx.suspend().catch(() => {}); }, 3000);
}

export const MODES = {
  mat: { echoCancellation: { exact: false }, noiseSuppression: { exact: false }, autoGainControl: { exact: false } },
  phone: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
};

export class Recorder {
  constructor() {
    this.onLevel = null;
    this.active = false;
  }

  // hooks: { onError(err), onEnded(), onMute(muted) }
  async start({ id, mode }, hooks = {}) {
    if (this.active) throw new Error('すでに録音中です');
    this.active = true;
    busy = true;
    this.hooks = hooks;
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
      track.onended = () => { if (this.hooks.onEnded) this.hooks.onEnded(); };
      track.onmute = () => { if (this.hooks.onMute) this.hooks.onMute(true); };
      track.onunmute = () => { if (this.hooks.onMute) this.hooks.onMute(false); };
      const c = await withTimeout(getCtx(), 10000, '音声の準備ができません(もう一度押してください)');
      this.channels = Math.min(2, st.channelCount || 1);
      this.sampleRate = c.sampleRate;
      this.src = c.createMediaStreamSource(stream);
      this.node = new AudioWorkletNode(c, 'field-recorder', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: this.channels, channelCountMode: 'explicit' });
      this.worker = new Worker(new URL('./rec-worker.js', import.meta.url));
      const ch = new MessageChannel();
      const opened = new Promise((res, rej) => {
        this.worker.onerror = (e) => { e.preventDefault(); rej(new Error('保存係を起動できません')); };
        this.worker.onmessage = (e) => {
          const d = e.data;
          if (d.type === 'opened') res();
          else if (d.type === 'error') {
            const err = new Error(d.message);
            rej(err);
            if (this.closedRes) this.closedRes(null);
            if (this.hooks.onError) this.hooks.onError(err);
          } else if (d.type === 'closed' && this.closedRes) this.closedRes(d);
        };
      });
      this.worker.postMessage({ cmd: 'open', id, channels: this.channels, sampleRate: this.sampleRate, port: ch.port2 }, [ch.port2]);
      await withTimeout(opened, 10000, '保存係が応答しません');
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
    if (!this.active) return null;
    let result = null;
    if (this.node) {
      const closed = new Promise((res) => { this.closedRes = res; });
      if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {}); // 止まっていると最後の分が流れない
      this.node.port.postMessage('stop');
      result = await Promise.race([closed, new Promise((res) => setTimeout(() => res(null), 5000))]);
    }
    this.cleanup();
    return result; // { frames, peaks } / 返事がなければ null(呼び出し側でファイルから確かめる)
  }

  cleanup() {
    try { if (this.src) this.src.disconnect(); } catch (e) { /* 済み */ }
    try { if (this.node) { this.node.port.onmessage = null; this.node.disconnect(); } } catch (e) { /* 済み */ }
    if (this.stream) this.stream.getTracks().forEach((t) => { t.onended = t.onmute = t.onunmute = null; t.stop(); });
    if (this.worker) this.worker.terminate();
    this.src = this.node = this.stream = this.worker = this.closedRes = null;
    this.active = false;
    busy = false;
    idleCtx();
  }
}

// 試聴: OPFS のファイルに WAV の頭を付けて audio 要素で鳴らす(全体をメモリに読まない)
export class Player {
  constructor() {
    this.el = new Audio();
    this.el.preload = 'auto';
    this.url = null;
    this.onEnd = null;
    this.el.onended = () => { this.release(); if (this.onEnd) this.onEnd(); };
  }
  async playFile(file, { sampleRate, channels }, from = 0) {
    this.stop();
    // WAV は 4GB までなので、それを超える分は試聴しない(48kHz モノで約6時間)
    const maxFrames = Math.floor((0xFFFFFFFF - 44) / (4 * channels));
    const frames = Math.min(maxFrames, Math.floor(file.size / 4 / channels));
    const head = new ArrayBuffer(44);
    wavHeader(new DataView(head), { sampleRate, channels, bits: 32, frames });
    this.url = URL.createObjectURL(new Blob([head, file.slice(0, frames * 4 * channels)], { type: 'audio/wav' }));
    this.el.src = this.url;
    if (from > 0) this.el.currentTime = from; // 読み込み後にこの位置から始まる
    try { await this.el.play(); } catch (e) { this.release(); throw e; }
    return frames;
  }
  position() { return this.url ? this.el.currentTime : 0; }
  playing() { return !!this.url && !this.el.paused; }
  stop() { if (this.url) { this.el.pause(); this.release(); } }
  release() {
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
    this.el.removeAttribute('src');
    this.el.load();
  }
}
