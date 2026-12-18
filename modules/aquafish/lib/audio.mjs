// WAV / PCM 分片、上行录音拼装
// 协议侧约束（ARCHITECTURE.md §5.1 / §5.4）：
//   * 音频流分片 AUDIO_STREAM_DATA 载荷 ≤ 512 B；
//   * 上行 AUDIO_REC_DATA(0xA5) = u16 seq + u16 len + PCM，len 必须等于帧头 LEN-4，
//     不符则整帧丢弃并计入错帧（ARCHITECTURE.md §5.4 / §11 R1）；
//   * 播放/录音均为 16 kHz / 16 bit / 单声道，没有例外：设备按 16000 Hz 播放且不做重采样，
//     0x21 START 里的 fs≠16000 会被设备回 ERR_PARAM 拒流（固件侧审计 2026-12-12）。
//     所以 22.05/44.1 kHz 的产物必须先转 16k（aquavoice 的 toWav16 负责），不能直发。
// 这里只做字节层面的事，不碰串口。

import path from 'node:path'
import { MAX_STREAM_CHUNK, decodeRecData } from './protocol.mjs'

/** 解析 WAV（只认 PCM，8/16/24/32 bit 直通，float 报错）。返回 { rate, channels, bits, data, durationMs }。 */
export function parseWav(buf) {
  const b = Buffer.from(buf)
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是标准的 WAV 文件（缺 RIFF/WAVE 头）')
  }
  let off = 12
  let fmt = null
  let data = null
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4)
    const size = b.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'fmt ') {
      fmt = {
        audioFormat: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        rate: b.readUInt32LE(body + 4),
        byteRate: b.readUInt32LE(body + 8),
        blockAlign: b.readUInt16LE(body + 12),
        bits: b.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      data = b.subarray(body, Math.min(b.length, body + size))
      // 有的文件 data size 写错（0 或过大），按实际剩余字节兜底
      if (!data.length) data = b.subarray(body)
    }
    off = body + size + (size % 2)
  }
  if (!fmt) throw new Error('WAV 里没有 fmt 块')
  if (!data) throw new Error('WAV 里没有 data 块')
  if (fmt.audioFormat !== 1) throw new Error(`只支持 PCM WAV（audioFormat=${fmt.audioFormat}）`)
  if (!fmt.channels || !fmt.rate) throw new Error('WAV 头里的声道/采样率不合法')
  const durationMs = fmt.byteRate ? Math.round((data.length / fmt.byteRate) * 1000) : 0
  return { ...fmt, data, durationMs }
}

/** 组一个最小的 PCM WAV（16 bit 统一写法；8 bit 按无符号）。 */
export function encodeWav(pcm, { rate = 16000, channels = 1, bits = 16 } = {}) {
  const body = Buffer.from(pcm)
  const blockAlign = Math.max(1, Math.round((bits / 8) * channels))
  const byteRate = rate * blockAlign
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(36 + body.length, 4)
  head.write('WAVE', 8, 'ascii')
  head.write('fmt ', 12, 'ascii')
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(channels, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(byteRate, 28)
  head.writeUInt16LE(blockAlign, 32)
  head.writeUInt16LE(bits, 34)
  head.write('data', 36, 'ascii')
  head.writeUInt32LE(body.length, 40)
  return Buffer.concat([head, body])
}

/** 按 chunkSize 切 PCM（默认 512，协议上限）。 */
export function chunkPcm(pcm, chunkSize = MAX_STREAM_CHUNK) {
  const size = Math.max(1, Math.min(MAX_STREAM_CHUNK, chunkSize | 0))
  const out = []
  for (let i = 0; i < pcm.length; i += size) out.push(pcm.subarray(i, Math.min(pcm.length, i + size)))
  return out
}

/** 真实播放节奏：一个分片该隔多少毫秒发下一片（按 PCM 字节率算，不是拍脑袋）。 */
export function paceMsFor(chunkBytes, { rate = 16000, channels = 1, bits = 16 } = {}) {
  const bytesPerSec = Math.max(1, rate * channels * (bits / 8))
  return Math.max(0, Math.round((chunkBytes / bytesPerSec) * 1000))
}

/**
 * 上行录音拼装器：把 0xA5 的 PCM 分片按序攒起来，停录后写成 WAV。
 * 空闲超时（默认 1500 ms 没有新分片）自动收尾并落盘，避免忘记 STOP 时丢数据。
 */
let lastRecordingStamp = 0

export class Recorder {
  constructor({ dir, log = console, onSaved = null, onFinished = null, idleMs = 1500 } = {}) {
    this.dir = dir
    this.log = log
    this.onSaved = onSaved
    this.onFinished = onFinished
    this.lastFrameAt = 0
    this.idleMs = idleMs
    this.active = false
    this.chunks = []
    this.nextSeq = null
    this.bytes = 0
    this.startedAt = 0
    this.timer = null
    this.lastSaved = null
    this.dropped = 0
    this.badFrames = 0     // len 与帧头 LEN-4 不符被整帧丢弃的计数（§5.4 / §11 R1）
  }

  get recording() { return this.active }

  /** 设备开始推分片（第一条作废/自动开录）。len 与帧头 LEN-4 不符的帧整帧丢弃并计数。 */
  push(payload) {
    const { ok, seq, pcm, why } = decodeRecData(payload)
    if (!ok) {
      // 裁定的上行错帧处理：整帧丢弃 + 累加错帧计数，不回 NAK（0xA5 单向无 ACK）
      this.badFrames += 1
      this.log.warn?.(`[aquafish] 录音分片错帧（第 ${this.badFrames} 片）：${why}`)
      return
    }
    if (!this.active) this.start()
    if (this.nextSeq != null && seq !== this.nextSeq) {
      // 丢帧不重置：上行 0xA5 单向无 ACK，重传不了；按 ARCHITECTURE §4「缺帧直接补静音」
      // 处理（语音识别对短缺口不敏感）。seq 是 u16，按 16 位回绕算差值。
      const lost = (seq - this.nextSeq + 0x10000) % 0x10000
      if (lost > 0x8000) {
        // seq 倒退超过半圈（>32768 帧 ≈ 10 分钟音频，正常缺口不可能）：设备侧 seq 归零重启
        // （relay 掐断后固件自愈重连的实测行为，2026-12-11 联调）——重新对齐，不计丢失、不补静音。
        this.log.warn?.(`[aquafish] 检测到录音 seq 重启（next=${this.nextSeq} → got=${seq}），重新对齐，丢失计数清零`)
        this.dropped = 0
      } else {
        this.dropped += lost
        // 用实际 PCM 长度估缺口
        const padBytes = lost * pcm.length
        const capped = Math.min(padBytes, 32000)   // 上限 1 秒静音，防乱序撑爆内存
        if (capped > 0) {
          this.chunks.push(Buffer.alloc(capped))
          this.bytes += capped
        }
      }
    }
    this.nextSeq = (seq + 1) & 0xffff
    this.chunks.push(Buffer.from(pcm))
    this.bytes += pcm.length
    this.lastFrameAt = Date.now()
    this._touch()
  }

  start() {
    this.active = true
    this.chunks = []
    this.bytes = 0
    this.nextSeq = null
    this.dropped = 0
    this.badFrames = 0
    this.startedAt = Date.now()
    this.lastFrameAt = 0
    this._touch()
  }

  _touch() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.finish('空闲超时自动收尾').catch(() => {}) }, this.idleMs)
    this.timer.unref?.()
  }

  /** Stop accepting data synchronously; notify the owner before archival I/O. */
  async finish(reason = 'stop') {
    if (!this.cancel()) return null
    const pcm = Buffer.concat(this.chunks)
    this.chunks = []
    const finishedAt = Date.now()
    if (!pcm.length) { this.onFinished?.(null); return null }
    const wav = encodeWav(pcm, { rate: 16000, channels: 1, bits: 16 })
    lastRecordingStamp = Math.max(lastRecordingStamp + 1, finishedAt)
    const stamp = new Date(lastRecordingStamp).toISOString().replace(/[:.]/g, '-')
    const file = path.join(this.dir, `rec-${stamp}.wav`)
    this.bytes = pcm.length
    const info = {
      file,
      bytes: pcm.length,
      durationMs: Math.round((pcm.length / 32000) * 1000),
      dropped: this.dropped,
      badFrames: this.badFrames,
      reason,
      at: finishedAt,
      lastFrameAt: this.lastFrameAt,
    }
    const saved = (async () => {
      const fs = await import('node:fs/promises')
      await fs.mkdir(this.dir, { recursive: true })
      await fs.writeFile(file, wav)
      this.lastSaved = info
      this.log.info?.('[aquafish] 录音已存 ' + pcm.length + ' B / ' + info.durationMs + ' ms')
      try { this.onSaved?.(info) } catch {}
      return info
    })()
    this.onFinished?.(info, wav, saved)
    await saved
    return info
  }

  cancel() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    const active = this.active
    this.active = false
    return active
  }

  state() {
    return {
      recording: this.active,
      bytes: this.bytes,
      dropped: this.dropped,
      badFrames: this.badFrames,
      startedAt: this.startedAt,
      lastSaved: this.lastSaved,
    }
  }
}

/** 列出数据目录里的 WAV（给 fish_say 挑文件用）。 */
export async function listWavs(dir, limit = 50) {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  let names = []
  try { names = await fs.readdir(dir) } catch (error) { return [] }
  const out = []
  for (const name of names) {
    if (!/\.wav$/i.test(name)) continue
    try {
      const st = await fs.stat(path.join(dir, name))
      if (!st.isFile()) continue
      out.push({ name, path: path.join(dir, name), size: st.size, mtime: st.mtimeMs })
    } catch (error) {}
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out.slice(0, limit)
}
