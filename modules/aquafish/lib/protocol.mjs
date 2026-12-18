// 帧编解码：AUFISH protocol v1
// 帧格式（ARCHITECTURE.md §5.2）：
//   AA 55 | VER | CMD | SEQ | LEN(2,LE) | PAYLOAD | CRC16(2,LE)
//   CRC16-CCITT-FALSE（poly 0x1021，init 0xFFFF，不反转不异或），覆盖 VER..PAYLOAD 末字节。
// 这里的命令号/错误码与 proto/aufish_proto.json、固件 aufish_proto.h 三份必须字面一致。

export const SOF0 = 0xaa
export const SOF1 = 0x55
export const PROTO_VER = 0x01
export const HEADER_LEN = 7      // SOF0 SOF1 VER CMD SEQ LEN_L LEN_H
export const MAX_PAYLOAD = 1024  // 帧载荷上限（音频流分片另有 512 的约束）
export const MAX_STREAM_CHUNK = 512
// R29：上行 0xA5 的 len 上限放宽到 1020（= 帧载荷上限 1024 - 4 B 头），防固件将来上调分片后被误判错帧。
// 下行 0x22 仍受 MAX_STREAM_CHUNK 约束 —— 那是设备环与固件的接收粒度，不跟着放宽。
export const MAX_REC_DATA = 1020
/** 0xA5 AUDIO_REC_DATA 载荷头长度：u16 seq + u16 len（见 ARCHITECTURE.md §5.4 / §11 R1）。 */
export const REC_DATA_HEAD = 4
export const ACK_TIMEOUT_MS = 300
export const MAX_RETRIES = 3
export const HEARTBEAT_MS = 200

/**
 * GET_VERSION(0x02) 应答载荷长度（ARCHITECTURE.md §5.4 / §12.6.4，定案 R15/R16）。
 *   20 = 旧固件（fw 3 字节 + proto + build[16]），没有板型字段 → 按 board_id=0x01 兼容
 *   22 = 过渡期固件，末尾追加 u8 board_id + u8 board_rev（能力仍走静态表）
 *   24 = 新固件，末尾再追加 u16 caps（小端，@22）→ 能力以 caps 为准
 * 字段顺序（24B）：u8 fw_maj, u8 fw_min, u8 fw_patch, u8 proto_ver, char build[16],
 *                 u8 board_id, u8 board_rev, u16 caps
 * 新字段一律追加在末尾 → 老解析器只会丢新信息，不会读错。
 * 注意：这是【常量表】，不涉及帧编解码；帧头/CRC/命令码一律不变。
 */
export const VERSION_LEN_LEGACY = 20
export const VERSION_LEN_TRANSITIONAL = 22
export const VERSION_LEN_CURRENT = 24

/**
 * 板能力位（GET_VERSION 应答的 caps 字段，bit0..bit14）。
 * 0 = 无此硬件；调用方一律用 `(caps & CAP_XXX) !== 0` 判断，别直接比对数值。
 * 11 / 15 保留，未定义位必须按 0 处理（前向兼容）。
 */
export const CAP = {
  DISPLAY: 0x0001,     // bit0  屏（TFT/OLED）
  CAMERA: 0x0002,      // bit1  摄像头
  CHASSIS: 0x0004,     // bit2  底盘/轮
  SERVO: 0x0008,       // bit3  舵机
  AUDIO_OUT: 0x0010,   // bit4  喇叭
  MIC: 0x0020,         // bit5  麦克风
  KEY: 0x0040,         // bit6  按键
  NET: 0x0080,         // bit7  联网（Wi-Fi/以太网）
  CLIP_STORE: 0x0100,  // bit8  本地音频片段存储
  PTT_AUTO: 0x0200,    // bit9  自动对讲（VAD/半双工）
  TOUCH: 0x0400,       // bit10 触摸屏
  ANIM: 0x1000,        // bit12 动画（AFP1 预传/流式，R38）
  DISP_CONFIG: 0x2000, // bit13 显示配置 0x06（方向/主题/动画模式/帧率档，R40）
  VENDOR: 0x4000,      // bit14 厂商自定义位（后面还带私有能力字）
}

/** caps 位 → 能力对象字段名（board.mjs 用它把位图翻译成与静态表同形的对象）。 */
export const CAP_FIELDS = {
  [CAP.DISPLAY]: 'hasDisplay',
  [CAP.CAMERA]: 'hasCamera',
  [CAP.CHASSIS]: 'hasChassis',
  [CAP.SERVO]: 'hasServo',
  [CAP.AUDIO_OUT]: 'hasAudio',
  [CAP.MIC]: 'hasMic',
  [CAP.KEY]: 'hasKey',
  [CAP.NET]: 'hasNet',
  [CAP.CLIP_STORE]: 'hasClipStore',
  [CAP.PTT_AUTO]: 'hasPttAuto',
  [CAP.TOUCH]: 'hasTouch',
  [CAP.ANIM]: 'hasAnim',
  [CAP.DISP_CONFIG]: 'hasDispConfig',
  [CAP.VENDOR]: 'hasVendorExt',
}

/** 命令码（下行请求）。 */
export const CMD = {
  PING: 0x01,
  GET_VERSION: 0x02,
  GET_STATUS: 0x03,
  RESET: 0x04,
  SET_CONFIG: 0x05,
  DISP_CONFIG: 0x06,   // R40 显示配置：设置 LEN=6 / 查询 LEN=0（§5.4.6）
  ANIM_IDLE_CONFIG: 0x08, // R62：本地待机素材策略（查询/设置）

  SERVO_SET: 0x10,
  SERVO_SET_ALL: 0x11,
  SERVO_GET: 0x12,
  SERVO_LIMIT: 0x13,
  MOTION_PLAY: 0x14,
  MOTION_STOP: 0x15,
  SERVO_TORQUE: 0x16,

  AUDIO_PLAY_CLIP: 0x20,
  AUDIO_STREAM_START: 0x21,
  AUDIO_STREAM_DATA: 0x22,
  AUDIO_STREAM_STOP: 0x23,
  AUDIO_REC_START: 0x24,
  AUDIO_REC_STOP: 0x25,
  AUDIO_STOP: 0x26,
  AUDIO_SET_VOL: 0x27,

  // 0x30/0x31（R24 定案 §5.4.3）：TEXT_SHOW 聊天页文本 / TEXT_CLEAR 清空聊天区。
  // 取代从未实现的 DISP_TEXT/DISP_CLEAR 占位定义（绝对定位+GB2312 已废止，统一 UTF-8）；
  // 0x32–0x37 仍是 DISP_* 原语义。
  TEXT_SHOW: 0x30,
  TEXT_CLEAR: 0x31,
  DISP_RECT: 0x32,
  DISP_BITMAP: 0x33,
  DISP_BACKLIGHT: 0x34,
  DISP_FACE: 0x35,
  DISP_ANIM_PLAY: 0x36,
  DISP_ANIM_DEF: 0x37,

  // R38 动画（§5.4.4）：0x38/0x39 流式（按帧），0x3A/0x3B 播放控制，
  // 0x3C/0x3D/0x3E 预传（AFP1 整段），0x3F 对账查询。
  ANIM_STREAM_BEGIN: 0x38,
  ANIM_STREAM_DATA: 0x39,
  ANIM_PLAY: 0x3a,
  ANIM_STOP: 0x3b,
  ANIM_UPLOAD_BEGIN: 0x3c,
  ANIM_UPLOAD_DATA: 0x3d,
  ANIM_UPLOAD_END: 0x3e,
  ANIM_QUERY: 0x3f,

  // R60 动画上传副本删除：LEN=0 探测，LEN=2 删除 u16LE anim_id。
  ANIM_DELETE: 0x07,

  CHASSIS_DRIVE: 0x40,
  CHASSIS_STOP: 0x41,
  CHASSIS_GET_ENC: 0x42,

  // R42 摄像头（§5.4.7）：0x60 抓拍 / 0x61 放弃 / 0x62 补光。
  CAM_CAPTURE: 0x60,
  CAM_ABORT: 0x61,
  CAM_FLASH: 0x62,

  ACK: 0x7e,
  NAK: 0x7f,
}

/** R24 `0x30 TEXT_SHOW` 的 who 枚举（严格校验：未知 who 固件回 NAK ERR_PARAM；0x02–0xFF 预留不预分配）。 */
export const TEXT_WHO = {
  OWNER: 0x00, // 主人消息（本期不上屏，仅留 API）
  AI: 0x01,    // AI 回复
}

// ---------- R24 聊天页文本：PC 侧切句工具（纯函数，单测直接覆盖） ----------

/** UTF-8 字节数。 */
export function utf8ByteLength(s) {
  return Buffer.byteLength(String(s), 'utf8')
}

/** 取 s 的前 maxBytes 字节前缀；码点安全，绝不截在多字节字符中间。 */
export function cutUtf8Safe(s, maxBytes) {
  const str = String(s)
  if (utf8ByteLength(str) <= maxBytes) return str
  let n = 0
  let end = 0
  for (const ch of str) {
    const b = utf8ByteLength(ch)
    if (n + b > maxBytes) break
    n += b
    end += ch.length
  }
  return str.slice(0, end)
}

/** 把长文按句读边界（。！？!?；;\n）切成每段 ≤ maxBytes 字节的短句；无边界可用时按码点硬切
 *  （§5.4.3 R24：超长消息由 PC 侧按句切成多条 TEXT_SHOW，不设分片协议）。
 *  单条不超限时原样返回（保留原文）；切分结果 join('') 恒等于原文。 */
export function splitDisplayText(text, maxBytes = 1023) {
  const src = String(text ?? '')
  if (utf8ByteLength(src) <= maxBytes) return [src]
  const parts = []
  let rest = src
  while (utf8ByteLength(rest) > maxBytes) {
    const head = cutUtf8Safe(rest, maxBytes)
    let idx = -1
    for (const ch of '。！？!?；;\n') {
      const i = head.lastIndexOf(ch)
      if (i > idx) idx = i
    }
    if (idx < 0) idx = head.length - 1 // 无标点长文：码点安全硬切
    const cut = idx + 1                // 句读/换行留在本段末尾
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest.length) parts.push(rest)
  return parts
}

/** 上行事件 / 主动推送命令码（设备 → PC）。 */
export const EVT = {
  BUTTON: 0xa0,
  CLIP_DONE: 0xa1,
  ERROR: 0xa2,
  BOOT: 0xa3,
  OVER_CURRENT: 0xa4,
  AUDIO_REC_DATA: 0xa5,
  AUDIO_LEVEL: 0xa6,
  ANIM: 0xa7,          // R38 EVT_ANIM：u8 event(PREEMPTED=0x02…) + u16 anim_id + u8 reason
  CAM_FRAG: 0xa8,      // R42 摄像头分片（单向，无 ACK）：u16 session, u16 seq, u16 len, data[len]
  CAM_RESULT: 0xa9,    // R42 摄像头终结帧（成败皆发且仅一帧）：u16 session, u8 err, u16 total,
                       //      u16 width, u16 height, u16 frag_total, u8 quality
}

/** R42 0x60 CAM_CAPTURE 的 flags 位（bit4–7 保留必须 0；bit1 强制开 > bit0 自动 > 0x62 全局策略）。 */
export const CAM_FLAG = {
  FLASH_AUTO: 0x01,
  FLASH_FORCE: 0x02,
  MIRROR: 0x04,
  FLIP: 0x08,
}

/** R42 0x62 CAM_FLASH 的 mode 枚举。 */
export const CAM_FLASH_MODE = { OFF: 0, ON: 1, AUTO: 2 }

/** R42 单帧 JPEG 上限（字节）：超过则固件回 0xA9 err=ERR_OVERFLOW 且零分片。 */
export const CAM_MAX_JPEG = 60 * 1024

/** R42 0xA8 单片 data 上限（= LEN 上限内的载荷 − 6 字节头）。 */
export const CAM_FRAG_MAX = 1018

export const ERR = {
  OK: 0x00,
  ERR_CRC: 0x01,
  ERR_LEN: 0x02,
  ERR_CMD: 0x03,
  ERR_PARAM: 0x04,
  ERR_BUSY: 0x05,
  ERR_STATE: 0x06,
  ERR_OVERFLOW: 0x07,
  ERR_UNSUPPORTED: 0x08,
  ERR_LOWPOWER: 0x09,
  ERR_REC_TOO_SHORT: 0x0a,
  ERR_REC_TIMEOUT: 0x0b,
  ERR_MIC_SILENT: 0x0c,
  ERR_I2S_FAULT: 0x0d,
  ERR_NOMEM: 0x0e,     // R38/R40 存储不足（动画配额/NVS 写入失败）
  ERR_TIMEOUT: 0x0f,   // R42 外设等帧/响应超时（DVP 不出帧 / fb_get 超时）
  ERR_PLAY_TIMEOUT: 0x10, // R59 播放供给看门狗：PLAYING 环空连续 ≥3s 未收满 → 设备按 drain 收尾（EVT_ERROR 专用，不占用 0x0F）
}

export const ERR_TEXT = {
  [ERR.OK]: 'OK',
  [ERR.ERR_CRC]: '帧校验失败',
  [ERR.ERR_LEN]: '长度非法',
  [ERR.ERR_CMD]: '未知命令',
  [ERR.ERR_PARAM]: '参数越界',
  [ERR.ERR_BUSY]: '忙（音频流中不接受大动作）',
  [ERR.ERR_STATE]: '状态不允许',
  [ERR.ERR_OVERFLOW]: '缓冲溢出',
  [ERR.ERR_UNSUPPORTED]: '该期未实现',
  [ERR.ERR_LOWPOWER]: '电压过低',
  [ERR.ERR_REC_TOO_SHORT]: '录音短于 300ms，判为误触丢弃',
  [ERR.ERR_REC_TIMEOUT]: '录音达 15s 上限自动结束',
  [ERR.ERR_MIC_SILENT]: '麦克风无输入（疑未接/断线）',
  [ERR.ERR_I2S_FAULT]: 'I2S DMA 欠载/溢出',
  [ERR.ERR_NOMEM]: '存储不足（动画配额或配置保存失败）',
  [ERR.ERR_TIMEOUT]: '外设等帧超时（摄像头不出帧或取帧超时）',
  [ERR.ERR_PLAY_TIMEOUT]: '播放供给超时（音频数据断流 ≥3s，设备已按 drain 收尾）',
}

/** 动作宏（MOTION_PLAY 的 macro 参数）。 */
export const MOTION = {
  CENTER: 0,
  LOOK_AROUND: 1,
  NOD: 2,
  TREMBLE: 3,
  SURVEY: 4,
  STRETCH: 5,
}

/** 舵机语义：1=pan（水平左右看，±60°），2=tilt（垂直上下看，±30°），单位 0.1°。 */
export const SERVO = { PAN: 1, TILT: 2 }
export const SERVO_LIMIT = { PAN: 600, TILT: 300 }

const CMD_NAMES = (() => {
  const m = new Map()
  for (const [k, v] of Object.entries(CMD)) m.set(v, k)
  for (const [k, v] of Object.entries(EVT)) m.set(v, k)
  return m
})()

export const cmdName = (cmd) => CMD_NAMES.get(cmd) || `0x${Number(cmd).toString(16).padStart(2, '0')}`

/**
 * CRC16-CCITT-FALSE。覆盖 buf[start, end)（不含 end）。
 * 多项式 0x1021，初值 0xFFFF，输入输出都不反转，最后不异或。
 */
export function crc16(buf, start = 0, end = buf.length) {
  let crc = 0xffff
  for (let i = start; i < end; i++) {
    crc ^= (buf[i] & 0xff) << 8
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc & 0xffff
}

/** 组一帧。payload 可以是 Buffer / Uint8Array / 空。 */
export function encodeFrame(cmd, seq, payload = Buffer.alloc(0)) {
  const body = payload ? Buffer.from(payload) : Buffer.alloc(0)
  if (body.length > MAX_PAYLOAD) throw new Error(`载荷 ${body.length} 字节超过上限 ${MAX_PAYLOAD}`)
  const buf = Buffer.alloc(HEADER_LEN + body.length + 2)
  buf[0] = SOF0
  buf[1] = SOF1
  buf[2] = PROTO_VER
  buf[3] = cmd & 0xff
  buf[4] = seq & 0xff
  buf.writeUInt16LE(body.length, 5)
  body.copy(buf, HEADER_LEN)
  const c = crc16(buf, 2, HEADER_LEN + body.length)
  buf.writeUInt16LE(c, HEADER_LEN + body.length)
  return buf
}

/**
 * 流式解帧。串口一次来的可能是半帧、也可能是几帧粘连，这里按字节喂。
 * 出错（CRC 错 / 长度非法）时只跳过 1 个字节重新找同步头，避免整段丢弃。
 */
export class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0)
    this.stats = { frames: 0, crcErrors: 0, resync: 0 }
    this.maxBuffer = 64 * 1024
  }

  /** 喂一段数据，返回这次解出来的完整帧数组。 */
  push(chunk) {
    if (!chunk || !chunk.length) return []
    this.buf = this.buf.length ? Buffer.concat([this.buf, Buffer.from(chunk)]) : Buffer.from(chunk)
    const out = []
    for (;;) {
      const frame = this._next()
      if (!frame) break
      out.push(frame)
    }
    // 长时间找不到同步头：防止缓冲区无限增长
    if (this.buf.length > this.maxBuffer) {
      this.buf = this.buf.subarray(this.buf.length - HEADER_LEN)
      this.stats.resync++
    }
    return out
  }

  _next() {
    const buf = this.buf
    // 找同步头
    let start = -1
    for (let i = 0; i + 1 < buf.length; i++) {
      if (buf[i] === SOF0 && buf[i + 1] === SOF1) { start = i; break }
    }
    if (start < 0) {
      // 只剩一个可能是 SOF0 的尾巴就留着，其余丢掉
      this.buf = buf.length && buf[buf.length - 1] === SOF0 ? buf.subarray(buf.length - 1) : Buffer.alloc(0)
      if (buf.length) this.stats.resync++
      return null
    }
    if (start > 0) {
      this.buf = buf.subarray(start)
      this.stats.resync++
      return this._next()
    }
    if (buf.length < HEADER_LEN) return null
    const ver = buf[2]
    const cmd = buf[3]
    const seq = buf[4]
    const len = buf.readUInt16LE(5)
    if (len > MAX_PAYLOAD) {
      // 长度非法：这个「同步头」八成是载荷里的假头，跳过去
      this.stats.resync++
      this.buf = buf.subarray(1)
      return this._next()
    }
    const total = HEADER_LEN + len + 2
    if (buf.length < total) return null
    const want = buf.readUInt16LE(HEADER_LEN + len)
    const got = crc16(buf, 2, HEADER_LEN + len)
    if (want !== got) {
      this.stats.crcErrors++
      this.stats.resync++
      this.buf = buf.subarray(1)
      return this._next()
    }
    const payload = buf.subarray(HEADER_LEN, HEADER_LEN + len)
    this.buf = buf.subarray(total)
    this.stats.frames++
    return { ver, cmd, seq, payload: Buffer.from(payload) }
  }

  reset() { this.buf = Buffer.alloc(0) }
}

// ---------- 载荷读写（一律小端） ----------

export const u8 = (v) => { const b = Buffer.alloc(1); b.writeUInt8(v & 0xff); return b }
export const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); return b }
export const i16 = (v) => { const b = Buffer.alloc(2); b.writeInt16LE(Math.max(-32768, Math.min(32767, v | 0))); return b }
export const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b }
export const concat = (...parts) => Buffer.concat(parts.filter(Boolean).map((p) => Buffer.from(p)))

export const readU8 = (b, o = 0) => (b.length > o ? b.readUInt8(o) : 0)
export const readU16 = (b, o = 0) => (b.length >= o + 2 ? b.readUInt16LE(o) : 0)
export const readI8 = (b, o = 0) => (b.length > o ? b.readInt8(o) : 0)
export const readI16 = (b, o = 0) => (b.length >= o + 2 ? b.readInt16LE(o) : 0)
export const readU32 = (b, o = 0) => (b.length >= o + 4 ? b.readUInt32LE(o) : 0)

/**
 * 应答类帧的判定（ARCHITECTURE.md §5.2「应答规则（R22 重定）」）。
 *
 * 设备侧应答的 CMD **固定为 0x7E（ACK）/ 0x7F（NAK）**，请求与应答的唯一关联凭据是帧头 SEQ。
 * 旧规则「应答 = 请求 CMD | 0x80」已废止：0x20–0x27 音频族按 |0x80 算出的 0xA0–0xA7 与上行段
 * 逐码相撞（0x25 AUDIO_REC_STOP 的应答 0xA5 就是 AUDIO_REC_DATA 数据帧），PC 无法区分应答与自发帧。
 * 自此 0xA0–0xA6 是设备自发帧专用段，收到就直接按上行表解析。
 * 旧的 0xFE/0xFF 别名（0x7E/0x7F 的 |0x80）一并废止，不再认。
 */
export const REPLY_ACK = 0x7e
export const REPLY_NAK = 0x7f
export const isReplyCmd = (cmd) => cmd === REPLY_ACK || cmd === REPLY_NAK

/**
 * 应答帧是不是对应某个挂起请求：CMD 是 ACK/NAK，且 SEQ 等于请求的 SEQ。
 * （同一链路同一时刻至多一个挂起请求，见 §5.2 重传模型，所以 SEQ 足以唯一关联。）
 *
 * @param {{cmd:number, seq:number}} frame   收到的帧
 * @param {{seq:number}} pending              在途请求（只需 seq 字段）
 */
export function isReplyTo(frame, pending) {
  if (!frame || !pending) return false
  return isReplyCmd(frame.cmd) && frame.seq === pending.seq
}

/**
 * 解析应答（R22 之后应答帧 CMD 只有 0x7E/0x7F 两种）。
 * NAK(0x7F) 一律失败，载荷首字节是错误码；
 * ACK(0x7E)：载荷为空或首字节 0x00 = 成功，否则首字节是错误码（设备也可能用 ACK 携带失败码）。
 * 返回 { ok, code, error, payload, data }，data 是去掉首字节错误码之后的部分。
 */
export function parseReply(frame) {
  const payload = frame.payload || Buffer.alloc(0)
  if (frame.cmd === REPLY_NAK) {
    const code = payload.length ? payload[0] : ERR.ERR_CMD
    return { ok: false, code, error: ERR_TEXT[code] || `错误码 0x${code.toString(16)}`, payload, data: payload.subarray(1) }
  }
  if (!payload.length) return { ok: true, code: 0, payload, data: payload }
  const code = payload[0]
  if (code === 0x00) return { ok: true, code, payload, data: payload.subarray(1) }
  return { ok: false, code, error: ERR_TEXT[code] || `错误码 0x${code.toString(16)}`, payload, data: payload.subarray(1) }
}

/**
 * GET_VERSION 应答 → { fw, proto, build }。
 * 文档里有一处口径差异：§5.2 说"成功载荷首字节 0x00"，但 §5.6 示例 ③ 的版本应答 20 字节
 * （major/minor/patch/proto + build[16]）不含那个 0x00。按长度判定，两种固件都能读。
 *
 * 双板提示：22 / 24 字节的新载荷这里照样能读（前 20 字节布局不变，末尾的
 * board_id/board_rev/caps 被忽略）。**板型与能力的唯一入口是 lib/board.mjs 的 parseVersion()**，
 * 需要 boardId/caps 时用它，别在这里加分支。
 */
export function decodeVersion(payload) {
  const d = payload.length === 21 && payload[0] === 0x00 ? payload.subarray(1) : payload
  const major = readU8(d, 0)
  const minor = readU8(d, 1)
  const patch = readU8(d, 2)
  const proto = readU8(d, 3)
  let build = ''
  if (d.length > 4) {
    const raw = d.subarray(4, 4 + 16)
    const end = raw.indexOf(0)
    build = raw.subarray(0, end < 0 ? raw.length : end).toString('utf8').trim()
  }
  return { fw: `${major}.${minor}.${patch}`, major, minor, patch, proto, build: build || null }
}

/** GET_STATUS 应答 → { vinMv, tempC, uptimeS, errFlags, linkState }。 */
export function decodeStatus(payload) {
  const d = payload.length && payload[0] === 0x00 ? payload.subarray(1) : payload
  return {
    vinMv: readU16(d, 0),
    tempC: readI8(d, 2),
    uptimeS: readU32(d, 3),
    errFlags: readU8(d, 7),
    linkState: readU8(d, 8),
  }
}

/**
 * AUDIO_REC_DATA(0xA5) 载荷 → { ok, seq, len, pcm, why }。
 *
 * 定稿（ARCHITECTURE.md §5.4 与 §11 R1）：载荷 = `u16 seq, u16 len, PCM`（小端），
 * `len` = 本片 PCM 字节数（1–1020，R29 放宽），**必须等于帧头 LEN - 4**（帧头 LEN 就是本 payload 的
 * 字节数，所以判据是 `len === payload.length - 4`）。不等即整帧丢弃并计入错帧，不回 NAK
 * （上行单向无 ACK）。`seq` 是 65536 回绕的音频分片序号，帧头 SEQ 填 `seq & 0xFF`。
 */
export function decodeRecData(payload) {
  if (!payload || payload.length < REC_DATA_HEAD) {
    return { ok: false, seq: 0, len: 0, pcm: Buffer.alloc(0), why: `载荷不足 ${REC_DATA_HEAD} 字节` }
  }
  const seq = readU16(payload, 0)
  const len = readU16(payload, 2)
  const expect = payload.length - REC_DATA_HEAD      // 帧头 LEN - 4
  if (len !== expect) {
    return { ok: false, seq, len, pcm: Buffer.alloc(0), why: `len=${len} 与帧头 LEN-4=${expect} 不符` }
  }
  if (len < 1 || len > MAX_REC_DATA) {
    return { ok: false, seq, len, pcm: Buffer.alloc(0), why: `len=${len} 超出 1–${MAX_REC_DATA}` }
  }
  return { ok: true, seq, len, pcm: payload.subarray(REC_DATA_HEAD) }
}
