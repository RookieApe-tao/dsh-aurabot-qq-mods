// 板型识别【唯一入口】（ARCHITECTURE.md §5.3 / §12.6.4，AURABOT-INTEGRATION.md §14.1 M5）
//
// 定稿事实（R15/R16）：
//   * GET_VERSION(0x02) 应答载荷 24 字节：
//       u8 fw_major, u8 fw_minor, u8 fw_patch, u8 proto_ver,
//       char build[16], u8 board_id, u8 board_rev, u16 caps(小端)
//   * 三档兼容（新字段一律追加在末尾，所以按长度判别即可）：
//       LEN <  20 → 截断/旧杂牌：板型按 0x01，能力走静态表，warn
//       20≤LEN<22 → 旧 STM32 固件（无 board_id/board_rev）→ board_id=0x01，能力走静态表
//       LEN === 22 → 过渡期固件（有 board_id/board_rev，无 caps）→ 读板型，能力走静态表
//       LEN === 24 → 新固件 → 读板型【且 caps 为准】
//       其它长度 → 视为截断，按"上一档"处理并 warn（比如 23 按 22 档，25+ 按 24 档但只读到 24）
//   * 带 0x00 成功前缀时长度各 +1（21 / 23 / 25），解析前剥首字节。
//   * board_id：0x01=STM32F407（轨 A，串口）/ 0x02=ESP32-S3（轨 B，Wi-Fi+WS）/ 0x00=未知 / 0x03–0x7F 保留。
//   * 【禁止】用「连的是串口还是网络」推断板型——USB 转串口也能转 Wi-Fi 桥，网络也能转发串口。
//
// 本文件是板型差异的唯一落点（另一处是 index.mjs 的工具注册），业务层不得出现板型分支。

import {
  readU8, readU16,
  VERSION_LEN_LEGACY, VERSION_LEN_TRANSITIONAL, VERSION_LEN_CURRENT,
  CAP, CAP_FIELDS,
} from './protocol.mjs'

export const BOARD_ID = {
  UNKNOWN: 0x00,
  STM32F407: 0x01,
  ESP32S3: 0x02,
}

/**
 * 各板型的静态能力表（只描述硬件"有没有"，不代表功能已实现）。
 * 期次依据：ARCHITECTURE.md §12.1 / §12.4.1（TFT 为 P2，两板 P1.5 都还没有屏）。
 * 这张表只在【没有 caps 字段】的老固件上兜底；固件报了 caps 就以固件为准。
 */
const BOARDS = {
  [BOARD_ID.STM32F407]: {
    boardId: BOARD_ID.STM32F407,
    name: 'STM32F407VET6 DevEBox',
    track: 'A',
    link: 'serial',
    hasDisplay: false,   // J4 有 SPI 屏座，但屏是 P2
    hasCamera: false,
    hasChassis: false,   // P4 履带底盘
    hasServo: true,
    hasAudio: true,
    hasMic: true,
  },
  [BOARD_ID.ESP32S3]: {
    boardId: BOARD_ID.ESP32S3,
    name: 'ESP32-S3-DevKitC-1 N16R8',
    track: 'B',
    link: 'ws',
    hasDisplay: false,   // P2 外接 TFT，P1.5 无屏
    hasCamera: true,     // LCD_CAM DVP，P3 起用
    hasChassis: false,
    hasServo: true,
    hasAudio: true,
    hasMic: true,
    hasAec: true,
  },
}

/** 未知板型：能力一律保守为 false（宁可不注册工具，也不注册出来就报错）。 */
const UNKNOWN_CAPS = {
  boardId: BOARD_ID.UNKNOWN,
  name: '未知板型',
  track: '?',
  link: '',
  hasDisplay: false,
  hasCamera: false,
  hasChassis: false,
  hasServo: false,
  hasAudio: false,
  hasMic: false,
}

/** caps 位图 → 与静态表同形的能力对象（未置位的位一律 false）。 */
export function capsToCapabilities(caps) {
  const bits = Number(caps) >>> 0
  const out = {}
  for (const [bit, field] of Object.entries(CAP_FIELDS)) {
    out[field] = (bits & Number(bit)) !== 0
  }
  // 业务侧只读这一个别名（cam-dev 规格 2026-12-12）：固件可能关掉 CFG_SERVO_ENABLE，
  // caps 里就不带 CAP_SERVO（实测 0x00F9 → 0x00F1），此时 servo=false，
  // index.mjs 据此标注动作类工具「当前硬件不支持舵机」，不必等 0x10-0x16 回 NAK 0x08。
  out.servo = out.hasServo === true
  return out
}

/**
 * board_id → 能力对象（永远是同一个形状，调用方不必判空）。
 * 这是【静态表回落】版本；有 caps 时请用 capabilitiesOfBoard(boardId, caps)。
 *
 * @param {number} boardId     板型 ID
 * @param {number} [caps]      固件上报的能力位图；给了且是有限数就以它为准
 */
export function capabilitiesOfBoard(boardId, caps) {
  const id = Number(boardId)
  const base = BOARDS[id] ? { ...BOARDS[id] } : { ...UNKNOWN_CAPS, boardId: Number.isFinite(id) ? id : 0 }
  if (caps == null || !Number.isFinite(Number(caps))) {
    // 老固件没有 caps：能力回落静态表，但 servo 别名也要给（调用方只读这一个布尔）
    base.servo = base.hasServo === true
    return base
  }
  // 有 caps 用 caps：硬件有无以固件为准，静态表只贡献名称/轨 A|B/链路类型。
  // AEC 是算法能力不是 CAP 位，caps 时代按"有 MIC 即有"处理（ESP32-S3 的软件 AEC）。
  const fromBits = capsToCapabilities(caps)
  const out = { ...base, ...fromBits, caps: Number(caps) >>> 0, capsSource: 'firmware' }
  if (base.hasAec !== undefined) out.hasAec = base.hasAec && out.hasMic
  out.servo = out.hasServo === true
  return out
}

/**
 * GET_VERSION 应答载荷 → { fw, major, minor, patch, proto, build, boardId, boardRev, caps, legacy, valid }。
 *
 * 长度档位（§5.3，R15/R16 定案；前缀 0x00 版本各 +1，剥掉后再判）：
 *   LEN === 24 → 新固件：读 board_id/board_rev 且 caps 为准
 *   LEN === 22 → 过渡固件：读板型，caps = null（能力回落静态表）
 *   20 ≤ LEN < 22 → 旧固件：board_id=0x01、board_rev=0x00、caps=null
 *   LEN < 20 → 截断：同上按旧固件处理并 warn
 *   其它长度（23/25+ 等）→ 按"上一档"处理并 warn（不改判板型，只丢新字段）
 * 不在这里做 CRC / 命令号校验（那是 link 层的事）。
 *
 * @param {Buffer|Uint8Array} payload
 * @param {{warn?: Function}} [opts] 传入 log.warn 可把截断告警带进模块日志
 */
export function parseVersion(payload, opts = {}) {
  const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
  // §5.2 说成功载荷首字节 0x00，§5.4 的版本载荷直接以 fw_major 开头 —— 两种都在收。
  const hasPrefix = raw.length > 0 && raw[0] === 0x00
    && (raw.length === VERSION_LEN_LEGACY + 1
      || raw.length === VERSION_LEN_TRANSITIONAL + 1
      || raw.length === VERSION_LEN_CURRENT + 1)
  const d = hasPrefix ? raw.subarray(1) : raw

  const major = readU8(d, 0)
  const minor = readU8(d, 1)
  const patch = readU8(d, 2)
  const proto = readU8(d, 3)
  let build = ''
  if (d.length > 4) {
    const field = d.subarray(4, 4 + 16)
    const end = field.indexOf(0)
    build = field.subarray(0, end < 0 ? field.length : end).toString('utf8').trim()
  }

  const len = d.length
  // 档位：'legacy'（<22）/ 'transitional'（22）/ 'current'（≥24）
  let tier
  if (len >= VERSION_LEN_CURRENT) tier = 'current'
  else if (len >= VERSION_LEN_TRANSITIONAL) tier = 'transitional'
  else tier = 'legacy'

  // 非常规长度：截断或比已知档更长 → 告警，但仍按最近一档解析（不丢已能读到的信息）
  const irregular = len < VERSION_LEN_LEGACY
    || (len > VERSION_LEN_LEGACY && len < VERSION_LEN_TRANSITIONAL)
    || (len > VERSION_LEN_TRANSITIONAL && len < VERSION_LEN_CURRENT)
    || len > VERSION_LEN_CURRENT
  if (irregular) {
    opts.warn?.(`[aquafish] GET_VERSION 应答长度 ${len} 字节不是 20/22/24 定稿档位，按 ${tier} 档处理（已读到多少算多少）`)
  }

  const hasBoardFields = tier !== 'legacy'
  const boardId = hasBoardFields ? readU8(d, 20) : BOARD_ID.STM32F407
  const boardRev = hasBoardFields ? readU8(d, 21) : 0x00
  const hasCaps = tier === 'current'
  const caps = hasCaps ? readU16(d, 22) : null

  return {
    fw: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    proto,
    build: build || null,
    boardId,
    boardRev,
    caps,
    tier,
    // legacy = 没有板型字段那档（<22），沿用旧字段名不破坏既有调用方
    legacy: !hasBoardFields,
    capsSource: hasCaps ? 'firmware' : 'static',
    valid: d.length >= 4,
  }
}

/** 便捷：版本对象 + 能力表合成一份板型信息（index.mjs 缓存的就是这个）。 */
export function describeBoard(version) {
  const caps = capabilitiesOfBoard(version?.boardId, version?.caps)
  return {
    ...version,
    ...caps,
    boardId: version?.boardId ?? caps.boardId,
    boardRev: version?.boardRev ?? 0,
    caps: version?.caps ?? null,
  }
}
