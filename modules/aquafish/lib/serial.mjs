// 链路层（原串口链路，现与物理层无关）：SEQ → ACK/重传 → 心跳 → 断线重连 → 板型识别
// 设计要点：
//   * 传输层（serial / ws）由 lib/transport/index.mjs 的 createTransport 按配置装配；
//     本文件只依赖统一接口 open/send/on('frame'|'error'|'close')/close + timing。
//   * 依赖用动态 import，装不上 / 打不开链路都只降级成 offline，绝不抛出把模块带崩。
//   * 一条请求同一时刻只有一个在途（帧头 1 字节 SEQ，串行化最省事也最不容易错乱）；
//     ACK 超时与心跳周期取传输层的 timing（串口 200/300 ms，WS 1000/1000 ms —— M10）。
//   * 上行 0xA0–0xA6 是设备自发帧专用段（R22 之后不再兼作应答码）：0xA5 音频 / 0xA6 电平 / 其余事件，
//     直接分发，不需要"应答还是自发帧"的判别；应答只认 CMD∈{0x7E,0x7F} 且 SEQ 与挂起请求一致。
//   * 连上后自动 GET_VERSION 缓存板型（M6）；板型解析一律走 lib/board.mjs，本文件不写板型分支。

import {
  FrameParser, encodeFrame, isReplyTo, isReplyCmd, ACK_TIMEOUT_MS, MAX_RETRIES, HEARTBEAT_MS,
  CMD, EVT, TEXT_WHO, cmdName, parseReply, u8, u16, i16,
} from './protocol.mjs'
import { createTransport } from './transport/index.mjs'
import { parseVersion, describeBoard } from './board.mjs'

export const STATE = {
  OFFLINE: 'offline',     // 没打开过 / 打开失败 / 已断开
  CONNECTING: 'connecting',
  ONLINE: 'online',       // 链路开着且最近有心跳应答
  SILENT: 'silent',       // 链路开着但设备不应答
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 把传输层统一成「事件订阅」形态。
 * 新接口用 on('frame'|'error'|'close')；老式注入的假传输层（onData/onError/onClose）也兼容，
 * 这样 test/offline.test.mjs 这类注入式测试不用改。
 */
function subscribe(t, { onFrame, onError, onClose, onData }) {
  if (typeof t.on === 'function') {
    t.on('frame', onFrame)
    t.on('error', onError)
    t.on('close', onClose)
    return
  }
  // 老式假传输层喂的是【原始字节】，必须过本层的分帧器，不能直接当帧用
  if (onData) t.onData?.(onData)
  t.onError?.(onError)
  t.onClose?.(onClose)
}

/**
 * 机器鱼链路。
 * getConfig() 每次读最新设置（面板改端口/地址不用重载模块）。
 * openTransport 可替换（测试注入假传输层用；生产走 createTransport）。
 */
export class FishLink {
  constructor({ log = console, getConfig = () => ({}), onEvent = null, onAudio = null, onLevel = null, openTransport = null } = {}) {
    this.log = log
    this.getConfig = getConfig
    // 注入的 openTransport 优先；不注入就按配置走工厂（serial / ws）
    this._injectTransport = openTransport
    this.onEvent = onEvent
    this.onAudio = onAudio
    this.onLevel = onLevel
    // R56：状态边沿回调（online/offline/…），自动对账预传用
    this.onStateChange = null

    this.state = STATE.OFFLINE
    this.reason = '还没连上机器鱼'
    this.transport = null
    this.parser = new FrameParser()

    this.seq = 0
    this.pending = null          // { seq, cmd, resolve, reject, timer, tries }
    // R26 流式多挂起（§5.2 例外，仅 0x22）：seq → { cmd, seq, timer, resolve }。
    // 与上面的单个 pending 并存、互不影响：普通命令仍串行出队，音频流走 streamSend 直发。
    this.pendingBySeq = new Map()
    this.lastStreamAckAt = 0    // 最近一次流式 ACK 的时刻（诊断用）
    this.queue = Promise.resolve()
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.reconnectAttempt = 0
    this.heartbeatSentAt = 0
    this.lastRxAt = 0
    this.lastPingAt = 0
    this.pongAt = 0
    this.failures = 0            // 连续请求失败次数（>3 视为链路断开）
    this.bytesRx = 0
    this.bytesTx = 0
    this.disposed = false
    this.disposePromise = null
    this.opening = null
    this.closing = null
    this.connectionGeneration = 0
    this.version = null
    this.board = null            // describeBoard() 的结果：板型 + 能力表（唯一缓存点）

    // 时序默认值（串口）；连上后按 transport.timing 覆盖（M10）
    this.heartbeatMs = HEARTBEAT_MS
    this.ackTimeoutMs = ACK_TIMEOUT_MS
  }

  // ---------- 连接管理 ----------

  get isOnline() { return this.state === STATE.ONLINE }

  /** 配置归一：传输方式 + 各自的连接参数。 */
  config() {
    const s = this.getConfig() || {}
    const transport = String(s.transport || 'serial').trim().toLowerCase()
    const autoConnect = s.autoConnect !== false
    const reconnectMs = Math.max(1000, Number(s.reconnectMs) || 5000)
    if (transport === 'ws' || transport === 'websocket') {
      return {
        transport: 'ws',
        wsUrl: String(s.wsUrl || '').trim(),
        deviceId: String(s.deviceId || '').trim(),
        deviceToken: String(s.deviceToken || '').trim(),
        autoConnect,
        reconnectMs,
      }
    }
    if (transport === 'tcp') {
      // M4 后置：原样保留，交给 createTransport 抛「本期未实现」，禁止静默退回串口。
      return { transport: 'tcp', autoConnect, reconnectMs }
    }
    return {
      transport: 'serial',
      port: String(s.serialPort || '').trim(),
      baudRate: Number(s.baudRate) || 921600,
      autoConnect,
      reconnectMs,
    }
  }

  /** 连接参数是否齐（决定是「去连」还是「直接离线并给原因」）。 */
  _missingParam(cfg) {
    if (cfg.transport === 'ws') {
      if (!cfg.wsUrl) return '没有配置 WebSocket 地址（面板「桌面机器鱼」里填哑管道中转站地址，wss://…/aufish/v1，中转站由官方提供）'
      if (!cfg.deviceId) return '没有配置设备 ID（deviceId，填板子 MAC 后 6 位，例如 A1B2C3）'
      return ''
    }
    if (cfg.transport === 'tcp') return 'TCP 直连本期未实现（面板「桌面机器鱼」里改回 serial 或 ws）'
    if (!cfg.port) return '没有配置串口名（面板「桌面机器鱼」里填 COM 口，例如 COM5）'
    return ''
  }

  /** 打开链路；失败只记录原因并保持 offline。 */
  connect() {
    if (this.disposed) return Promise.resolve({ ok: false, message: '模块已停止' })
    if (!this.opening) this.opening = this._connect().finally(() => { this.opening = null })
    return this.opening
  }

  async _connect() {
    const generation = this.connectionGeneration
    if (this.closing) await this.closing
    if (generation !== this.connectionGeneration || this.disposed) return { ok: false, message: '模块已停止' }
    if (this.state === STATE.ONLINE) return { ok: true, message: '已经连上了' }
    const cfg = this.config()
    const missing = this._missingParam(cfg)
    if (missing) {
      this._setState(STATE.OFFLINE, missing)
      return { ok: false, message: this.reason }
    }
    this._setState(STATE.CONNECTING, `正在连接（${cfg.transport === 'ws' ? cfg.wsUrl : `${cfg.port} @ ${cfg.baudRate}`}）`)
    let transport
    try {
      transport = this._injectTransport
        ? await this._injectTransport(cfg.port, cfg.baudRate, cfg)
        : await createTransport(cfg).open()
    } catch (error) {
      if (generation !== this.connectionGeneration) return { ok: false, offline: true }
      const target = cfg.transport === 'ws' ? `WebSocket ${cfg.wsUrl}` : `串口 ${cfg.port}`
      this._setState(STATE.OFFLINE, `打不开${target}：${error.message}`)
      this.log.warn?.(`[aquafish] ${this.reason}`)
      this._scheduleReconnect()
      return { ok: false, message: this.reason }
    }
    if (generation !== this.connectionGeneration) {
      try { await transport.close() } catch {}
      return { ok: false, offline: true }
    }
    this.transport = transport
    this._applyTiming(this.transport)
    let nextFrameWarning = 0
    subscribe(transport, {
      onFrame: (frame) => { if (this.transport === transport) this._onFrame(frame) },
      onData: (chunk) => { if (this.transport === transport) this._onData(chunk) },
      onError: (error) => {
        if (this.transport !== transport) return
        // A discarded message neither proves liveness nor completes an ACK.
        // Sustained loss still trips the normal request/heartbeat timeout path.
        if (transport.kind === 'ws' && error.code === 'AUFISH_WS_BAD_MESSAGE') {
          if (Date.now() >= nextFrameWarning) {
            this.log.warn?.('[aquafish] ' + error.message)
            nextFrameWarning = Date.now() + 5000
          }
          return
        }
        this.log.warn?.(`[aquafish] 链路出错：${error.message}`)
        this._drop(`链路出错：${error.message}`)
      },
      onClose: (why) => this.transport === transport && this._drop(why || '链路被关闭'),
    })

    this.parser.reset()
    this.failures = 0
    this.pongAt = 0
    this.reconnectAttempt = 0
    this._setState(STATE.ONLINE, `已连接 ${this.transport.label || ''}`.trim())
    this.log.info?.(`[aquafish] ${this.reason}`)
    this._startHeartbeat()
    // 立刻打个招呼，确认设备在不在
    const ping = await this.ping()
    if (!ping.ok && this.state === STATE.ONLINE) this._setState(STATE.SILENT, '链路开着但设备没回应（固件没刷 / 波特率不对 / 线接反？）')
    // M6：连上就自动读一次版本，把板型缓存下来（工具注册据此决定）
    if (ping.ok && this.transport === transport) await this.identify()
    return { ok: true, message: this.reason }
  }

  /** M10：按传输层取时序（心跳周期 / ACK 超时）。 */
  _applyTiming(transport) {
    const timing = transport?.timing || {}
    this.heartbeatMs = Number(timing.heartbeatMs) > 0 ? Number(timing.heartbeatMs) : HEARTBEAT_MS
    this.ackTimeoutMs = Number(timing.ackTimeoutMs) > 0 ? Number(timing.ackTimeoutMs) : ACK_TIMEOUT_MS
  }

  /** 读版本并缓存板型（板型识别只在 board.mjs，不在这里判板）。 */
  async identify() {
    const generation = this.connectionGeneration
    const r = await this.getVersion()
    if (generation !== this.connectionGeneration || !this.isOnline) return null
    if (!r?.ok) {
      this.log.debug?.(`[aquafish] 读版本失败，板型未知：${r?.message || '无应答'}`)
      return null
    }
    const version = parseVersion(r.payload, { warn: this.log.warn?.bind(this.log) })
    this.version = version
    this.board = describeBoard(version)
    const capPart = version.caps != null
      ? `，caps=0x${Number(version.caps).toString(16).padStart(4, '0')}（以固件为准）`
      : '，无 caps 字段（能力回落静态表）'
    const tierPart = version.legacy ? '旧版 20 字节载荷已按 STM32 兼容' : `rev ${this.board.boardRev}`
    this.log.info?.(`[aquafish] 板型 ${this.board.name}（board_id=0x${Number(this.board.boardId).toString(16).padStart(2, '0')}，固件 ${version.fw}，${tierPart}${capPart}）`)
    return this.board
  }

  /** 断开并停止重连。 */
  async disconnect(reason = '已断开') {
    this.connectionGeneration += 1
    this._stopHeartbeat()
    this._clearReconnect()
    this._rejectPending(reason)
    const transport = this.transport
    this.transport = null
    this._setState(STATE.OFFLINE, reason)
    await this._closeTransport(transport)
  }

  async offline(reason = '没有配置连接参数') {
    await this.disconnect(reason)
    return { ok: false, message: reason }
  }

  dispose() {
    if (!this.disposePromise) {
      this.disposed = true
      this.disposePromise = Promise.all([this.disconnect(), this.opening]).then(() => {})
    }
    return this.disposePromise
  }

  _closeTransport(transport) {
    if (transport) {
      this.closing = Promise.resolve(this.closing).then(() => transport.close()).catch(() => {})
      const closing = this.closing
      void closing.then(() => { if (this.closing === closing) this.closing = null })
    }
    return this.closing
  }

  _rejectPending(reason) {
    this._clearStreamPending(reason)
    const pending = this.pending
    this.pending = null
    pending?.reject(reason)
  }

  async _drop(why) {
    if (this.state === STATE.OFFLINE && !this.transport) return
    const t = this.transport
    this.transport = null
    this._stopHeartbeat()
    this.connectionGeneration += 1
    this._rejectPending(why)
    this._setState(STATE.OFFLINE, why)
    await this._closeTransport(t)
    this._scheduleReconnect()
  }

  _setState(state, reason) {
    const changed = this.state !== state
    if (changed && state !== STATE.ONLINE) {
      this.board = null
      this.version = null
    }
    this.state = state
    this.reason = reason
    if (changed) {
      this.log.info?.(`[aquafish] 链路状态 → ${state}（${reason}）`)
      // R56 自动对账挂点：状态边沿通知（可选回调，构造时经 opts.onStateChange 注入；异常吞掉不伤链路）
      try { this.onStateChange?.(state, reason) } catch { /* 回调异常不影响链路状态机 */ }
    }
  }

  _scheduleReconnect() {
    if (this.disposed) return
    const cfg = this.config()
    if (!cfg.autoConnect || this._missingParam(cfg)) return
    this._clearReconnect()
    this.reconnectAttempt++
    // M10：WS 走 1,2,4,8,16,30,30… ±20% 退避；串口用面板固定间隔
    const timing = this.transport?.timing
    const delay = cfg.transport === 'ws'
      ? (timing?.reconnectDelay ? timing.reconnectDelay(this.reconnectAttempt, cfg) : Math.min(30000, 1000 * 2 ** Math.min(5, this.reconnectAttempt - 1)))
      : Math.max(1000, Number(cfg.reconnectMs) || 5000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.state === STATE.ONLINE) return
      this.connect().catch((error) => this.log.warn?.(`[aquafish] 重连失败：${error.message}`))
    }, delay)
    this.reconnectTimer.unref?.()
  }

  _clearReconnect() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
  }

  // ---------- 心跳 ----------

  _startHeartbeat() {
    this._stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.pending) return                       // 有请求在途：这拍跳过，别抢
      // R26：音频流滴灌期间不发心跳——0x22 在途时插一条 PING 会把音频帧挤在同一条链路上，
      // 且设备 ACK 要排队；流的活性由逐片 ACK / lastRxAt 保证。
      if (this.pendingBySeq.size) return
      if (this.state !== STATE.ONLINE && this.state !== STATE.SILENT) return
      const generation = this.connectionGeneration
      this.ping({ quiet: true }).then((r) => {
        if (generation !== this.connectionGeneration) return
        this.lastPingAt = Date.now()
        if (r.ok) {
          this.pongAt = Date.now()
          if (this.state === STATE.SILENT) {
            this._setState(STATE.ONLINE, '设备恢复应答')
            // The relay can outlive a reboot or firmware update. Re-read capabilities once.
            return this.identify()
          }
        } else if (this.state === STATE.ONLINE && Date.now() - this.lastRxAt > 3000) {
          this._setState(STATE.SILENT, '连续心跳无应答')
        }
      }).catch(() => {})
    }, this.heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
  }

  // ---------- 收发 ----------

  /** 兼容注入式测试直接喂字节。 */
  _onData(chunk) {
    this.bytesRx += chunk.length
    this.lastRxAt = Date.now()
    let frames
    try { frames = this.parser.push(chunk) } catch (error) {
      this.log.warn?.(`[aquafish] 解帧异常：${error.message}`)
      return
    }
    for (const f of frames) this._onFrame(f)
  }

  _onFrame(frame) {
    this.lastRxAt = Date.now()
    // 1) 应答帧（R22）：CMD 只可能是 0x7E(ACK)/0x7F(NAK)，SEQ 与挂起请求一致才认。
    //    0xA0–0xA6 不再是任何命令的应答码，所以这里不需要「应答 vs 自发帧」的判别。
    if (this.pending && isReplyTo(frame, this.pending)) {
      const p = this.pending
      this.pending = null
      clearTimeout(p.timer)
      this.failures = 0
      const reply = { frame, ...parseReply(frame) }
      try { p.onReply?.(reply) } catch { this.log.warn?.('[aquafish] reply callback failed') }
      p.resolve(reply)
      return
    }
    // 1b) 流式多挂起（R26/§5.2 例外，只有 0x22 走这里）：按 SEQ 逐个认领。
    if (isReplyCmd(frame.cmd) && this.pendingBySeq.size) {
      const p = this.pendingBySeq.get(frame.seq)
      if (p) {
        this.pendingBySeq.delete(frame.seq)
        clearTimeout(p.timer)
        this.failures = 0
        this.lastStreamAckAt = Date.now()
        p.resolve({ frame, ...parseReply(frame) })
        return
      }
    }
    // 2) 设备自发帧：0xA0–0xA6 直接按上行表解析（0xA5 音频 / 0xA6 电平 / 其余事件）
    if (frame.cmd === EVT.AUDIO_REC_DATA) {
      try { this.onAudio?.(frame.payload) } catch (error) { this.log.warn?.(`[aquafish] 音频回调出错：${error.message}`) }
      return
    }
    if (frame.cmd === EVT.AUDIO_LEVEL) {
      try { this.onLevel?.(frame.payload.length ? frame.payload[0] : 0) } catch (error) { /* 忽略 */ }
      return
    }
    if (frame.cmd >= 0xa0 && frame.cmd <= 0xaf) {
      try { this.onEvent?.(frame) } catch (error) { this.log.warn?.(`[aquafish] 事件回调出错：${error.message}`) }
      return
    }
    // 3) 收不着的应答：日志里留一条，便于排查
    this.log.debug?.(`[aquafish] 收到未对应的帧 ${cmdName(frame.cmd)} seq=${frame.seq}`)
  }

  /**
   * 发一条请求并等应答，带重传。
   * 返回 { ok, message, payload, data, code }；链路不在线直接返回离线原因。
   */
  request(cmd, payload = Buffer.alloc(0), { timeoutMs = null, retries = MAX_RETRIES, stillValid, onReply } = {}) {
    if (!this.isOnline && this.state !== STATE.SILENT) {
      return Promise.resolve({ ok: false, offline: true, message: `机器鱼没连上（${this.reason}）` })
    }
    if (!this.transport) {
      return Promise.resolve({ ok: false, offline: true, message: `机器鱼没连上（${this.reason}）` })
    }
    // 串行化：帧是一问一答，排队最稳
    const generation = this.connectionGeneration
    const run = () => stillValid && !stillValid() ? { ok: false, cancelled: true }
      : this._requestOnce(cmd, payload, timeoutMs ?? this.ackTimeoutMs, retries, generation, onReply)
    const p = this.queue.then(run, run)
    this.queue = p.then(() => {}, () => {})
    return p
  }

  async _requestOnce(cmd, payload, timeoutMs, retries, generation, onReply) {
    const offline = () => this.disposed || generation !== this.connectionGeneration || !this.transport
    const offlineResult = () => ({ ok: false, offline: true, message: this.reason })
    if (offline()) return offlineResult()
    const seq = this.seq = (this.seq + 1) & 0xff
    let frame
    try { frame = encodeFrame(cmd, seq, payload) } catch (error) {
      return { ok: false, message: error.message }
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      const wait = this._await(cmd, seq, timeoutMs, onReply)
      const result = await Promise.race([
        wait.then((reply) => ({ reply })),
        this._write(frame).then((sent) => ({ sent })),
      ])
      if (offline()) return offlineResult()
      if (result.sent && !result.sent.ok) {
        const pending = this.pending
        if (pending?.seq === seq) {
          this.pending = null
          pending.reject(result.sent.message)
        }
        this.failures++
        if (this.failures > MAX_RETRIES) this._drop('链路写入失败')
        return { ok: false, message: result.sent.message }
      }
      const reply = result.sent ? await wait : result.reply
      if (reply) {
        // R62：0x08 待机策略（写入/查询）成功 ACK 留一行 debug，便于事后对质
        if (reply.ok && cmd === CMD.ANIM_IDLE_CONFIG) this.log.debug?.(`[aquafish] ${cmdName(cmd)} 成功 ACK（LEN=${payload.length}）`)
        return reply
      }
      if (offline()) return offlineResult()
      if (attempt < retries) this.log.debug?.(`[aquafish] ${cmdName(cmd)} 无应答，第 ${attempt + 1} 次重发`)
    }
    this.failures++
    if (this.failures > MAX_RETRIES) {
      this._drop(`${cmdName(cmd)} 连续 ${MAX_RETRIES + 1} 次无应答，判定链路断开`)
      return { ok: false, message: '机器鱼没有应答，链路已断开（会自己重连）' }
    }
    return { ok: false, timeout: true, message: `${cmdName(cmd)} 超时无应答（设备在忙或不支持该命令）` }
  }

  _await(cmd, seq, timeoutMs, onReply) {
    return new Promise((resolve) => {
      // 注意：这个定时器【不能 unref】——在途请求必须撑住事件循环，否则调用方永远等不到结果。
      // 300ms / 1s 的自然寿命不影响宿主退出。
      const timer = setTimeout(() => {
        if (this.pending && this.pending.seq === seq) this.pending = null
        resolve(null)
      }, timeoutMs)
      this.pending = {
        cmd, seq, timer, onReply,
        resolve: (r) => resolve(r),
        reject: (message) => { clearTimeout(timer); resolve({ ok: false, offline: true, message }) },
      }
    })
  }

  /**
   * R26：音频流专用的「发一片、登记一个按 SEQ 认领的挂起」——不进串行队列、不重传。
   * 返回的 Promise 在收到本片 ACK/NAK 或 timeoutMs 到期后 resolve：
   *   { ok:true, ... } / { ok:false, code, ... }（NAK）/ { ok:false, timeout:true }（超时，调用方跳过该片）。
   * 为什么绕开 request()：request() 用 this.queue 串行化 + 单 pending 槽，一次只允许一个在途；
   * 滴灌要求同时持有最多 16 个（§5.2 流式例外），否则节奏会被 ACK 往返完全门控（真机实测 9.7 片/s）。
   */
  streamSend(cmd, payload = Buffer.alloc(0), timeoutMs = 1000) {
    if (!this.isOnline && this.state !== STATE.SILENT) {
      return Promise.resolve({ ok: false, offline: true, message: `机器鱼没连上（${this.reason}）` })
    }
    if (!this.transport) {
      return Promise.resolve({ ok: false, offline: true, message: `机器鱼没连上（${this.reason}）` })
    }
    const seq = this.seq = (this.seq + 1) & 0xff
    let frame
    try { frame = encodeFrame(cmd, seq, payload) } catch (error) {
      return Promise.resolve({ ok: false, message: error.message })
    }
    // 先登记挂起再写：低延迟链路上 ACK 可能在 write 的 await 期间就回来，晚登记会漏认领。
    const wait = this._awaitStream(seq, timeoutMs)
    this._write(frame).then((sent) => {
      if (sent.ok) return
      const p = this.pendingBySeq.get(seq)
      if (!p) return                      // 已超时收场
      clearTimeout(p.timer)
      this.pendingBySeq.delete(seq)
      p.resolve({ ok: false, message: sent.message })
    }, (error) => {
      const p = this.pendingBySeq.get(seq)
      if (!p) return
      clearTimeout(p.timer)
      this.pendingBySeq.delete(seq)
      p.resolve({ ok: false, message: `发送失败：${error.message}` })
    })
    return wait
  }

  /** 按 SEQ 登记一个流式挂起；超时只 resolve(null)，绝不 reject、不重发。 */
  _awaitStream(seq, timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingBySeq.get(seq)) {
          this.pendingBySeq.delete(seq)
          resolve({ ok: false, timeout: true, message: `${cmdName(CMD.AUDIO_STREAM_DATA)} 超时无应答` })
        }
      }, timeoutMs)
      timer.unref?.()
      this.pendingBySeq.set(seq, { seq, timer, resolve: (r) => resolve(r) })
    })
  }

  /** 清掉全部流式挂起（断开/掉线时调），让等待中的调用方立刻拿到失败。 */
  _clearStreamPending(why = '链路已断开') {
    if (!this.pendingBySeq.size) return
    for (const [, p] of this.pendingBySeq) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, offline: true, message: why })
    }
    this.pendingBySeq.clear()
  }

  async _write(frame) {
    if (!this.transport) return { ok: false, message: '链路没开' }
    // 统一接口是 send()；老式注入的假传输层只有 write()，这里兼容一下（与 subscribe 同理）
    const send = typeof this.transport.send === 'function'
      ? (buf) => this.transport.send(buf)
      : (typeof this.transport.write === 'function' ? (buf) => this.transport.write(buf) : null)
    if (!send) return { ok: false, message: '传输层没有 send/write 方法' }
    try {
      await send(frame)
      this.bytesTx += frame.length
      return { ok: true }
    } catch (error) {
      return { ok: false, message: `发送失败：${error.message}` }
    }
  }

  // ---------- 常用命令（给 index.mjs 直接用） ----------

  async ping({ quiet = false } = {}) {
    const r = await this.request(CMD.PING, Buffer.alloc(0), quiet ? { timeoutMs: this.ackTimeoutMs, retries: 0 } : {})
    return r
  }

  async getVersion() {
    const r = await this.request(CMD.GET_VERSION)
    return r
  }

  async getStatus() {
    const r = await this.request(CMD.GET_STATUS)
    return r
  }

  async motionPlay(macro, strength = 100, ms = 800) {
    return this.request(CMD.MOTION_PLAY, Buffer.concat([u8(macro), u8(strength), u16(ms)]))
  }

  /** R24 聊天页文本（0x30 TEXT_SHOW）：who 0=主人消息 1=AI 回复；单帧 text ≤1023B（UTF-8），
   *  长文切分由调用方用 splitDisplayText 负责并逐条 await（§5.2 单挂起请求，禁止并发灌）。 */
  async textShow(text, { who = TEXT_WHO.AI } = {}) {
    return this.request(CMD.TEXT_SHOW, Buffer.concat([u8(who), Buffer.from(String(text), 'utf8')]))
  }

  /** R24 0x31 清空聊天区（空载荷、幂等）。本期不出工具（固件页面切换自动用），预留库函数。 */
  async textClear() {
    return this.request(CMD.TEXT_CLEAR)
  }

  async motionStop() {
    return this.request(CMD.MOTION_STOP)
  }

  async servoSet(id, degX10, ms = 300) {
    return this.request(CMD.SERVO_SET, Buffer.concat([u8(id), i16(degX10), u16(ms)]))
  }

  async audioStop() {
    return this.request(CMD.AUDIO_STOP)
  }

  async audioSetVol(vol) {
    return this.request(CMD.AUDIO_SET_VOL, u8(Math.max(0, Math.min(100, vol))))
  }

  stats() {
    const cfg = this.config()
    return {
      state: this.state,
      reason: this.reason,
      transport: cfg.transport,
      port: this.transport?.path || (cfg.transport === 'ws' ? cfg.wsUrl : cfg.port) || '',
      baudRate: this.transport?.baudRate || (cfg.transport === 'serial' ? cfg.baudRate : 0),
      heartbeatMs: this.heartbeatMs,
      ackTimeoutMs: this.ackTimeoutMs,
      bytesRx: this.bytesRx,
      bytesTx: this.bytesTx,
      lastRxAt: this.lastRxAt,
      lastPongAt: this.pongAt,
      parser: { ...(this.transport?.kind === 'ws' ? this.transport.stats?.().parser : null) || this.parser.stats },
      // 与 index.mjs 的 fish_version 返回同口径（能力位 + 是否有屏），业务层不必再自己拼
      board: this.board
        ? {
          boardId: this.board.boardId,
          boardRev: this.board.boardRev,
          name: this.board.name,
          track: this.board.track,
          link: this.board.link,
          hasDisplay: this.board.hasDisplay,
          hasCamera: this.board.hasCamera,
          caps: this.version?.caps ?? null,
          capsSource: this.version?.capsSource ?? 'static',
          legacy: this.board.legacy,
        }
        : null,
    }
  }
}

export { sleep }
