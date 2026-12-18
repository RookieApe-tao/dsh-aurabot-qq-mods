// 桌宠动画会话管理器（ARCHITECTURE.md §5.4.4 R38 定案）
//
// 两条路线，参数语义【相反】，别混用：
//   * 流式（主路线）：0x38 BEGIN（载荷=AFP1 32B 头）→ 0x39 DATA（按帧量化）→ 0x3B STOP。
//     R26 式窗口（≤10 在途、SEQ 匹配、retries:0、单片超时 200ms）；动画帧天然可丢——
//     **跳帧优于重发**（丢帧=停一拍 125ms，重发会级联延迟）。空洞必须限定在单帧内（整帧丢弃）。
//   * 预传（离线兜底）：0x3C BEGIN → 0x3D DATA（u32 offset，幂等）→ 0x3E END(action)。
//     **必须完整**：超时沿 §5.2 通用重传（300ms × 最多 3 次），漏片必致 COMMIT CRC 失败。
//
// 本文件只管会话编排与载荷编码；帧编解码在 lib/anim-transcode.mjs，链路在 lib/serial.mjs。

import {
  CMD, ERR, ERR_TEXT, concat, u8, u16, u32, readU8, readU16, readU32,
} from './protocol.mjs'
import {
  AFP1_HEADER_LEN, ANIM_SLICE_MAX, UPLOAD_SLICE_MAX, PACK_MAX_BYTES, POOL_QUOTA_BYTES,
  readAfp1Header, verifyAfp1,
} from './anim-transcode.mjs'

/** 流式窗口（§5.4.4：≤10 在途）。 */
export const STREAM_WINDOW = 10
/** 流式单片 ACK 超时 = 2 个帧拍（§5.4.4）。R50：200→100，窗口 10 维持 → 上限 100 片/s ≥ fps8×11片=88 片/s。 */
export const STREAM_SLICE_MS = 100
/** 预传单片超时/重试（§5.2 通用：300ms × 最多 3 次）——沿用 link.request 默认值。 */
export const UPLOAD_RETRIES = 3
/** R43：被音频抢占的流最多等这么久（等不到 CLIP_DONE 就放弃重入，避免陈旧包突然上屏）。 */
export const RESUME_TTL_MS = 15000
/** R45 的 idle 池 ≤4 段是 PC 侧人为限制，已按用户裁定取消（默认 0=不设限，固件配额由设备回 ERR_NOMEM）。 */
/** ANIM_UPLOAD_BEGIN 载荷里的 pool 枚举（0=无池 / 1=idle / 2=speak / 3=click）。 */
export const POOL = { NONE: 0, IDLE: 1, SPEAK: 2, CLICK: 3 }

/** R60：删除上传副本前必须收到精确的 AD v1 探测回执。 */
const ANIM_DELETE_PROBE = Buffer.from([0x41, 0x44, 0x01])

/** 0xA7 EVT_ANIM 的 event 值（§5.4.4 / §5.4.2）。 */
export const ANIM_EVT = {
  PLAY_DONE: 0x01,
  PREEMPTED: 0x02,
}
/** PREEMPTED 的 reason：1=被 0x21 音频抢占 / 2=被录音抢占。 */
export const PREEMPT_REASON = { AUDIO: 1, REC: 2 }

// ---------- 0x06 DISP_CONFIG 枚举（§5.4.6 R40，单枚举合并"总开关"与"来源策略"） ----------
/** 屏幕方向：0=横 160×128 / 1=竖 128×160。 */
export const ORIENTATION = { LANDSCAPE: 0, PORTRAIT: 1 }
/** 主题：0=dark 默认 / 1=light / 2=bubble。 */
export const THEME = { DARK: 0, LIGHT: 1, BUBBLE: 2 }
/** 待机动画策略：0=auto / 1=local_only / 2=stream_only / 3=off。 */
export const ANIM_MODE = { AUTO: 0, LOCAL_ONLY: 1, STREAM_ONLY: 2, OFF: 3 }
/** 帧率档：0=8fps / 1=4fps / 2=2fps（值即档位序号，不是 fps 数值）。 */
export const FPS_GEAR = { 8: 0, 4: 1, 2: 2, 10: 3, 12: 4 }
/** 档位 → 实际 fps（流式会话 BEGIN 头要对齐，§5.4.6「档位对 PC 是建议值」）。 */
export const FPS_OF_GEAR = [8, 4, 2, 10, 12]
/** DISP_CONFIG 设置载荷长度（§5.4.6：LEN ∈ {0,6}，其它 ERR_LEN）。 */
export const DISP_CONFIG_LEN = 6


/** 把 streamSend 的超时结果归一化（serial.mjs 的超时文案是按音频命令写死的，这里只认标志位）。 */
const isTimeout = (r) => Boolean(r && r.timeout === true)
/** 硬失败（NAK / 写失败 / 掉线）——流式遇它立即收手。 */
const isHardFail = (r) => Boolean(r) && r.ok !== true && !isTimeout(r)

/**
 * 动画会话管理器。一个模块实例一个（不要每次播放 new）。
 */
export class AnimSession {
  /**
   * @param {object} o
   * @param {object} o.link     FishLink 实例（用 request / streamSend）
   * @param {object} [o.log]    { info, warn, debug }
   * @param {Function} [o.caps] 返回板型能力对象（{ hasAnim, hasDispConfig }）的取值器
   */
  constructor(o = {}) {
    this.link = o.link
    this.log = o.log || { info: () => {}, warn: () => {}, debug: () => {} }
    this.capsOf = typeof o.caps === 'function' ? o.caps : () => null
    // 最近一次设备主动事件（0xA7），供上层做恢复决策（收 PREEMPTED 后待 CLIP_DONE 重 BEGIN）
    this.lastEvent = null
    this.preemptedAt = 0
    this.preemptedReason = 0
    this.streaming = false
    this.uploading = false
    // 删除也是设备侧暂存/播放态动作：与 upload 一样需要独占，避免并发删除互相踩或与上传/对账交错
    this.deleting = false
    // R43：被音频抢占后待恢复的那一份（只存一份，单次重入、不排队、不循环）
    this.pendingResume = null
    this.resuming = false
  }

  /** 当前板子的动画/显示配置能力（caps 缺位 → 降级，面板据此提示「设备暂不支持」）。 */
  capabilities() {
    const c = this.capsOf() || {}
    // 没有板型信息（未连上/老固件）时按"未知"处理：不谎报支持，也不谎报不支持
    const known = Boolean(c && Object.keys(c).length)
    return {
      known,
      anim: c.hasAnim === true,
      dispConfig: c.hasDispConfig === true,
      // 面板/工具描述用的降级原因
      why: !known ? '还没读到板型能力（未连接）'
        : (!c.hasAnim ? '设备暂不支持动画（固件未启用 CAP_ANIM）' : ''),
      whyDisp: !known ? '还没读到板型能力（未连接）'
        : (!c.hasDispConfig ? '设备暂不支持显示配置（固件未启用 CAP_DISP_CONFIG）' : ''),
    }
  }

  /** 设备主动事件入口（index.mjs 的 onEvent 里调）：解析 0xA7 并记住抢占。 */
  onDeviceEvent(payload) {
    const ev = {
      event: readU8(payload, 0),
      animId: readU16(payload, 1),
      reason: readU8(payload, 3),
      at: Date.now(),
    }
    this.lastEvent = ev
    if (ev.event === ANIM_EVT.PREEMPTED) {
      this.preemptedAt = ev.at
      this.preemptedReason = ev.reason
      this.log.info?.(`[aquafish][anim] 流式被抢占（reason=${ev.reason}${ev.reason === PREEMPT_REASON.AUDIO ? ' 音频起播' : ev.reason === PREEMPT_REASON.REC ? ' 开始录音' : ''}），待空闲后由上层重 BEGIN`)
    }
    return ev
  }

  /** 清掉抢占标记（上层恢复前调）。 */
  clearPreempted() {
    this.preemptedAt = 0
    this.preemptedReason = 0
  }

  /**
   * R43：设备空闲信号（`0xA1 CLIP_DONE`）——若有被音频抢占的流在等，就重放**一次**。
   * 单次语义：重入后不再挂号（再次被抢占就等下一个空闲事件），任何失败都不循环重试；
   * `ERR_BUSY`（设备又被别的事占了）静默放弃，交给下一个恢复事件。
   * @returns {Promise<object|null>} 重入结果；没东西可恢复时返回 null
   */
  async onClipDone(clipId = 0) {
    const pend = this.pendingResume
    if (!pend || this.resuming) return null
    this.pendingResume = null
    if (Date.now() - pend.at > RESUME_TTL_MS) {
      this.log.info?.(`[aquafish][anim] 待恢复动画已过期（等了 ${Date.now() - pend.at} ms > ${RESUME_TTL_MS}），不再重放`)
      return null
    }
    if (!this.link || (this.link.isOnline === false && this.link.state !== 'silent')) {
      this.log.info?.('[aquafish][anim] 待恢复动画因链路离线被丢弃')
      return null
    }
    this.resuming = true
    try {
      this.log.info?.(`[aquafish][anim] 收到 CLIP_DONE(clip=${clipId})，重放被抢占的动画（单次）`)
      const r = await this.playStream(pend.pack, { ...pend.opts, _resume: true })
      if (!r?.ok && r?.code === ERR.ERR_BUSY) {
        this.log.debug?.(`[aquafish][anim] 重入时设备仍忙（${r.message || ''}），放弃本次恢复`)
      }
      return r
    } catch (error) {
      this.log.warn?.(`[aquafish][anim] 重放被抢占的动画失败：${error.message}`)
      return null
    } finally {
      this.resuming = false
    }
  }

  // ---------- 显示配置 0x06 DISP_CONFIG（§5.4.6 R40） ----------

  /**
   * 查询当前生效的显示配置（`0x06` LEN=0，固件回显 6 B）。
   * @returns {Promise<{ok:boolean, orientation?:number, theme?:number, animMode?:number, fpsGear?:number, fps?:number, message?:string, code?:number}>}
   */
  async getDispConfig() {
    const cap = this.capabilities()
    if (cap.known && !cap.dispConfig) return { ok: false, code: ERR.ERR_UNSUPPORTED, message: cap.whyDisp }
    const r = await this.link.request(CMD.DISP_CONFIG, Buffer.alloc(0))
    if (!r.ok) return { ok: false, code: r.code, message: this._dispWhy(r, '读取显示配置') }
    const p = r.payload || Buffer.alloc(0)
    // 成功载荷首字节 0x00 前缀（§5.2 R22）已被 link 层剥掉；这里容错再剥一次
    const d = p.length === DISP_CONFIG_LEN + 1 && p[0] === 0x00 ? p.subarray(1) : p
    if (d.length < 4) return { ok: false, message: `显示配置回显长度异常（${d.length} B，应为 6 B）` }
    const fpsGear = readU8(d, 3)
    return {
      ok: true,
      orientation: readU8(d, 0),
      theme: readU8(d, 1),
      animMode: readU8(d, 2),
      fpsGear,
      fps: FPS_OF_GEAR[fpsGear] ?? 8,
    }
  }

  /**
   * 设置显示配置（`0x06` 定长 6 B）。ACK = 已应用且已持久化（§5.4.6）。
   * 面板传进来的可能是字符串（HTML select 的 value 就是字符串），这里统一转数字并按协议范围校验；
   * 越界/非法本地就拒（不浪费一次 NAK 往返），设备回 NAK 时把错误码翻成人话给面板。
   * @param {{orientation?:number|string, theme?:number|string, animMode?:number|string, fpsGear?:number|string}} o
   */
  async setDispConfig(o = {}) {
    const cap = this.capabilities()
    if (cap.known && !cap.dispConfig) return { ok: false, code: ERR.ERR_UNSUPPORTED, message: cap.whyDisp }
    const num = (v, dflt) => {
      if (v === undefined || v === null || v === '') return dflt
      const n = Number(v)
      return Number.isFinite(n) ? n : NaN
    }
    const orientation = num(o.orientation, ORIENTATION.LANDSCAPE)
    const theme = num(o.theme, THEME.DARK)
    const animMode = num(o.animMode, ANIM_MODE.AUTO)
    const fpsGear = num(o.fpsGear, FPS_GEAR[8])
    const bad = []
    if (!Number.isInteger(orientation) || orientation < 0 || orientation > 1) bad.push(`orientation=${o.orientation}（只能 0 横 / 1 竖）`)
    if (!Number.isInteger(theme) || theme < 0 || theme > 2) bad.push(`theme=${o.theme}（只能 0 dark / 1 light / 2 bubble）`)
    if (!Number.isInteger(animMode) || animMode < 0 || animMode > 3) bad.push(`animMode=${o.animMode}（只能 0 auto / 1 local_only / 2 stream_only / 3 off）`)
    if (!Number.isInteger(fpsGear) || fpsGear < 0 || fpsGear > 4) bad.push(`fpsGear=${o.fpsGear}（只能 0=8fps / 1=4fps / 2=2fps / 3=10fps / 4=12fps）`)
    if (bad.length) return { ok: false, code: ERR.ERR_PARAM, message: `显示配置取值非法：${bad.join('；')}` }

    const payload = Buffer.concat([u8(orientation), u8(theme), u8(animMode), u8(fpsGear), u16(0)])
    const r = await this.link.request(CMD.DISP_CONFIG, payload)
    if (!r.ok) return { ok: false, code: r.code, message: this._dispWhy(r, '保存显示配置') }
    return { ok: true, orientation, theme, animMode, fpsGear, fps: FPS_OF_GEAR[fpsGear] ?? 8, message: '显示配置已保存并生效' }
  }

  // ---------- R62 0x08 ANIM_IDLE_CONFIG：本地待机素材策略 ----------

  async getIdleConfig() {
    const started = Date.now()
    const cap = this.capabilities()
    if (cap.known && !cap.anim) return { ok: false, supported: false, code: ERR.ERR_UNSUPPORTED, message: cap.why }
    const r = await this.link.request(CMD.ANIM_IDLE_CONFIG, Buffer.alloc(0))
    if (!r.ok) {
      const message = r.message || ERR_TEXT[r.code] || '设备不支持待机素材策略'
      this.log.info?.(`[aquafish][anim] 0x08 待机策略查询失败：${message}（${Date.now() - started}ms）`)
      return { ok: false, supported: false, code: r.code, message }
    }
    let p = r.data || r.payload || Buffer.alloc(0)
    if (p[0] === 0 && p[1] === 0x49) p = p.subarray(1)
    if (p.length < 5 || p[0] !== 0x49 || p[1] !== 0x50 || p[2] !== 0x01) {
      this.log.info?.(`[aquafish][anim] 0x08 待机策略查询：回执不匹配（${Date.now() - started}ms）`)
      return { ok: false, supported: false, message: '待机素材策略回执不匹配，已禁用该设置' }
    }
    const mode = p[3]; const n = p[4]
    if (p.length !== 5 + n * 2 || n > 8) {
      this.log.info?.(`[aquafish][anim] 0x08 待机策略查询：回执长度异常 len=${p.length} n=${n}（${Date.now() - started}ms）`)
      return { ok: false, supported: false, message: '待机素材策略回执长度异常' }
    }
    const ids = []; const seen = new Set()
    for (let i = 0; i < n; i++) {
      const id = readU16(p, 5 + i * 2)
      if (seen.has(id)) {
        this.log.info?.(`[aquafish][anim] 0x08 待机策略查询：回执含重复素材 id=${id}（${Date.now() - started}ms）`)
        return { ok: false, supported: false, message: '待机素材策略回执含重复素材' }
      }
      seen.add(id); ids.push(id)
    }
    if (mode === 0 && n !== 0 || mode === 1 && n !== 1 || (mode === 2 || mode === 3) && (n < 1 || n > 8) || mode > 3) {
      this.log.info?.(`[aquafish][anim] 0x08 待机策略查询：回执参数异常 mode=${mode} n=${n}（${Date.now() - started}ms）`)
      return { ok: false, supported: false, message: '待机素材策略回执参数异常' }
    }
    this.log.info?.(`[aquafish][anim] 0x08 待机策略查询：mode=${mode} ids=[${ids.join(',')}]（${Date.now() - started}ms）`)
    return { ok: true, supported: true, mode, n, ids, version: 1 }
  }

  async setIdleConfig({ mode = 0, ids = [] } = {}) {
    const started = Date.now()
    const cap = this.capabilities()
    if (cap.known && !cap.anim) return { ok: false, supported: false, code: ERR.ERR_UNSUPPORTED, message: cap.why }
    const m = Number(mode)
    const list = Array.isArray(ids) ? ids.map((v) => Number(v)) : []
    const unique = [...new Set(list)]
    const validIds = unique.length === list.length && list.every((id) => Number.isInteger(id) && id >= 0 && id <= 0xffff)
    const validMode = Number.isInteger(m) && m >= 0 && m <= 3
    const validCount = (m === 0 && list.length === 0) || (m === 1 && list.length === 1) || ((m === 2 || m === 3) && list.length >= 1 && list.length <= 8)
    if (!validMode || !validIds || !validCount) return { ok: false, code: ERR.ERR_PARAM, message: '待机素材策略非法：mode 0=默认/1=单循环/2=顺序/3=随机；素材数需匹配且最多 8 个' }
    const payload = Buffer.concat([u8(m), u8(list.length), ...list.map((id) => u16(id))])
    const r = await this.link.request(CMD.ANIM_IDLE_CONFIG, payload)
    if (!r.ok) {
      const message = r.message || ERR_TEXT[r.code] || '保存待机素材策略失败'
      this.log.info?.(`[aquafish][anim] 0x08 待机策略写入失败：mode=${m} ids=[${list.join(',')}] ${message}（${Date.now() - started}ms）`)
      return { ok: false, code: r.code, message }
    }
    const readback = await this.getIdleConfig()
    if (!readback.ok) {
      this.log.info?.(`[aquafish][anim] 0x08 待机策略写入后回查失败：mode=${m} ids=[${list.join(',')}]（${Date.now() - started}ms）`)
      return { ok: false, message: '待机素材策略已写入但回查失败，请重试', readback }
    }
    const same = readback.mode === m && readback.ids.length === list.length && readback.ids.every((id, i) => id === list[i])
    if (!same) {
      this.log.info?.(`[aquafish][anim] 0x08 待机策略写入后回读不一致：期望 mode=${m} ids=[${list.join(',')}]，设备 mode=${readback.mode} ids=[${readback.ids.join(',')}]（${Date.now() - started}ms）`)
      return { ok: false, code: ERR.ERR_STATE, message: '待机素材策略写入后回读不一致（设备未生效）', readback }
    }
    this.log.info?.(`[aquafish][anim] 0x08 待机策略已保存并回查：mode=${readback.mode} ids=[${readback.ids.join(',')}]（${Date.now() - started}ms）`)
    return { ...readback, message: '待机素材策略已保存并回查' }
  }

  /** 0x06 失败原因人话化：固件窗口 B 未施工时一律 NAK ERR_UNSUPPORTED，别让面板看到裸错误码。 */
  _dispWhy(r, what) {
    const code = r?.code
    if (code === ERR.ERR_UNSUPPORTED) {
      return `${what}失败：设备暂不支持显示配置（固件未启用 CAP_DISP_CONFIG / 0x06 尚未实装）`
    }
    if (code === ERR.ERR_NOMEM) return `${what}失败：设备存储写入失败（NVS 提交失败），配置未保存`
    if (code === ERR.ERR_LEN) return `${what}失败：载荷长度非法（内部 bug，应固定 6 B）`
    if (code === ERR.ERR_PARAM) return `${what}失败：设备拒绝该取值（参数越界）`
    if (r?.timeout) return `${what}失败：设备无应答（超时）`
    return `${what}失败：${r?.message || ERR_TEXT[code] || '未知原因'}`
  }

  // ---------- 流式（主路线） ----------

  /**
   * 播放一份 AFP1 整包（内部只把 32 B 头发给 0x38，帧区切片 0x39 滴灌）。
   * @param {Buffer} pack  AFP1 整包
   * @param {{loopOverride?:number, fps?:number, onSlice?:(o:object)=>void}} [opts]
   * @returns {Promise<{ok:boolean, message?:string, frames?:number, sent?:number, dropped?:number, reason?:string}>}
   */
  async playStream(pack, opts = {}) {
    const v = verifyAfp1(pack)
    if (!v.ok) return { ok: false, message: `AFP1 包不合法：${v.message}` }
    const h = v.header
    const cap = this.capabilities()
    if (cap.known && !cap.anim) return { ok: false, code: ERR.ERR_UNSUPPORTED, message: cap.why }

    // 用户/上层另起一次播放 → 之前挂着的待恢复包作废（避免旧包突然盖掉新动画）
    if (!opts._resume) this.pendingResume = null

    // 头里的 fps 就是流式会话实际 fps（§5.4.4）；loop_mode 可按调用方覆盖
    const header = Buffer.from(pack.subarray(0, AFP1_HEADER_LEN))
    if (opts.loopOverride != null) header[0x0a] = opts.loopOverride & 0xff
    if (opts.fps != null) header[0x07] = opts.fps & 0xff
    if (opts.loopOverride != null || opts.fps != null) {
      const { crc16 } = await import('./protocol.mjs')
      header.writeUInt16LE(crc16(header, 0x00, 0x18), 0x18)
    }
    const fps = header[0x07] || 8
    const frameBytes = h.frameBytes
    const frameCount = h.frameCount
    const fpsSafe = Math.max(1, Math.min(30, fps))
    const frameMs = 1000 / fpsSafe

    const begin = await this.link.request(CMD.ANIM_STREAM_BEGIN, header)
    if (!begin.ok) {
      const code = begin.code
      const extra = code === ERR.ERR_BUSY ? '（正在播放/录音/上传，稍后再试）'
        : code === ERR.ERR_NOMEM ? '（设备帧环分配失败）' : ''
      this.log.warn?.(`[aquafish][anim] 0x38 BEGIN 失败：${begin.message || ERR_TEXT[code] || '未知原因'}${extra}（frames=${frameCount}）`)
      return { ok: false, code, message: `开始动画流失败：${begin.message || ERR_TEXT[code] || '未知原因'}${extra}`, frames: frameCount }
    }
    this.log.info?.(`[aquafish][anim] 0x38 BEGIN 已确认：frames=${frameCount} frameBytes=${frameBytes} fps=${fpsSafe}（开始滴灌 0x39）`)

    this.streaming = true
    this.clearPreempted()
    let sent = 0
    let dropped = 0
    let failure = null
    // 丢帧计数必须按"片落定后"的结论算：window=10 且不 await 单片，帧可能在 ACK 回来前就发完了
    const frameFail = new Array(frameCount).fill(false)
    let attempted = 0
    let stop
    const framesBuf = pack.subarray(AFP1_HEADER_LEN)
    try {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      let inflight = 0
      let nextFrameAt = Date.now()

      for (let f = 0; f < frameCount; f++) {
        // 被抢占（音频起播/开始录音）→ 立刻收手，交给上层恢复
        if (this.preemptedAt) { failure = { preempted: true, message: '被音频/录音抢占' }; break }
        if (failure) break
        // 帧拍：按 fps 对齐绝对时刻表（落后立即追赶，动画宁可丢帧不拖时间）
        nextFrameAt += frameMs
        const wait = nextFrameAt - Date.now()
        if (wait > 0) await sleep(wait)
        const frame = framesBuf.subarray(f * frameBytes, (f + 1) * frameBytes)
        const slices = Math.ceil(frameBytes / ANIM_SLICE_MAX)
        for (let s = 0; s < slices; s++) {
          if (this.preemptedAt) { failure = { preempted: true, message: '被音频/录音抢占' }; break }
          if (failure) break
          // 窗口：在途满 10 就等片落定（不做无界排空，避免把设备环灌爆）
          while (inflight >= STREAM_WINDOW) {
            await sleep(2)
            if (this.preemptedAt) break
          }
          if (this.preemptedAt) { failure = { preempted: true, message: '被音频/录音抢占' }; break }
          const offset = s * ANIM_SLICE_MAX
          const body = frame.subarray(offset, Math.min(offset + ANIM_SLICE_MAX, frame.length))
          // 载荷 = u16 frame_idx, u16 offset, data[≤1016]（§5.4.4）
          const payload = concat(u16(f), u16(offset), body)
          inflight++
          this.link.streamSend(CMD.ANIM_STREAM_DATA, payload, STREAM_SLICE_MS).then((r) => {
            inflight--
            if (isTimeout(r)) {
              // 跳片：空洞留在本帧内 → 设备整帧丢弃（停在上一帧），不补偿、不重发
              frameFail[f] = true
            } else if (isHardFail(r)) {
              frameFail[f] = true
              if (!failure) failure = r
            } else {
              sent++
            }
          }, () => { inflight--; frameFail[f] = true })
        }
        opts.onSlice?.({ frame: f, frames: frameCount, inflight, dropped })
        attempted = f + 1
      }
      // 收尾：等在途落定（给最后几片一个超时上限，然后无条件 STOP）
      const deadline = Date.now() + STREAM_SLICE_MS + 100
      while (inflight > 0 && Date.now() < deadline) await sleep(5)
      // 落定后统一结算：丢帧 = 有片超时/硬失败的帧 + 因中断没来得及发的帧
      for (let f = 0; f < frameCount; f++) {
        if (frameFail[f] || f >= attempted) dropped++
      }
    } finally {
      this.streaming = false
      stop = await this.stopStream().catch((error) => ({ ok: false, message: error.message }))
      if (!stop.ok) this.log.warn?.(`[aquafish][anim] 流式收尾 0x3B STOP 失败：${stop.message || ''}`)
    }
    if (failure) {
      if (failure.preempted) {
        // R43：被音频抢走的这一份挂起来，等设备空闲（0xA1 CLIP_DONE）重放**一次**；
        // 重入再被抢就交棒给下一个空闲事件，不排队、不循环（防抖上限 = RESUME_TTL_MS）。
        this.log.info?.(`[aquafish][anim] 流式被音频/录音抢占：已发 ${sent} 片、丢 ${dropped} 帧 / 共 ${frameCount} 帧（reason=${this.preemptedReason}）`)
        if (!opts._resume) {
          this.pendingResume = {
            pack,
            opts: { loopOverride: opts.loopOverride, fps: opts.fps },
            at: Date.now(),
          }
        }
        return { ok: false, preempted: true, reason: this.preemptedReason, message: '动画被音频/录音抢占（待空闲后恢复）', frames: frameCount, sent, dropped }
      }
      const code = failure.code
      this.log.warn?.(`[aquafish][anim] 流式中断：${failure.message || ERR_TEXT[code] || '未知原因'}（已发 ${sent} 片、丢 ${dropped} 帧 / 共 ${frameCount} 帧）`)
      return {
        ok: false, code,
        message: `动画流中断：${failure.message || ERR_TEXT[code] || '未知原因'}（已发 ${sent} 片、丢 ${dropped} 帧 / 共 ${frameCount} 帧）`,
        frames: frameCount, sent, dropped,
      }
    }
    if (!stop.ok) {
      return { ...stop, message: '0x3B STOP: ' + (stop.message || ERR_TEXT[stop.code] || 'unknown'),
        frames: frameCount, sent, dropped, fps: fpsSafe, frameBytes }
    }
    this.log.info?.(`[aquafish][anim] 流式播完：${frameCount} 帧全部发出（sent=${sent} dropped=${dropped} fps=${fpsSafe}），已发 0x3B STOP`)
    return { ok: true, frames: frameCount, sent, dropped, fps: fpsSafe, frameBytes }
  }

  /** 0x3B ANIM_STOP（mode 0=停帧 1=清动画区回底色；固件幂等）。 */
  async stopStream(mode = 1) {
    if (!this.link?.isOnline && this.link?.state !== 'silent') {
      return { ok: false, offline: true, message: '机器鱼没连上' }
    }
    return this.link.request(CMD.ANIM_STOP, u8(mode), { retries: 0 })
  }

  /** 0x3A ANIM_PLAY：播设备本地已预传的段。 */
  async playLocal(animId, loopOverride = 0) {
    const cap = this.capabilities()
    if (cap.known && !cap.anim) return { ok: false, code: ERR.ERR_UNSUPPORTED, message: cap.why }
    return this.link.request(CMD.ANIM_PLAY, concat(u16(Number(animId) || 0), u8(loopOverride ? 1 : 0)))
  }

  /** R60：探测设备是否支持删除动画上传副本，不修改设备状态。 */
  async probeDelete() {
    const cap = this.capabilities()
    if (cap.known && !cap.anim) return { ok: false, supported: false, code: ERR.ERR_UNSUPPORTED, message: cap.why }
    const r = await this.link.request(CMD.ANIM_DELETE, Buffer.alloc(0), { retries: 0 })
    if (!r.ok) return { ok: true, supported: false, code: r.code, message: r.message || ERR_TEXT[r.code] || '设备不支持动画删除' }
    const raw = r.data || r.payload || Buffer.alloc(0)
    const p = raw.length > 0 && raw[0] === 0 ? raw.subarray(1) : raw
    if (p.length !== ANIM_DELETE_PROBE.length || !p.equals(ANIM_DELETE_PROBE)) {
      return { ok: true, supported: false, message: '设备删除能力回执不匹配，已禁用删除操作' }
    }
    return { ok: true, supported: true, version: 1 }
  }

  /** R60：删除设备上的上传副本，内嵌素材由固件拒绝。 */
  async deleteRemote(animId) {
    const id = Number(animId)
    if (!Number.isInteger(id) || id < 0 || id > 0xffff) return { ok: false, message: `anim_id 非法：${animId}` }
    if (this.deleting) return { ok: false, code: ERR.ERR_BUSY, message: '已有删除会话在进行', busy: true }
    if (this.uploading) return { ok: false, code: ERR.ERR_BUSY, message: '上传会话进行中，暂不能删除', busy: true }
    this.deleting = true
    try {
      const generation = this.link.connectionGeneration
      const probe = await this.probeDelete()
      if (generation !== this.link.connectionGeneration) return { ok: false, offline: true, message: '设备已切换' }
      if (!probe.supported) return { ok: false, supported: false, code: probe.code, message: probe.message || '设备固件不支持删除动画' }
      const r = await this.link.request(CMD.ANIM_DELETE, u16(id), { retries: 0 })
      if (r.code === ERR.ERR_BUSY) {
        return {
          ok: false, supported: true, code: r.code, error: r.error || ERR_TEXT[r.code] || '',
          message: '设备忙，素材可能在播或正在上传。请先切换待机素材，等待当前播放结束后再删除。',
        }
      }
      if (!r.ok) {
        return {
          ok: false, supported: true, code: r.code,
          offline: r.offline === true || undefined,
          timeout: r.timeout === true || undefined,
          error: r.error || ERR_TEXT[r.code] || '',
          message: r.message || ERR_TEXT[r.code] || '删除动画失败',
        }
      }
      return { ok: true, supported: true, animId: id }
    } finally {
      this.deleting = false
    }
  }

  // ---------- 预传（离线兜底） ----------

  /**
   * 上传一份 AFP1 整包到设备（0x3C/0x3D/0x3E）。
   * 语义与流式相反：**必须完整**——每片走 §5.2 通用重传（300ms × 最多 3 次，串行 await）。
   * @param {Buffer} pack
   * @param {{animId:number, version?:number, pool?:number, onProgress?:(o:object)=>void}} o
   */
  async upload(pack, o = {}) {
    const v = verifyAfp1(pack)
    if (!v.ok) return { ok: false, message: `AFP1 包不合法：${v.message}` }
    const animId = Number(o.animId)
    if (!Number.isFinite(animId) || animId <= 0 || animId > 0xffff) return { ok: false, message: `anim_id 非法：${o.animId}` }
    if (pack.length > PACK_MAX_BYTES) return { ok: false, message: `单段 ${(pack.length / 1024).toFixed(0)}KB 超过上限 2MB` }
    const cap = this.capabilities()
    if (cap.known && !cap.anim) return { ok: false, code: ERR.ERR_UNSUPPORTED, message: cap.why }
    if (this.uploading) return { ok: false, code: ERR.ERR_BUSY, message: '已有上传会话在进行' }

    const version = Number(o.version) || 1
    const pool = Number(o.pool) || 0
    // R64：PC 不再做 idle 子集 ≤4 段的本地预检（那是人为限制）；配额是否够由设备按固件真实配额回 ERR_NOMEM。
    const crc = v.header.packCrc32 >>> 0
    const generation = this.link.connectionGeneration
    const changed = () => generation !== this.link.connectionGeneration
    const disconnected = { ok: false, offline: true, message: '上传时连接已改变，请重新查询' }
    this.uploading = true
    try {
      const begin = await this.link.request(
        CMD.ANIM_UPLOAD_BEGIN,
        concat(u16(animId), u16(version), u32(pack.length), u32(crc), u8(pool)),
        { retries: 0 },
      )
      if (changed()) return disconnected
      // BEGIN 无事务号，超时不能判定暂存归属。禁止重放或取消其他上传。
      if (begin.timeout) return { ok: false, timeout: true, message: '上传开始未获确认，请重连后查询再试' }
      if (!begin.ok) {
        const extra = begin.code === ERR.ERR_NOMEM ? '（设备动画配额不足，可先 LRU 逐出或缩减子集）'
          : begin.code === ERR.ERR_BUSY ? '（设备正在播放/录音/流式）' : ''
        return { ok: false, code: begin.code, message: `上传开始被拒：${begin.message || ERR_TEXT[begin.code] || ''}${extra}` }
      }
      let off = 0
      while (off < pack.length) {
        const body = pack.subarray(off, Math.min(off + UPLOAD_SLICE_MAX, pack.length))
        // 幂等写：offset 让乱序/重复都无害；这里串行 await + 默认 300ms×3 重传，保证不漏片
        const r = await this.link.request(CMD.ANIM_UPLOAD_DATA, concat(u32(off), body), { retries: UPLOAD_RETRIES })
        if (changed()) return disconnected
        if (!r.ok) {
          // 失败必须显式中止，别把半截包留在设备暂存区
          await this.link.request(CMD.ANIM_UPLOAD_END, concat(u16(animId), u8(0)), { retries: 0 }).catch(() => {})
          return { ok: false, code: r.code, message: `上传中断于 ${off}/${pack.length} B：${r.message || ERR_TEXT[r.code] || ''}` }
        }
        off += body.length
        o.onProgress?.({ sent: off, total: pack.length })
      }
      if (changed()) return disconnected
      const end = await this.link.request(CMD.ANIM_UPLOAD_END, concat(u16(animId), u8(1)), { retries: 0 })
      if (changed()) return disconnected
      if (end.timeout) return { ok: false, commitUnknown: true, message: '提交未获确认，需要回读设备清单' }
      if (!end.ok) {
        return { ok: false, code: end.code, message: `提交失败：${end.message || ERR_TEXT[end.code] || ''}（设备已丢弃暂存）` }
      }
      return { ok: true, animId, version, pool, bytes: pack.length, crc }
    } finally {
      this.uploading = false
    }
  }

  /** 0x3F QUERY → [{animId, version, totalBytes, crc32, pool}]（重连对账唯一依据）。 */
  async query() {
    const r = await this.link.request(CMD.ANIM_QUERY)
    if (!r.ok) return { ok: false, code: r.code, message: r.message || ERR_TEXT[r.code] || '查询失败' }
    // 成功应答的 r.payload 首字节是 0x00 前缀（§5.2 R22），真实数据在 r.data；
    // 直接读 r.payload 会让 p[0] 恒为 0 → n=0 → 永远查不到已装的段。
    const p = r.data || r.payload || Buffer.alloc(0)
    if (!p.length || p[0] > 8 || p.length !== 1 + p[0] * 13) return { ok: false, message: '设备动画清单长度异常' }
    const n = readU8(p, 0)
    const items = []
    for (let i = 0; i < n; i++) {
      const base = 1 + i * 13 // u16 id + u16 ver + u32 total + u32 crc + u8 pool = 13 B
      if (items.some((it) => it.animId === readU16(p, base))) return { ok: false, message: '设备动画清单编号重复' }
      items.push({
        animId: readU16(p, base),
        version: readU16(p, base + 2),
        totalBytes: readU32(p, base + 4),
        crc32: readU32(p, base + 8),
        pool: readU8(p, base + 12),
      })
    }
    return { ok: true, items }
  }

  /**
   * 对账：期望子集 vs 设备已有 → 返回缺失/版本旧/CRC 不符的清单（上层后台静默重传）。
   * @param {Array<{animId:number,version:number,crc32:number,size:number,pool:number}>} expected
   */
  async reconcile(expected = [], queryResult) {
    const q = queryResult || await this.query()
    if (!q.ok) return { ok: false, message: q.message, missing: [], stale: [] }
    const have = new Map(q.items.map((it) => [it.animId, it]))
    const missing = []
    const stale = []
    for (const want of expected) {
      const got = have.get(Number(want.animId))
      if (!got) missing.push(want)
      else if (Number(got.version) !== Number(want.version) || (got.crc32 >>> 0) !== (Number(want.crc32) >>> 0)) stale.push(want)
    }
    return { ok: true, missing, stale, have: q.items, quotaBytes: POOL_QUOTA_BYTES }
  }

  /** 设备上已占用的动画配额（按 QUERY 回报的 total_bytes 求和）。 */
  static usedBytes(items = []) {
    return items.reduce((a, it) => a + (Number(it.totalBytes) || 0), 0)
  }
}
