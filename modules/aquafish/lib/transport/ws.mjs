// WebSocket 传输层（轨 B：ESP32-S3 经用户服务器「哑管道」中间层）
// 依据：ARCHITECTURE.md §12.6（网络协议定案）/ AURABOT-INTEGRATION.md §14.1 M3
//
// 关键口径（不可自行改动）：
//   * 地址：wss://<host>/aufish/v1?role=pc&id=<deviceId>
//   * 鉴权：Authorization: Bearer <deviceToken>；子协议 Sec-WebSocket-Protocol: aufish.v1
//   * 【一条 WS binary message = 一个完整 AUFISH 帧】——不粘包、不跨消息分片，故这里【不做流式分帧】，
//     但仍复用 protocol.mjs 的 FrameParser 解析（codec 单一真源，不另写一份解帧逻辑）。
//   * 保活：WS 控制层 ping 20 s，连续 2 次无 pong 判链路断（§12.6.2）
//   * 应用层 PING 心跳 1 s、ACK 超时 1 s（比串口的 200/300 ms 宽，见 §12.6.2）
//
// 只搬字节，不含 SEQ / ACK / 重传 / 心跳 —— 那些在 lib/serial.mjs 的 FishLink（链路层，与物理层无关）。

import { FrameParser, HEADER_LEN, MAX_PAYLOAD, SOF0, SOF1, PROTO_VER } from '../protocol.mjs'

/** 时序（M10）：WS 心跳 1 s、ACK 1 s；重连退避 1,2,4,8,16,30,30…（带 ±20% 抖动）。 */
export const TIMING = {
  heartbeatMs: 1000,
  ackTimeoutMs: 1000,
  reconnectDelay: (attempt, cfg) => {
    const base = [1000, 2000, 4000, 8000, 16000, 30000]
    const ms = base[Math.min(Math.max(0, attempt - 1), base.length - 1)]
    const jitter = 1 + (Math.random() * 0.4 - 0.2)      // ±20%
    const value = Math.round(ms * jitter)
    return Number.isFinite(value) && value > 0 ? Math.max(1000, value) : 1000
  },
}

/** 把用户填的 URL 规整成定稿形状（补路径、补 role/id、保留其它查询参数）。 */
export function normalizeWsUrl(raw, deviceId = '') {
  const text = String(raw || '').trim()
  if (!text) throw new Error('没有配置 WebSocket 地址（面板里填哑管道中转站地址，wss://…/aufish/v1，中转站由官方提供）')
  let url
  try { url = new URL(text) } catch (error) { throw new Error(`WebSocket 地址不是合法 URL：${text}`) }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error(`WebSocket 地址必须以 ws:// 或 wss:// 开头：${text}`)
  // 只给了域名（或根路径）时补上定稿路径
  if (!url.pathname || url.pathname === '/') url.pathname = '/aufish/v1'
  url.searchParams.set('role', 'pc')
  const id = String(deviceId || '').trim()
  if (id) url.searchParams.set('id', id)
  return url.toString()
}

export class WsTransport {
  constructor(cfg = {}) {
    this.kind = 'ws'
    this.timing = TIMING
    this.rawUrl = String(cfg.wsUrl || cfg.url || '').trim()
    this.deviceId = String(cfg.deviceId || '').trim()
    this.deviceToken = String(cfg.deviceToken || '').trim()
    this.url = ''
    this.parser = new FrameParser()
    this.parser.stats.discarded = 0
    this.socket = null
    this.connected = false
    this.handlers = { frame: [], error: [], close: [] }
    this.bytesRx = 0
    this.bytesTx = 0
    this.pingTimer = null
    this.missedPongs = 0
  }

  get label() { return this.url || this.rawUrl || '(未配置 WS 地址)' }
  /** 兼容 link 层 stats 里的 port 字段读取。 */
  get path() { return this.label }

  /** 建立连接；失败抛错（由 FishLink 接住降级成 offline）。 */
  async open() {
    if (!this.rawUrl) throw new Error('没有配置 WebSocket 地址（面板「桌面机器鱼」里填哑管道中转站地址，wss://…/aufish/v1，中转站由官方提供）')
    if (!this.deviceId) throw new Error('没有配置设备 ID（deviceId，填板子 MAC 后 6 位，例如 A1B2C3）')

    this.url = normalizeWsUrl(this.rawUrl, this.deviceId)
    let WebSocket
    try {
      ({ WebSocket } = await import('ws'))
    } catch (error) {
      throw new Error(`ws 没装好（在模块目录里 npm install ws）：${error.message}`)
    }

    const headers = {}
    if (this.deviceToken) headers.Authorization = `Bearer ${this.deviceToken}`

    const socket = new WebSocket(this.url, ['aufish.v1'], { headers, handshakeTimeout: 10000 })
    this.socket = socket
    // R27：关掉 Nagle —— 音频流每帧 517 B、16 ms 一片，攒包会把滴灌节奏拖成锯齿；
    // 只作用于 PC 自己这条到 relay 的连接（relay 腿由 deployer 另行处理）。
    socket.on('open', () => {
      try { socket._socket?.setNoDelay?.(true) } catch { /* 不可用时忽略：只是少一层优化 */ }
    })

    await new Promise((resolve, reject) => {
      const cleanup = () => {
        socket.removeListener('open', ok)
        socket.removeListener('error', fail)
        socket.removeListener('unexpected-response', onBad)
      }
      const ok = () => { cleanup(); resolve() }
      const fail = (error) => { cleanup(); reject(error) }
      const onBad = (_req, res) => {
        const why = res?.statusCode === 401 || res?.statusCode === 403
          ? `鉴权失败（HTTP ${res.statusCode}）：检查 deviceToken 是否正确`
          : `服务器拒绝握手（HTTP ${res?.statusCode ?? '?'}）`
        cleanup()
        reject(new Error(why))
      }
      socket.once('open', ok)
      socket.once('error', fail)
      socket.once('unexpected-response', onBad)
    }).catch((error) => {
      // 握手中止时 terminate() 会再 emit 一次 'error'（ws 的行为）；没有监听器就会变成 unhandled error
      // 把模块带崩，所以先挂一个空监听再收尾。
      try {
        socket.on('error', () => {})
        socket.terminate()
      } catch (e) { /* 已经不在 */ }
      this.socket = null
      throw error
    })

    this.connected = true
    this.parser.reset()
    this.missedPongs = 0

    socket.on('message', (data, isBinary) => this._onMessage(data, isBinary))
    socket.on('error', (error) => this._emit('error', error))
    socket.on('pong', () => { this.missedPongs = 0 })
    socket.on('close', (code, reasonBuf) => {
      const why = `WS 已断开（code ${code}${reasonBuf?.length ? `：${reasonBuf.toString()}` : ''}）`
      this._stopKeepalive()
      this.connected = false
      this.socket = null
      this._emit('close', why)
    })

    this._startKeepalive()
    return this
  }

  on(event, fn) {
    const list = this.handlers[event]
    if (!list) throw new Error(`未知事件 ${event}`)
    list.push(fn)
    return this
  }

  /** 发一整帧（已组好的 AUFISH 帧）——一条 message 一帧。 */
  async send(frame) {
    const socket = this.socket
    if (!this.connected || !socket || socket.readyState !== 1 /* OPEN */) throw new Error('WS 没连上')
    const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame)
    await new Promise((resolve, reject) => {
      socket.send(buf, { binary: true }, (error) => (error ? reject(error) : resolve()))
    })
    this.bytesTx += buf.length
  }

  async close() {
    this._stopKeepalive()
    const socket = this.socket
    this.socket = null
    this.connected = false
    if (!socket) return
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { socket.terminate() } catch (e) {} resolve() }, 1500)
      timer.unref?.()
      socket.once('close', () => { clearTimeout(timer); resolve() })
      try { socket.close(1000, 'pc closing') } catch (error) {
        clearTimeout(timer)
        try { socket.terminate() } catch (e) {}
        resolve()
      }
    })
  }

  stats() {
    return {
      bytesRx: this.bytesRx,
      bytesTx: this.bytesTx,
      parser: { ...this.parser.stats },
      wsState: this.socket?.readyState ?? -1,
    }
  }

  // ---------- 内部 ----------

  _startKeepalive() {
    this._stopKeepalive()
    // §12.6.2：WS 控制层 ping 每 20 s，连续 2 次无 pong 判链路断
    this.pingTimer = setInterval(() => {
      const socket = this.socket
      if (!socket || socket.readyState !== 1) return
      this.missedPongs++
      if (this.missedPongs >= 2) {
        this._emit('close', 'WS 连续 2 次无 pong，判定链路断开')
        try { socket.terminate() } catch (error) { /* 已经断了 */ }
        return
      }
      try { socket.ping() } catch (error) { /* socket 刚断，等 close 事件 */ }
    }, 20000)
    this.pingTimer.unref?.()
  }

  _stopKeepalive() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null }
  }

  /** 一条 WS 消息必须【恰好】是一帧；多余/残缺都算协议违例（§12.6.2）。 */
  _onMessage(data, isBinary) {
    if (!isBinary) return              // 文本帧不是数据通道
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    this.bytesRx += buf.length
    // WS messages have boundaries. Never feed leftovers or a resynchronized
    // inner frame (possibly an ACK inside corrupt PCM) into the link.
    const overhead = HEADER_LEN + 2
    const stats = this.parser.stats
    const discard = why => {
      stats.discarded++
      const err = new Error(`WS ${why}，已丢弃（${buf.length} B，累计 ${stats.discarded}）`)
      err.code = 'AUFISH_WS_BAD_MESSAGE'
      this._emit('error', err)
    }
    if (buf.length < overhead) return discard('过短消息')
    if (buf[0] !== SOF0 || buf[1] !== SOF1 || buf[2] !== PROTO_VER) return discard('帧头或版本错误')
    const len = buf.readUInt16LE(5)
    if (len > MAX_PAYLOAD || len + overhead !== buf.length) {
      return discard(`长度不匹配（声明载荷 ${len} B，禁止拼帧）`)
    }
    const errors = stats.crcErrors
    let frames
    try { frames = this.parser.push(buf) }
    finally { this.parser.reset() }
    if (stats.crcErrors !== errors || frames.length !== 1) return discard('CRC 校验失败')
    this._emit('frame', frames[0])
  }

  _emit(event, arg) {
    for (const fn of this.handlers[event] || []) {
      try { fn(arg) } catch (error) { /* 单个订阅者出错不影响其它 */ }
    }
  }
}

/** 便于直接建一个 WS 传输层。 */
export const openWsTransport = async (cfg) => new WsTransport(cfg).open()
