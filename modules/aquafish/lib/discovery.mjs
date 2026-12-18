// 串口发现与探测（应用层，协议层零改动）：给面板「扫描 / 检测 / 扫描全部找鱼」用。
//   * 扫描：SerialPort.list() → 端口列表 + 芯片标注（VID/PID 识别，鱼可能用的芯片标「疑似鱼」）
//   * 探测：对单个口开一条【独立临时链路】发 GET_VERSION，收 0x7E 应答解析版本，探测完即关，
//           完全不碰 index.mjs 里的主 FishLink（「探测完恢复原连接状态」的保证就在这里）
//   * 逐口找鱼：扫描结果挨个探测，把真鱼自动标出来
// 依据：ARCHITECTURE.md §1（轨 A 走 CH340/CP2102 类 USB-TTL；轨 B ESP32-S3 原生 USB-Serial-JTAG）
// 协议只用 lib/protocol.mjs / lib/serial.mjs / lib/board.mjs 的现成导出，本文件不写帧。

import { FishLink, STATE } from './serial.mjs'
import { describeBoard } from './board.mjs'

const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const hex = (v) => Number.parseInt(String(v ?? '').trim(), 16) || 0

/**
 * 芯片识别表（vendorId/productId，serialport list() 给的是十六进制字符串）。
 * fishSuspect：鱼在用的芯片家族——轨 A 的 USB-TTL（CH340/CP210x/FT23x…）与轨 B 的 ESP32 内置
 * USB-Serial-JTAG。识别不出只标「芯片未知」，照样可以探测。
 */
const CHIP_TABLE = [
  { vid: 0x1a86, pid: 0x7523, chip: 'CH340' },
  { vid: 0x1a86, pid: 0x7522, chip: 'CH340' },
  { vid: 0x1a86, pid: 0x5523, chip: 'CH341' },
  { vid: 0x1a86, pid: 0x55d3, chip: 'CH9102' },
  { vid: 0x1a86, pid: 0x55d4, chip: 'CH9102' },
  { vid: 0x1a86, pid: 0x5584, chip: 'CH9102' },
  { vid: 0x10c4, pid: 0xea60, chip: 'CP2102' },
  { vid: 0x10c4, pid: 0xea61, chip: 'CP2105' },
  { vid: 0x10c4, pid: 0xea70, chip: 'CP2108' },
  { vid: 0x10c4, pid: 0xea71, chip: 'CP2102N' },
  { vid: 0x0403, pid: 0x6001, chip: 'FT232' },
  { vid: 0x0403, pid: 0x6010, chip: 'FT2232' },
  { vid: 0x0403, pid: 0x6014, chip: 'FT232H' },
  { vid: 0x0403, pid: 0x6015, chip: 'FT231X' },
  { vid: 0x303a, pid: 0x1001, chip: 'USB-JTAG（ESP32 内置）' },
  { vid: 0x303a, pid: 0x1002, chip: 'Espressif USB 桥' },
  { vid: 0x0483, pid: 0x5740, chip: 'STM32 虚拟串口' },
  { vid: 0x067b, pid: 0x2303, chip: 'PL2303' },
  { vid: 0x2e8a, pid: 0x0003, chip: 'RP2040 CDC' },
]

/** 厂家名兜底（克隆芯片 VID/PID 对不上表时，看 manufacturer 字符串）。 */
const CHIP_BY_MAKER = [
  { re: /wch|ch340|ch341|ch910/i, chip: 'CH340/CH9102 系' },
  { re: /silicon labs|silabs|cp210/i, chip: 'CP210x' },
  { re: /ftdi|ft23/i, chip: 'FTDI FT23x' },
  { re: /espressif/i, chip: 'Espressif USB（疑似 ESP32 内置 JTAG）' },
  { re: /stmicro|stm32/i, chip: 'STM32 虚拟串口' },
  { re: /prolific/i, chip: 'PL2303' },
]

/** 识别芯片：{ chip, fishSuspect }。 */
export function chipOf(vendorId, productId, manufacturer = '') {
  const vid = hex(vendorId)
  const pid = hex(productId)
  const hit = CHIP_TABLE.find((c) => c.vid === vid && c.pid === pid)
  if (hit) return { chip: hit.chip, fishSuspect: true }
  const maker = CHIP_BY_MAKER.find((c) => c.re.test(String(manufacturer || '')))
  if (maker) return { chip: maker.chip, fishSuspect: true }
  return { chip: '芯片未知', fishSuspect: false }
}

/** 串口清单：SerialPort.list() 的结果加芯片标注。listPorts 可注入（测试用）。 */
export async function scanPorts({ listPorts } = {}) {
  let list
  if (typeof listPorts === 'function') {
    list = await listPorts()
  } else {
    let SerialPort
    try {
      ({ SerialPort } = await import('serialport'))
    } catch (error) {
      throw new Error(`serialport 没装好（在模块目录里 npm install serialport@13）：${error.message}`)
    }
    list = await SerialPort.list()
  }
  return (Array.isArray(list) ? list : []).map((p) => {
    const { chip, fishSuspect } = chipOf(p.vendorId, p.productId, p.manufacturer)
    return {
      path: String(p.path || p.comName || ''),
      chip,
      fishSuspect,
      label: `${p.path || p.comName || '?'} — ${chip}${fishSuspect ? '（疑似鱼）' : ''}`,
      manufacturer: p.manufacturer || '',
      vendorId: p.vendorId || '',
      productId: p.productId || '',
      serialNumber: p.serialNumber || '',
    }
  }).filter((p) => p.path)
}

/**
 * 打开失败的归类：busy（被占用）/ no_device（口上没东西）/ error（其他）。
 * serialport 的报错文案各平台不一样，按关键词宽匹配。
 */
export function classifyOpenError(message) {
  const text = String(message || '')
  if (/EACCES|Access is denied|拒绝访问|EBUSY|busy|占用|error code 5/i.test(text)) return 'busy'
  if (/ENOENT|File not found|No such file|不存在|cannot open|没有这个/i.test(text)) return 'no_device'
  return 'error'
}

const OPEN_REASON_TEXT = {
  busy: '串口被占用（别的程序开着，或本模块正连着它——先断开再检测）',
  no_device: '口上没有设备（拔了？驱动没装？口名变了？）',
  error: '打开失败',
}

/**
 * 探测一个串口是不是鱼：临时 FishLink → connect（开链路+PING）→ identify（GET_VERSION）→ 关。
 * 成功：{ ok:true, port, fw, proto, build, caps, board:{...}, message }
 * 失败：{ ok:false, port, reason:'busy'|'no_device'|'no_answer'|'error', message }
 * openTransport 可注入（单测用假传输层）；不注入就走生产工厂（真串口）。
 */
export async function probePort({ path, baudRate = 921600, openTransport = null, log = quietLog } = {}) {
  const port = String(path || '').trim()
  if (!port) return { ok: false, port: '', reason: 'error', message: '没有给串口名' }
  const link = new FishLink({
    log,
    getConfig: () => ({ transport: 'serial', serialPort: port, baudRate, autoConnect: false, reconnectMs: 0 }),
    ...(openTransport ? { openTransport } : {}),
  })
  try {
    const opened = await link.connect()
    if (!opened.ok) {
      const reason = classifyOpenError(opened.message)
      return { ok: false, port, reason, message: `✗ ${port}：${OPEN_REASON_TEXT[reason] || OPEN_REASON_TEXT.error}（${opened.message}）` }
    }
    // 链路开了但 PING 没应答 → SILENT；或有应答但版本没读到 → 再补一次 identify
    if (link.state !== STATE.SILENT && !link.version) await link.identify()
    // 注意：identify 对「ACK 但载荷是垃圾」也会缓存 version（valid=false），这里必须连 valid 一起判
    const v = link.version
    if (link.state === STATE.SILENT || !v || v.valid !== true) {
      return { ok: false, port, reason: 'no_answer', message: `✗ ${port}：链路能开但鱼没应答（不是鱼 / 固件没刷 / 波特率不对）` }
    }
    const board = link.board || describeBoard(v)
    const capPart = v.caps != null ? ` caps=0x${Number(v.caps).toString(16).padStart(4, '0')}` : ''
    const boardPart = board ? `（${board.name}）` : ''
    return {
      ok: true,
      port,
      fw: v.fw,
      proto: v.proto,
      build: v.build || '',
      caps: v.caps ?? null,
      legacy: Boolean(v.legacy),
      board: board ? { boardId: board.boardId, name: board.name, track: board.track, link: board.link } : null,
      message: `✓ ${port}：鱼 fw${v.fw}${capPart}${boardPart}`,
    }
  } finally {
    try { await link.disconnect('探测结束') } catch (error) { /* 已关 */ }
  }
}

/** 逐口找鱼：扫描出来的口挨个探测（串行，串口没有并发打开的必要）。 */
export async function probeAllPorts({ ports = null, baudRate = 921600, listPorts = null, openTransportFor = null, log = quietLog } = {}) {
  const list = ports && ports.length ? ports : await scanPorts({ listPorts })
  const out = []
  for (const p of list) {
    const probe = await probePort({ path: p.path, baudRate, openTransport: openTransportFor ? openTransportFor(p) : null, log })
    out.push({ ...p, probe })
  }
  return out
}
