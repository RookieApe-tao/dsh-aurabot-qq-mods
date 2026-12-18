// R42 摄像头分片重组（ARCHITECTURE.md §5.4.7）
//
// 只做「字节 → 一张 JPEG」的状态机，不碰链路（发送/ACK 在 index.mjs 与 link 层）：
//   * 0xA8 CAM_FRAG 上行：u16 session, u16 seq, u16 len, u8 data[len]，单向无 ACK/NAK；
//     len 必须等于帧头 LEN−6，不等则整帧丢弃并计入错帧（对齐 0xA5 的做法）。
//   * 0xA9 CAM_RESULT 上行：u16 session, u8 err, u16 total_bytes, u16 width, u16 height,
//     u16 frag_total, u8 quality —— 终结帧，成败皆发且仅发一帧。
//   * 失败时四个量恒 0，所以 err≠0 时不要用 total/width/height 做任何校验。
//
// 关键语义（R42）：
//   * 单会话互斥：同一时刻只有一个在进行；但设备可能自发起抓拍（零新命令），
//     其 session 我们没登记过 —— 这种按「设备主动」收下，交给上层决定怎么用。
//   * seq 从 0 单调 +1（u16 回绕）。缺片无法补救（单向无重传），只能判该帧作废。
//   * 8s 内没收齐 → 主动发 0x61 CAM_ABORT 释放设备侧会话，并向上报超时。

import { readU16, CAM_FRAG_MAX, CAM_MAX_JPEG, ERR, ERR_TEXT } from './protocol.mjs'

/** 单会话无进展超时（R42：8s 收不齐就放弃）。 */
export const CAMERA_IDLE_MS = 8000

/** 抓拍失败码 → 中文（固件侧 §5.4.7 定稿的四类）。 */
export function cameraErrorText(err) {
  switch (Number(err)) {
    case ERR.ERR_STATE: return '摄像头还没就绪（未初始化或未配置引脚）'
    case ERR.ERR_TIMEOUT: return '摄像头没有吐出画面（等帧超时）'
    case ERR.ERR_OVERFLOW: return '这一帧太大（JPEG 超过 60KB），固件装不下'
    case ERR.ERR_NOMEM: return '设备内存不够，拍不了'
    case ERR.ERR_BUSY: return '鱼正在拍另一张，稍等一下'
    case ERR.ERR_UNSUPPORTED: return '摄像头没启用，拍不了（固件未接摄像头或引脚未配置）'
    default: return ERR_TEXT[Number(err)] || `抓拍失败（错误码 0x${Number(err).toString(16).padStart(2, '0')}）`
  }
}

/**
 * 分片重组器。
 *
 * @param {object} [opts]
 * @param {() => number} [opts.now]        时钟（测试可注入）
 * @param {number} [opts.idleMs]           单会话无进展超时，默认 8000
 * @param {(ev: object) => void} [opts.onDone]  收齐一张：{session, jpeg, width, height, quality, deviceInitiated}
 * @param {(ev: object) => void} [opts.onFail]  失败：{session, err, message, deviceInitiated}
 * @param {(session: number) => void} [opts.onAbort] 需要主动发 0x61 时回调（超时/作废）
 */
export class CameraAssembler {
  constructor(opts = {}) {
    this.now = opts.now || (() => Date.now())
    this.idleMs = Number.isFinite(opts.idleMs) ? opts.idleMs : CAMERA_IDLE_MS
    this.onDone = opts.onDone || null
    this.onFail = opts.onFail || null
    this.onAbort = opts.onAbort || null
    /** @type {Map<number, object>} session → 会话状态 */
    this.sessions = new Map()
    /** 统计（面板/日志用） */
    this.stats = { done: 0, failed: 0, droppedFrames: 0, badLength: 0, outOfOrder: 0 }
  }

  /**
   * 登记一个本端发起的抓拍。
   * @param {number} session 0x60 ACK 里带回的 session（0 表示「只是查询」，不登记）
   */
  register(session, meta = {}) {
    const id = Number(session) & 0xffff
    if (!id) return null
    const existing = this.sessions.get(id)
    if (existing) {
      existing.deviceInitiated = false
      existing.quality = meta.quality ?? existing.quality
      return existing
    }
    const st = {
      session: id,
      startedAt: this.now(),
      lastAt: this.now(),
      nextSeq: 0,
      frags: [],
      bytes: 0,
      deviceInitiated: false,
      ...meta,
    }
    this.sessions.set(id, st)
    return st
  }

  /** 该 session 是否在本端登记过（未登记 = 设备自发起）。 */
  has(session) { return this.sessions.has(Number(session) & 0xffff) }

  /** 当前是否有进行中的会话（协议单会话互斥）。 */
  get busy() { return this.sessions.size > 0 }

  /** 清空（掉线/重连时调用）。 */
  reset() { this.sessions.clear() }

  /**
   * 吃一片 0xA8。
   * @param {Buffer|Uint8Array} payload 0xA8 的载荷（帧头已由 parser 剥掉）
   * @returns {'ok'|'dropped'|'ignored'}
   */
  onFragment(payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
    // 头 6 字节：session(2) seq(2) len(2)
    if (buf.length < 6) { this.stats.droppedFrames++; return 'dropped' }
    const session = buf.readUInt16LE(0)
    const seq = buf.readUInt16LE(2)
    const len = buf.readUInt16LE(4)
    // R42：len 必须等于帧头 LEN−6（这里就是 buf.length−6），否则整帧丢弃，不回 ACK/NAK
    if (len !== buf.length - 6 || len < 1 || len > CAM_FRAG_MAX) {
      this.stats.badLength++
      this.stats.droppedFrames++
      return 'dropped'
    }
    let st = this.sessions.get(session)
    if (!st) {
      // 没登记过 = 设备自发起抓拍（R42：零新命令），照样收，标记来源
      st = this.register(session, { deviceInitiated: true })
      if (!st) { this.stats.droppedFrames++; return 'dropped' }
    }
    st.lastAt = this.now()
    if (seq !== st.nextSeq) {
      // 缺片/乱序/重复：单向无重传，补救不了，判该帧作废
      this.stats.outOfOrder++
      this.stats.droppedFrames++
      this._fail(st, { local: true, message: `摄像头分片序号断了（期望 ${st.nextSeq}，收到 ${seq}），这张作废` })
      return 'dropped'
    }
    st.frags.push(buf.subarray(6))
    st.bytes += len
    st.nextSeq = (st.nextSeq + 1) & 0xffff
    if (st.bytes > CAM_MAX_JPEG) {
      this._fail(st, { local: true, message: '摄像头分片累计超过 60KB 上限，这张作废' })
      return 'dropped'
    }
    return 'ok'
  }

  /**
   * 吃终结帧 0xA9。
   * @param {Buffer|Uint8Array} payload
   * @returns {'ok'|'failed'|'ignored'}
   */
  onResult(payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
    if (buf.length < 12) return 'ignored'
    const session = buf.readUInt16LE(0)
    const err = buf[2]
    const total = readU16(buf, 3)
    const width = readU16(buf, 5)
    const height = readU16(buf, 7)
    const fragTotal = readU16(buf, 9)
    const quality = buf[11]

    let st = this.sessions.get(session)
    const deviceInitiated = st ? st.deviceInitiated === true : true

    if (err !== ERR.OK) {
      // 失败时四个量恒 0 —— 不看它们，直接用错误码
      if (st) this._fail(st, { err, message: cameraErrorText(err) })
      else {
        this.stats.failed++
        this.onFail?.({ session, err, message: cameraErrorText(err), deviceInitiated })
      }
      return 'failed'
    }

    if (!st) {
      // 万一 0xA9 先于首片到达（不该发生），只能报错，拿不到数据
      this.stats.failed++
      this.onFail?.({ session, err: ERR.ERR_STATE, message: '收到抓拍结果但没有对应的分片', deviceInitiated })
      return 'failed'
    }

    // 自校验：字节总数与片数都要对得上，否则这张图是残缺的，不能当成功
    if (total !== st.bytes || fragTotal !== st.frags.length) {
      this._fail(st, {
        err: ERR.ERR_OVERFLOW,
        local: true,
        message: `摄像头数据不完整（声明 ${total}B/${fragTotal} 片，实收 ${st.bytes}B/${st.frags.length} 片）`,
      })
      return 'failed'
    }

    const jpeg = Buffer.concat(st.frags, total)
    this.sessions.delete(session)
    this.stats.done++
    this.onDone?.({
      session,
      jpeg,
      bytes: jpeg.length,
      width,
      height,
      quality,
      fragTotal,
      deviceInitiated,
    })
    return 'ok'
  }

  /**
   * 扫超时会话：超过 idleMs 没进展 → 丢掉并要上层发 0x61 CAM_ABORT。
   * @returns {number[]} 被放弃的 session 列表
   */
  sweep() {
    const t = this.now()
    const dead = []
    for (const st of [...this.sessions.values()]) {
      if (t - st.lastAt < this.idleMs) continue
      this._fail(st, { err: ERR.ERR_TIMEOUT, timeout: true, message: '摄像头 8 秒没传完，这张放弃了' })
      dead.push(st.session)
    }
    return dead
  }

  _fail(st, info) {
    this.sessions.delete(st.session)
    this.stats.failed++
    this.onFail?.({
      session: st.session,
      err: info.err ?? ERR.ERR_STATE,
      message: info.message || cameraErrorText(info.err),
      timeout: info.timeout === true,
      local: info.local === true,
      deviceInitiated: st.deviceInitiated === true,
    })
    // 超时/残缺都要求上层发 0x61 释放设备侧会话（终止帧自己会清，但残缺时可能没等到）
    if (info.timeout === true) this.onAbort?.(st.session)
  }
}
