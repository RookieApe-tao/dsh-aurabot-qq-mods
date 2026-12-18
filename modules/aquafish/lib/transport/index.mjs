// 传输层工厂（ARCHITECTURE.md §12.3 / AURABOT-INTEGRATION.md §14.1 M1）
//
// 统一接口（三个实现必须一字不差）：
//   open() → this        建立链路，失败抛错（由 FishLink 接住降级 offline）
//   send(frame)          发一整帧（已组好的 AUFISH 帧）
//   on('frame'|'error'|'close', fn)
//   close()
//   timing { heartbeatMs, ackTimeoutMs, reconnectDelay(attempt, cfg) }   ← M10 按传输层区分时序
//
// 目前两个实现：
//   'serial' → SerialTransport   轨 A，STM32F407 + USB-TTL（默认）
//   'ws'     → WsTransport       轨 B，ESP32-S3 经用户服务器「哑管道」中间层
//   'tcp'    → 本期不实现（M4 后置），仅保留工厂分支与明确的报错文案

import { SerialTransport } from './serial.mjs'
import { WsTransport } from './ws.mjs'

export const TRANSPORT_KINDS = ['serial', 'ws']

/**
 * 按配置建一个传输层实例（【不】自动 open，由调用方决定何时连）。
 * cfg.transport 缺省 'serial'；cfg 里其余字段直接透传给具体实现。
 */
export function createTransport(cfg = {}) {
  const kind = String(cfg.transport || 'serial').trim().toLowerCase()
  switch (kind) {
    case 'serial':
    case 'serialport':
    case '':
      return new SerialTransport(cfg)
    case 'ws':
    case 'websocket':
      return new WsTransport(cfg)
    case 'tcp':
      // M4 后置：TCP 裸流是 ESP32 直连局域网时的备选通道，等板子到货再补。
      throw new Error('TCP 传输层本期未实现（先用 serial 或 ws）')
    default:
      throw new Error(`不认识的传输方式 ${kind}（可用：${TRANSPORT_KINDS.join(' / ')}）`)
  }
}

/** 便于一步到位：建好并连上。 */
export const openTransport = async (cfg = {}) => createTransport(cfg).open()

export { SerialTransport, WsTransport }
export { TIMING as SERIAL_TIMING, openSerialTransport } from './serial.mjs'
export { TIMING as WS_TIMING, openWsTransport, normalizeWsUrl } from './ws.mjs'
