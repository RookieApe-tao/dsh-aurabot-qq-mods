// 串口传输层（轨 A）：serialport 打开 USB-TTL → 字节流 → AA 55 分帧 → 'frame' 事件。
// 统一接口（定稿 ARCHITECTURE.md §12.3 / INTEGRATION.md §14.1 M2）：
//   open() / send(frame) / on('frame'|'error'|'close') / close()
// 说明：SEQ / ACK / 重传 / 心跳在 lib/serial.mjs 的 FishLink（链路层，与物理层无关），这里只管字节。

import {
  FrameParser, HEADER_LEN, ACK_TIMEOUT_MS, HEARTBEAT_MS,
} from '../protocol.mjs'

/** 时序（M10）：串口 心跳 200 ms、ACK 300 ms、重连用面板配置的固定间隔。 */
export const TIMING = {
  heartbeatMs: HEARTBEAT_MS,
  ackTimeoutMs: ACK_TIMEOUT_MS,
  reconnectDelay: (attempt, cfg) => Math.max(1000, Number(cfg?.reconnectMs) || 5000),
}

export class SerialTransport {
  constructor(cfg = {}) {
    this.kind = 'serial'
    this.timing = TIMING
    this.path = String(cfg.serialPort || cfg.port || '').trim()
    this.baudRate = Number(cfg.baudRate) || 921600
    this.parser = new FrameParser()
    this.port = null
    this.handlers = { frame: [], error: [], close: [] }
    this.bytesRx = 0
    this.bytesTx = 0
    this.closed = false
  }

  get label() { return `${this.path} @ ${this.baudRate}` }

  /** 打开串口；失败抛错（由 FishLink 接住降级成 offline）。 */
  async open() {
    let SerialPort
    try {
      ({ SerialPort } = await import('serialport'))
    } catch (error) {
      throw new Error(`serialport 没装好（在模块目录里 npm install serialport@13）：${error.message}`)
    }
    this.port = new SerialPort({
      path: this.path, baudRate: this.baudRate, autoOpen: false, dataBits: 8, stopBits: 1, parity: 'none',
    })
    await new Promise((resolve, reject) => {
      this.port.open((error) => (error ? reject(error) : resolve()))
    })
    this.parser.reset()
    this.port.on('data', (chunk) => this._onData(chunk))
    this.port.on('error', (error) => this._emit('error', error))
    this.port.on('close', () => this._emit('close', '串口被关闭'))
    return this
  }

  on(event, fn) {
    const list = this.handlers[event]
    if (!list) throw new Error(`未知事件 ${event}`)
    list.push(fn)
    return this
  }

  /** 写一整帧（已组好的 AUFISH 帧）。 */
  async send(frame) {
    if (!this.port) throw new Error('串口没开')
    await new Promise((resolve, reject) => {
      this.port.write(frame, (error) => (error ? reject(error) : resolve()))
      // 写完不等 drain：921600 下一帧 512B 才 6.5ms，排队交给驱动
    })
    this.bytesTx += frame.length
  }

  async close() {
    const port = this.port
    this.port = null
    if (!port) return
    try { await new Promise((resolve) => port.close(() => resolve())) } catch (error) { /* 已关 */ }
  }

  stats() { return { bytesRx: this.bytesRx, bytesTx: this.bytesTx, parser: { ...this.parser.stats } } }

  _onData(chunk) {
    if (!chunk || !chunk.length) return
    this.bytesRx += chunk.length
    let frames
    try { frames = this.parser.push(chunk) } catch (error) {
      this._emit('error', error)
      return
    }
    for (const f of frames) this._emit('frame', f)
  }

  _emit(event, arg) {
    for (const fn of this.handlers[event] || []) {
      try { fn(arg) } catch (error) { /* 单个订阅者出错不影响其它 */ }
    }
  }
}

/** 便于兼容旧引用：直接建一个串口传输层。 */
export const openSerialTransport = async (path, baudRate) => new SerialTransport({ serialPort: path, baudRate }).open()

export { HEADER_LEN }
