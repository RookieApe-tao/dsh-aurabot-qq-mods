/**
 * aquavoice · WAV 工具（自带最小实现，不 import aquafish —— 模块间只走 exports 约定）
 * parseWavHeader(buf)：解析 RIFF/WAVE，返回 { rate, channels, bits, data, durationMs } 或 null。
 * 只认 PCM（fmt.audioFormat = 1，或 0xFFFE WAVE_FORMAT_EXTENSIBLE 也按 PCM 处理）——
 * aquafish playWav 的硬约束是 16bit PCM WAV，这里负责把「是不是合格 WAV」判清楚。
 */

export function parseWavHeader(buf) {
  if (!buf || buf.length < 44) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null
  let off = 12
  let fmt = null
  let data = null
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      data = buf.subarray(body, Math.min(body + size, buf.length))
    }
    off = body + size + (size % 2) // RIFF chunk 按 2 字节对齐，奇数长度补一位 padding
  }
  if (!fmt || !data || !data.length) return null
  if (fmt.audioFormat !== 1 && fmt.audioFormat !== 0xfffe) return null
  if (!fmt.rate || !fmt.channels) return null
  const bytesPerSample = fmt.bits / 8
  const durationMs = bytesPerSample > 0
    ? Math.round((data.length / (fmt.rate * fmt.channels * bytesPerSample)) * 1000)
    : 0
  return { rate: fmt.rate, channels: fmt.channels, bits: fmt.bits, data, durationMs }
}

/** 生成 16bit PCM WAV（测试造数据用）。samples: Int16Array 或 Buffer（little-endian PCM16）。 */
export function encodeWavPcm16(pcm, { rate = 16000, channels = 1 } = {}) {
  const u8 = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm.buffer ? pcm.buffer : pcm)
  const dataSize = u8.length
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * channels * 2, 28) // byteRate
  buf.writeUInt16LE(channels * 2, 32) // blockAlign
  buf.writeUInt16LE(16, 34) // bits
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataSize, 40)
  Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).copy(buf, 44)
  return buf
}
