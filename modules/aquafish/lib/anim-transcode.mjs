// 桌宠动画转码管线（ARCHITECTURE.md §5.4.4 R38 定案）
//
// 输入：VP9 + alpha 的 WebM（素材 640×360@24fps，见 modules-data/pet/packs/default-animation）
// 输出：AFP1 帧包（32 B 头 + N 帧，每帧 RGB565 大端平面 + 1bit alpha 平面）
//
// 关键约束（照抄协议，逐字节）：
//   * 解码必须显式 `-c:v libvpx-vp9`：实测 ffmpeg 的 native vp9 解码器会【静默丢掉 alpha】
//     （ARCHITECTURE.md:854 工具链指令）。所以这里固定写死这个参数，不做"自动选解码器"。
//   * 每像素 u16【大端】——与 SPI LCD 线序一致，固件零转换直灌 DMA；字节序换算由本文件负责。
//   * alpha 阈值 128 二值化（≥128 → 1 不透明），平面按 (w*h+7)/8 字节、行优先、
//     字节内 MSB 先行（bit7 = 行内最左像素）。
//   * pack_crc32 = zlib CRC-32（反射 0xEDB88320 / 初值 0xFFFFFFFF / 终异或 0xFFFFFFFF），
//     覆盖 [0x20, total_bytes)。
//   * header_crc16 = CRC16-CCITT-FALSE，覆盖 [0x00, 0x18)。
//
// 本文件只做"字节层面的事"，不碰链路、不碰帧协议（那是 lib/anim-session.mjs 与 serial.mjs）。

import { spawn } from 'node:child_process'
import path from 'node:path'
import { crc16 } from './protocol.mjs'

/** AFP1 头长度（§5.4.4：0x00–0x1F）。 */
export const AFP1_HEADER_LEN = 32
/** 一期几何（§5.4.4 / R38）：64×80、8 fps。 */
export const AFP1_WIDTH = 64
export const AFP1_HEIGHT = 80
export const AFP1_FPS = 8
/** 流式分片载荷上限（0x39：u16 frame_idx + u16 offset + ≤1016 B data）。 */
export const ANIM_SLICE_MAX = 1016
/** 预传分片载荷上限（0x3D：u32 offset + ≤1020 B data）。 */
export const UPLOAD_SLICE_MAX = 1020
/** 单段上限 / 设备配额（§5.4.4 预传会话）。 */
export const PACK_MAX_BYTES = 2 * 1024 * 1024
export const POOL_QUOTA_BYTES = 4 * 1024 * 1024

/** loop_mode 语义（§5.4.4 头 0x0A）。 */
export const LOOP = {
  INFINITE: 0,     // 无限循环
  ONCE_HOLD: 255,  // 播一次停末帧
}

/** 预传池（0x3C 的 pool 字段；固件不得据 pool 自主动作）。 */
export const POOL = { NONE: 0, IDLE: 1, SPEAK: 2, CLICK: 3 }

/** 每帧字节数 = w*h*2 + (有 alpha 时 (w*h+7)/8)。一期 64×80 → 10880。 */
export function frameBytesFor(width, height, withAlpha = true) {
  const px = width * height
  return px * 2 + (withAlpha ? Math.ceil(px / 8) : 0)
}

// ---------- CRC ----------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

/** zlib CRC-32（与 §5.4.4 pack_crc32 定义逐位一致，不依赖 Node 版本的 zlib.crc32）。 */
export function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff
  for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// ---------- AFP1 头 ----------

/**
 * 组 AFP1 32 B 头（frame 区不含在内，只算头）。
 * @param {object} o
 * @param {number} o.fps
 * @param {number} o.width
 * @param {number} o.height
 * @param {number} o.frameCount
 * @param {number} [o.loopMode]
 * @param {boolean} [o.withAlpha]
 * @param {Buffer} o.framesBuf 帧区（用于算 total_bytes / pack_crc32）
 */
export function buildAfp1Header(o) {
  const { fps, width, height, frameCount } = o
  const withAlpha = o.withAlpha !== false
  const loopMode = o.loopMode == null ? LOOP.INFINITE : o.loopMode
  const framesBuf = o.framesBuf || Buffer.alloc(0)
  const frameBytes = frameBytesFor(width, height, withAlpha)
  const expect = frameBytes * frameCount
  if (framesBuf.length !== expect) {
    throw new Error(`帧区字节数 ${framesBuf.length} 与 frame_count(${frameCount})×frame_bytes(${frameBytes})=${expect} 不符`)
  }
  const total = AFP1_HEADER_LEN + framesBuf.length
  const h = Buffer.alloc(AFP1_HEADER_LEN)
  h.write('AFP1', 0, 4, 'ascii')          // 0x00 magic
  h[0x04] = 1                              // 0x04 format_ver
  h[0x05] = withAlpha ? 0x01 : 0x00        // 0x05 flags bit0 = 含 1bit alpha
  h[0x06] = 1                              // 0x06 fmt = RGB565 大端 + 1bit alpha
  h[0x07] = fps & 0xff                     // 0x07 fps
  h[0x08] = width & 0xff                   // 0x08 width
  h[0x09] = height & 0xff                  // 0x09 height
  h[0x0a] = loopMode & 0xff                // 0x0A loop_mode
  h[0x0b] = 0                              // 0x0B rsvd
  h.writeUInt16LE(frameCount, 0x0c)        // 0x0C frame_count
  h.writeUInt16LE(frameBytes, 0x0e)        // 0x0E frame_bytes
  h.writeUInt32LE(total, 0x10)             // 0x10 total_bytes
  h.writeUInt32LE(crc32(framesBuf), 0x14)  // 0x14 pack_crc32（覆盖帧区）
  h.writeUInt16LE(crc16(h, 0x00, 0x18), 0x18) // 0x18 header_crc16（覆盖 [0,0x18)）
  // 0x1A 起 6 B rsvd 保持 0
  return h
}

/** 解析 AFP1 头（面板/对账/测试用）。 */
export function readAfp1Header(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < AFP1_HEADER_LEN) throw new Error('AFP1 头不足 32 字节')
  if (buf.toString('ascii', 0, 4) !== 'AFP1') throw new Error('AFP1 magic 不对')
  return {
    formatVer: buf[0x04],
    flags: buf[0x05],
    fmt: buf[0x06],
    fps: buf[0x07],
    width: buf[0x08],
    height: buf[0x09],
    loopMode: buf[0x0a],
    frameCount: buf.readUInt16LE(0x0c),
    frameBytes: buf.readUInt16LE(0x0e),
    totalBytes: buf.readUInt32LE(0x10),
    packCrc32: buf.readUInt32LE(0x14),
    headerCrc16: buf.readUInt16LE(0x18),
    withAlpha: (buf[0x05] & 0x01) !== 0,
  }
}

/** 校验整包（头 CRC + 长度 + 帧区 CRC），返回 { ok, message, header }。 */
export function verifyAfp1(buf) {
  let header
  try { header = readAfp1Header(buf) } catch (error) { return { ok: false, message: error.message } }
  const wantHdr = crc16(buf, 0x00, 0x18)
  if (wantHdr !== header.headerCrc16) return { ok: false, message: `头 CRC16 不符（算得 0x${wantHdr.toString(16)}）`, header }
  if (header.totalBytes !== buf.length) return { ok: false, message: `total_bytes ${header.totalBytes} ≠ 实际 ${buf.length}`, header }
  if (header.frameCount * header.frameBytes + AFP1_HEADER_LEN !== buf.length) {
    return { ok: false, message: 'frame_count × frame_bytes 与包长不符', header }
  }
  const wantPack = crc32(buf, AFP1_HEADER_LEN, buf.length)
  if (wantPack !== header.packCrc32) return { ok: false, message: `帧区 CRC32 不符（算得 0x${wantPack.toString(16)}）`, header }
  return { ok: true, header }
}

// ---------- 像素转换 ----------

/**
 * 一帧 RGBA（w*h*4，行优先）→ RGB565 大端平面 + 1bit alpha 平面。
 * @param {Buffer} rgba
 * @param {number} width
 * @param {number} height
 * @param {number} threshold alpha 二值化阈值（≥ → 不透明；协议默认 128）
 * @param {Buffer} [out] 可选复用缓冲
 */
export function rgbaToFrame(rgba, width, height, threshold = 128, out = null) {
  const px = width * height
  if (rgba.length < px * 4) throw new Error(`RGBA 帧字节数 ${rgba.length} 不足 ${px * 4}`)
  const alphaBytes = Math.ceil(px / 8)
  const dst = out || Buffer.alloc(px * 2 + alphaBytes)
  const alphaOff = px * 2
  dst.fill(0, alphaOff, alphaOff + alphaBytes)
  for (let p = 0; p < px; p++) {
    const r = rgba[p * 4]
    const g = rgba[p * 4 + 1]
    const b = rgba[p * 4 + 2]
    const a = rgba[p * 4 + 3]
    // RGB565：R5 G6 B5，写值用 writeUInt16BE（大端 = 线上字节序）
    const v = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)
    dst.writeUInt16BE(v & 0xffff, p * 2)
    if (threshold <= a) dst[alphaOff + (p >> 3)] |= (0x80 >> (p & 7))
  }
  return dst
}

/**
 * 整段 RGBA（N 帧连续，每帧 w*h*4）→ AFP1 整包。
 * @param {Buffer} rgba
 * @param {{width?:number,height?:number,fps?:number,loopMode?:number,threshold?:number,withAlpha?:boolean}} [opts]
 */
export function rgbaToAfp1(rgba, opts = {}) {
  const width = opts.width || AFP1_WIDTH
  const height = opts.height || AFP1_HEIGHT
  const fps = opts.fps || AFP1_FPS
  const threshold = opts.threshold == null ? 128 : Number(opts.threshold)
  const withAlpha = opts.withAlpha !== false
  const fb = width * height * 4
  if (!rgba || !rgba.length || rgba.length % fb !== 0) {
    throw new Error(`RGBA 数据长度 ${rgba?.length ?? 0} 不是单帧 ${fb} 字节的整数倍`)
  }
  const frameCount = rgba.length / fb
  if (frameCount > 0xffff) throw new Error(`帧数 ${frameCount} 超过 u16 上限`)
  const frameBytes = frameBytesFor(width, height, withAlpha)
  const frames = Buffer.alloc(frameBytes * frameCount)
  const one = Buffer.alloc(frameBytes)
  for (let i = 0; i < frameCount; i++) {
    rgbaToFrame(rgba.subarray(i * fb, (i + 1) * fb), width, height, threshold, one)
    if (!withAlpha) one.fill(0, width * height * 2) // 无 alpha 时平面全 0（flags.bit0=0，固件不读）
    one.copy(frames, i * frameBytes)
  }
  const header = buildAfp1Header({ fps, width, height, frameCount, loopMode: opts.loopMode, withAlpha, framesBuf: frames })
  return Buffer.concat([header, frames])
}

// ---------- ffmpeg ----------

/** ffmpeg 所在目录加进子进程 PATH（shared build，靠 DLL 同目录解析）。 */
function envWithFfmpeg(ffmpegPath) {
  const dir = path.dirname(ffmpegPath)
  const env = { ...process.env }
  const old = env.PATH || env.Path || ''
  env.PATH = old ? `${dir}${path.delimiter}${old}` : dir
  if (env.Path && env.Path !== env.PATH) env.Path = env.PATH
  return env
}

/**
 * ffmpeg 参数（R55 修订 2026-12-14：源素材实测全部 640×360 横版，原 scale=64:80
 * 直压会把横向多压 2.22× 人物变形；改为保比例缩放后水平居中裁切：
 *   scale=-2:80 → 高 80、宽自动取偶（640×360 源得 142），crop=64:80:39:0 居中裁 64。
 * alpha 链路（rgbaToAfp1 二值化）不受影响。参考 §5.4.4（该行由 architect 同步修订）。
 *   -c:v libvpx-vp9 -i in.webm -vf scale=-2:80,crop=64:80:39:0,fps=8 -f rawvideo -pix_fmt rgba -
 * 注意 -c:v 必须放在 -i 之前（它是输入解码器选项）。
 */
export function ffmpegArgs(input, { width = AFP1_WIDTH, height = AFP1_HEIGHT, fps = AFP1_FPS } = {}) {
  return [
    '-v', 'error',
    '-c:v', 'libvpx-vp9',
    '-i', input,
    '-vf', `scale=-2:${height},crop=${width}:${height}:${Math.floor((2 * Math.floor(height * 16 / 9 / 2) - width) / 2)}:0,fps=${fps}`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgba',
    '-',
  ]
}

/**
 * 跑 ffmpeg 把 WebM 解成 RGBA 帧流。返回 { ok, rgba, frames, message }。
 * 全量读取 stdout（一期单段最多 ~3 MB，安全）。
 */
export function decodeRgba(ffmpegPath, input, opts = {}) {
  const args = ffmpegArgs(input, opts)
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(ffmpegPath, args, { env: envWithFfmpeg(ffmpegPath), windowsHide: true })
    } catch (error) {
      return resolve({ ok: false, message: `启动 ffmpeg 失败：${error.message}` })
    }
    const outs = []
    const errs = []
    child.stdout.on('data', (d) => outs.push(d))
    child.stderr.on('data', (d) => errs.push(d))
    child.on('error', (error) => resolve({ ok: false, message: `ffmpeg 进程错误：${error.message}` }))
    child.on('close', (code) => {
      const rgba = Buffer.concat(outs)
      const err = Buffer.concat(errs).toString('utf8').trim()
      const width = opts.width || AFP1_WIDTH
      const height = opts.height || AFP1_HEIGHT
      const fb = width * height * 4
      if (code !== 0) return resolve({ ok: false, message: `ffmpeg 退出码 ${code}${err ? `：${err.split('\n').slice(-3).join(' / ')}` : ''}` })
      if (!rgba.length || rgba.length % fb !== 0) {
        return resolve({ ok: false, message: `ffmpeg 输出 ${rgba.length} B 不是单帧 ${fb} B 的整数倍${err ? `：${err}` : ''}` })
      }
      resolve({ ok: true, rgba, frames: rgba.length / fb })
    })
  })
}

/**
 * WebM → AFP1 整包（解码 + 二值化 + 打包一步到位）。
 * @returns {Promise<{ok:boolean, pack?:Buffer, frames?:number, message?:string}>}
 */
export async function transcodeWebm(ffmpegPath, input, opts = {}) {
  const dec = await decodeRgba(ffmpegPath, input, opts)
  if (!dec.ok) return dec
  try {
    const pack = rgbaToAfp1(dec.rgba, opts)
    const v = verifyAfp1(pack)
    if (!v.ok) return { ok: false, message: `转码产物自检失败：${v.message}` }
    return { ok: true, pack, frames: dec.frames, header: v.header }
  } catch (error) {
    return { ok: false, message: `打包失败：${error.message}` }
  }
}
