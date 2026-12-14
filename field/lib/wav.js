// WAV の書き出し(PCM 16/24bit、32bit float)。チャンネルごとの Float32Array を受け取る
export function wavHeader(view, { sampleRate, channels, bits, frames }) {
  const float = bits === 32;
  const bytesPer = bits / 8;
  const dataSize = Math.min(frames * channels * bytesPer, 0xFFFFFFFF - 44);
  const pad = dataSize % 2;
  const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); view.setUint32(4, 36 + dataSize + pad, true); str(8, 'WAVE');
  str(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, float ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPer, true);
  view.setUint16(32, channels * bytesPer, true);
  view.setUint16(34, bits, true);
  str(36, 'data'); view.setUint32(40, dataSize, true);
  return 44;
}

export function encodeWav(planes, sampleRate, bits = 24) {
  const channels = planes.length;
  const frames = planes[0].length;
  const bytesPer = bits / 8;
  const dataSize = frames * channels * bytesPer;
  const buf = new ArrayBuffer(44 + dataSize + (dataSize % 2));
  const v = new DataView(buf);
  let o = wavHeader(v, { sampleRate, channels, bits, frames });
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const x = planes[c][i];
      if (bits === 32) { v.setFloat32(o, x, true); o += 4; continue; }
      const s = x > 1 ? 1 : (x < -1 ? -1 : x);
      if (bits === 16) { v.setInt16(o, Math.round(s * 32767), true); o += 2; }
      else {
        const n = Math.round(s * 8388607);
        v.setUint8(o, n & 255); v.setUint8(o + 1, (n >> 8) & 255); v.setUint8(o + 2, (n >> 16) & 255); o += 3;
      }
    }
  }
  return buf;
}

// 読み込み(テスト用と、将来ほかの WAV を取り込むため)
export function decodeWav(buf) {
  const v = new DataView(buf);
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('WAV ではありません');
  let o = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (o + 8 <= v.byteLength) {
    const id = tag(o), size = v.getUint32(o + 4, true);
    if (id === 'fmt ') fmt = { format: v.getUint16(o + 8, true), channels: v.getUint16(o + 10, true), sampleRate: v.getUint32(o + 12, true), bits: v.getUint16(o + 22, true) };
    if (id === 'data') { dataOff = o + 8; dataLen = Math.min(size, v.byteLength - dataOff); break; }
    o += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('WAV の中身が読めません');
  const bytesPer = fmt.bits / 8;
  const frames = Math.floor(dataLen / (bytesPer * fmt.channels));
  const planes = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
  let p = dataOff;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < fmt.channels; c++) {
      let x;
      if (fmt.format === 3 && fmt.bits === 32) x = v.getFloat32(p, true);
      else if (fmt.bits === 16) x = v.getInt16(p, true) / 32768;
      else if (fmt.bits === 24) { let n = v.getUint8(p) | (v.getUint8(p + 1) << 8) | (v.getUint8(p + 2) << 16); if (n & 0x800000) n -= 0x1000000; x = n / 8388608; }
      else throw new Error(fmt.bits + 'bit には未対応');
      planes[c][i] = x; p += bytesPer;
    }
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, planes };
}
