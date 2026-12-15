// LOOP の音の心臓部(AudioWorklet)。4本のテープループ・ミキサー・リアルタイムの媒体・吸い込み・録音の出力
// 画面とは port でやりとりする(SharedArrayBuffer は GitHub Pages では使えないため)
const N = 4;
const REC_BLOCK = 4096; // 録音で1回に送るフレーム数

// 速い tanh
const tanh = (x) => (x > 3 ? 1 : x < -3 ? -1 : (x * (27 + x * x)) / (27 + 9 * x * x));

class Deck {
  constructor() {
    this.L = null; this.R = null; this.len = 0;
    this.pos = 0;           // 再生位置(フレーム、小数)
    this.speedSet = 1;      // 設定速度 -2〜+2
    this.speed = 0;         // いまの速度(なめらかに追う)
    this.mode = 'run';      // run / hold / scrub / coast / release
    this.scrub = 0;         // 指で回している速さ
    this.holdTime = 0.5;    // 押さえて止まるまでの秒
    this.vol = 0.8; this.pan = 0; this.mute = false; this.g = 0; // g: ミュートのなめらかな音量
    this.degrade = 0; this.tape = { sat: 0, wow: 0, flutter: 0, hf: 0, hiss: 0, drop: 0, hp: 40 };
    this.inMix = true;      // 吸い込み先のとき、自分の音を全体に入れるか
    this.lp = [0, 0]; this.lp2 = [0, 0]; this.hp = [0, 0]; this.hpx = [0, 0];
    this.wowPh = Math.random() * 6.28; this.flPh = Math.random() * 6.28; this.wn = 0; this.wnT = 0;
    this.drop = 1; this.dropT = 0; this.dropLeft = 0; this.dropDepth = 0;
    this.peak = 0; this.dirty = false;
  }
}

class LoopEngine extends AudioWorkletProcessor {
  constructor() {
    super();
    this.decks = Array.from({ length: N }, () => new Deck());
    this.master = 0.9; this.fb = 0.7; this.absorb = -1; this.absorbOn = false; this.stemsPre = false;
    this.rec = null; // { port, buf, n }
    this.tick = 0;
    this.seed = 12345;
    this.port.onmessage = (e) => this.msg(e.data);
  }
  rnd() { this.seed = (this.seed * 1664525 + 1013904223) >>> 0; return this.seed / 4294967296; }
  msg(m) {
    const d = m.i != null ? this.decks[m.i] : null;
    switch (m.type) {
      case 'load': d.L = m.L; d.R = m.R; d.len = m.L.length; d.pos = 0; d.speed = 0; d.mode = 'release'; d.dirty = false; break;
      case 'clear': d.L = d.R = null; d.len = 0; break;
      case 'set': d[m.key] = m.value; break;
      case 'tape': d.tape = m.value; d.degrade = m.degrade; break;
      case 'gesture':
        // hold: 押さえる / scrub: 回す(value = 速さ) / coast: 指を離して惰性(value = 離した瞬間の速さ) / run: ふつう
        if (m.mode === 'coast') { d.speed = m.value; d.mode = 'coast'; }
        else if (m.mode === 'scrub') { d.mode = 'scrub'; d.scrub = m.value; }
        else if (m.mode === 'run') d.mode = d.mode === 'hold' ? 'release' : 'run';
        else d.mode = m.mode;
        break;
      case 'master': Object.assign(this, m.value); break;
      case 'rec':
        if (m.on) this.rec = { port: m.port, buf: new Float32Array(REC_BLOCK * 10), n: 0 };
        else if (this.rec) { this.flushRec(true); this.rec = null; }
        break;
      case 'dump': { // 吸い込みで変わった中身を保存するため、写しを返す
        const out = d && d.L ? { L: d.L.slice(0, d.len), R: d.R.slice(0, d.len) } : null;
        this.port.postMessage({ type: 'dump', i: m.i, id: m.id, data: out }, out ? [out.L.buffer, out.R.buffer] : []);
        if (d && m.clear) d.dirty = false; // 自動保存のときだけ「保存済み」にする
        break;
      }
    }
  }
  flushRec(last) {
    const r = this.rec;
    if (!r || (!r.n && !last)) return;
    const data = r.buf.slice(0, r.n * 10);
    r.port.postMessage({ type: 'data', data, last: !!last }, [data.buffer]);
    r.n = 0;
  }
  // エルミート補間(ループの継ぎ目をまたいで読む)
  read(x, len, p) {
    let i = Math.floor(p);
    const t = p - i;
    i = ((i % len) + len) % len;
    const a = x[(i - 1 + len) % len], b = x[i], c = x[(i + 1) % len], dd = x[(i + 2) % len];
    return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - dd + t * (3 * (b - c) + dd - a)));
  }
  process(inputs, outputs) {
    const out = outputs[0], oL = out[0], oR = out[1] || out[0], n = oL.length, sr = sampleRate;
    const D = this.decks, stems = this.rec ? new Float32Array(n * 8) : null;
    oL.fill(0); oR.fill(0);
    const absorbTo = this.absorbOn ? this.absorb : -1;
    const others = absorbTo >= 0 ? new Float32Array(n * 2) : null; // 吸い込み先以外の音(吸い込む音)
    const targetDry = absorbTo >= 0 ? new Float32Array(n * 2) : null;
    for (let k = 0; k < N; k++) {
      const d = D[k];
      if (!d.L || d.len < 4) { d.peak *= 0.9; continue; }
      const T = d.tape, deg = d.degrade;
      // 媒体のつまみから、サンプルごとの係数を作る
      const lpA = deg > 0 ? Math.exp((-2 * Math.PI * (18000 * Math.pow(1 - T.hf * 0.9, 2) + 900)) / sr) : 0;
      const hpA = Math.exp((-2 * Math.PI * (T.hp || 40)) / sr);
      const drive = 1 + T.sat * T.sat * 10, norm = drive / Math.pow(drive, 0.35);
      const wowD = T.wow * 0.0025 * sr, flD = T.flutter * 0.00025 * sr;
      const hiss = T.hiss > 0 ? Math.pow(10, (-78 + T.hiss * 46) / 20) * 2 : 0;
      const dropRate = T.drop * T.drop * 4;
      const tg = d.mute ? 0 : d.vol, panL = Math.cos(((d.pan + 1) * Math.PI) / 4), panR = Math.sin(((d.pan + 1) * Math.PI) / 4);
      let pk = d.peak * 0.92;
      for (let j = 0; j < n; j++) {
        // ---- 速度(指の操作) ----
        if (d.mode === 'hold') { const step = Math.max(Math.abs(d.speedSet), 0.2) / (d.holdTime * sr); d.speed = Math.abs(d.speed) <= step ? 0 : d.speed - Math.sign(d.speed) * step; }
        else if (d.mode === 'scrub') d.speed += (d.scrub - d.speed) * (1 / (0.015 * sr)); // 指に素早くついていく
        else if (d.mode === 'coast') { d.speed += (d.speedSet - d.speed) * (1 / (0.9 * sr)); if (Math.abs(d.speed - d.speedSet) < 0.002) d.mode = 'run'; }
        else if (d.mode === 'release') { d.speed += (d.speedSet - d.speed) * (1 / (0.18 * sr)); if (Math.abs(d.speed - d.speedSet) < 0.002) d.mode = 'run'; }
        else d.speed += (d.speedSet - d.speed) * (1 / (0.01 * sr));
        // ---- 揺れ(読み出し位置をゆらす) ----
        let off = 0;
        if (deg > 0 && (wowD > 0.01 || flD > 0.01)) {
          d.wowPh += (2 * Math.PI * 0.7) / sr; d.flPh += (2 * Math.PI * 8) / sr;
          if (--d.wnT <= 0) { d.wnT = sr * 0.5; d.wnA = d.wn; d.wnB = Math.random() * 2 - 1; }
          const u = 1 - d.wnT / (sr * 0.5); d.wn = (d.wnA || 0) + ((d.wnB || 0) - (d.wnA || 0)) * u * u * (3 - 2 * u);
          off = wowD * (0.6 * Math.sin(d.wowPh) + 0.4 * d.wn) + flD * Math.sin(d.flPh);
        }
        let l = this.read(d.L, d.len, d.pos + off), r = this.read(d.R, d.len, d.pos + off);
        // 止まっているときは音を消す(テープが動かないと音は出ない)
        const motion = Math.min(1, Math.abs(d.speed) * 8);
        l *= motion; r *= motion;
        // ---- 媒体(劣化) ----
        if (deg > 0) {
          if (T.sat > 0.01) { l = tanh(drive * l) / norm; r = tanh(drive * r) / norm; }
          d.lp[0] = l + (d.lp[0] - l) * lpA; d.lp[1] = r + (d.lp[1] - r) * lpA;
          d.lp2[0] = d.lp[0] + (d.lp2[0] - d.lp[0]) * lpA; d.lp2[1] = d.lp[1] + (d.lp2[1] - d.lp[1]) * lpA;
          l = d.lp2[0]; r = d.lp2[1];
          // 低域カット(テープの種類ごと)
          const hl = hpA * (d.hp[0] + l - d.hpx[0]), hr = hpA * (d.hp[1] + r - d.hpx[1]);
          d.hpx[0] = l; d.hpx[1] = r; d.hp[0] = hl; d.hp[1] = hr; l = hl; r = hr;
          if (dropRate > 0) {
            if (d.dropLeft > 0) { d.dropLeft--; d.drop += ((1 - d.dropDepth) - d.drop) * 0.01; }
            else { d.drop += (1 - d.drop) * 0.01; if (Math.random() < dropRate / sr) { d.dropLeft = Math.floor((0.02 + Math.random() * 0.25) * sr); d.dropDepth = 0.15 + Math.random() * 0.85 * T.drop; } }
            l *= d.drop; r *= d.drop;
          }
          if (hiss > 0) { const h = (Math.random() * 2 - 1) * hiss * motion; l += h; r += h * 0.9 + (Math.random() * 2 - 1) * hiss * 0.1; }
        }
        // ---- 吸い込み先の、劣化したあとの音(世代を重ねるため) ----
        if (k === absorbTo) { targetDry[j * 2] = l; targetDry[j * 2 + 1] = r; }
        // ---- 音量・パン ----
        d.g += (tg - d.g) * 0.002;
        const pl = l * d.g * panL * 1.4142, pr = r * d.g * panR * 1.4142;
        if (stems) { const s = k * 2; stems[j * 8 + s] = this.stemsPre ? l : pl; stems[j * 8 + s + 1] = this.stemsPre ? r : pr; }
        if (k !== absorbTo || d.inMix) { oL[j] += pl; oR[j] += pr; }
        if (others && k !== absorbTo) { others[j * 2] += pl; others[j * 2 + 1] += pr; }
        const a = Math.abs(pl) > Math.abs(pr) ? Math.abs(pl) : Math.abs(pr);
        if (a > pk) pk = a;
        // ---- 進める ----
        d.pos += d.speed;
        if (d.pos >= d.len) d.pos -= d.len; else if (d.pos < 0) d.pos += d.len;
      }
      d.peak = pk;
    }
    // ---- 吸い込み: 吸い込み先の再生位置に、ほかの音を上書きして録る(前の層はフィードバック分だけ残す) ----
    if (absorbTo >= 0) {
      const d = D[absorbTo];
      if (d.L && d.len > 4 && Math.abs(d.speed) > 0.01) {
        // ブロックの頭の位置から、速度ぶんずつ戻って書く(このブロックで読んだ位置に書く)
        let p = d.pos - d.speed * n;
        for (let j = 0; j < n; j++) {
          let i = Math.floor(p); i = ((i % d.len) + d.len) % d.len;
          d.L[i] = targetDry[j * 2] * this.fb + others[j * 2];
          d.R[i] = targetDry[j * 2 + 1] * this.fb + others[j * 2 + 1];
          p += d.speed;
        }
        d.dirty = true;
      }
    }
    // ---- 全体: 音量となだらかなリミッター ----
    const mg = this.master;
    for (let j = 0; j < n; j++) { oL[j] = tanh(oL[j] * mg); oR[j] = tanh(oR[j] * mg); }
    // ---- 録音: 全体(2) + ステム4本(8) = 10チャンネル ----
    if (this.rec) {
      const r = this.rec;
      for (let j = 0; j < n; j++) {
        const o = r.n * 10;
        r.buf[o] = oL[j]; r.buf[o + 1] = oR[j];
        for (let c = 0; c < 8; c++) r.buf[o + 2 + c] = stems[j * 8 + c];
        if (++r.n === REC_BLOCK) this.flushRec(false);
      }
    }
    // ---- 画面へ(約30回/秒) ----
    if ((this.tick += n) >= sr / 30) {
      this.tick = 0;
      this.port.postMessage({ type: 'state', pos: D.map((d) => (d.len ? d.pos / d.len : 0)), speed: D.map((d) => d.speed), peak: D.map((d) => d.peak), mode: D.map((d) => d.mode), dirty: D.map((d) => d.dirty), t: currentTime });
    }
    return true;
  }
}
registerProcessor('loop-engine', LoopEngine);
