// 串口发现 / 探测测试（面板「扫描 / 检测 / 找鱼」的应用层逻辑）：
// 注入 listPorts 与假传输层，不需要真串口、不需要 serialport 包。
// 跑法：node test/discovery.test.mjs
import assert from 'node:assert/strict'
import { chipOf, scanPorts, classifyOpenError, probePort, probeAllPorts } from '../lib/discovery.mjs'
import { encodeFrame, CMD } from '../lib/protocol.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

/** 24B 新格式 GET_VERSION 载荷（board.mjs 定稿档位），默认 fw1.0.0 / STM32 / caps=0x0078。 */
function versionPayload({ major = 1, minor = 0, patch = 0, proto = 1, build = 'stm32-2026', boardId = 0x01, boardRev = 0, caps = 0x0078 } = {}) {
  const b = Buffer.alloc(24)
  b[0] = major; b[1] = minor; b[2] = patch; b[3] = proto
  Buffer.from(build, 'utf8').subarray(0, 16).copy(b, 4)
  b[20] = boardId; b[21] = boardRev
  b.writeUInt16LE(caps, 22)
  return b
}

/**
 * 假串口传输层（形状与 offline.test.mjs 的 fakeTransport 一致）。
 * mode 'ack'：PING 回 ACK[0x00]、GET_VERSION 回 ACK[0x00]+版本载荷；
 * mode 'silent'：收什么都不回（固件没刷 / 不是鱼 / 波特率不对）。
 * version 可注入垃圾载荷（验证「ACK 但解析不出版本」也算 no_answer）。
 */
function fakeTransport({ mode = 'ack', version = null } = {}) {
  const sent = []
  const handlers = { data: [], error: [], close: [] }
  const port = {
    path: 'COMFAKE',
    baudRate: 921600,
    sent,
    closed: false,
    write(buf) {
      sent.push(Buffer.from(buf))
      if (mode === 'silent') return Promise.resolve()
      const cmd = buf[3]
      const seq = buf[4]
      const payload = cmd === CMD.GET_VERSION
        ? Buffer.concat([Buffer.from([0x00]), version || versionPayload()])
        : Buffer.from([0x00])
      const fire = () => { for (const fn of handlers.data) fn(encodeFrame(0x7e, seq, payload)) }
      setTimeout(fire, 0)
      return Promise.resolve()
    },
    close() { port.closed = true; return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError(fn) { handlers.error.push(fn) },
    onClose(fn) { handlers.close.push(fn) },
  }
  return port
}

console.log('discovery.test')

// ---------- 1. 芯片识别 ----------

await t('chipOf：表内 VID/PID 命中并标疑似鱼（CH340 / CP2102 / ESP32 USB-JTAG）', async () => {
  assert.deepEqual(chipOf('1a86', '7523'), { chip: 'CH340', fishSuspect: true })
  assert.deepEqual(chipOf('10C4', 'EA60'), { chip: 'CP2102', fishSuspect: true })
  assert.equal(chipOf('303A', '1001').chip, 'USB-JTAG（ESP32 内置）')
  assert.equal(chipOf('303a', '1001').fishSuspect, true)
})

await t('chipOf：厂家名兜底（Silicon Labs → CP210x）与全未知（芯片未知，不标）', async () => {
  assert.deepEqual(chipOf('abcd', '1234', 'Silicon Labs'), { chip: 'CP210x', fishSuspect: true })
  assert.deepEqual(chipOf('abcd', '1234', ''), { chip: '芯片未知', fishSuspect: false })
})

// ---------- 2. 扫描 ----------

await t('scanPorts：注入清单 → 路径 / 芯片 / label（疑似鱼）/ 厂家齐全，无 path 项过滤', async () => {
  const ports = await scanPorts({
    listPorts: async () => [
      { path: 'COM3', vendorId: '1A86', productId: '7523', manufacturer: 'wch' },
      { path: 'COM7', vendorId: '303A', productId: '1001', manufacturer: 'Espressif' },
      { path: '', vendorId: '9999', productId: '8888' },
      { path: 'COM9', vendorId: 'ABCD', productId: '1234', manufacturer: 'Acme' },
    ],
  })
  assert.equal(ports.length, 3)
  assert.equal(ports[0].path, 'COM3')
  assert.equal(ports[0].chip, 'CH340')
  assert.equal(ports[0].fishSuspect, true)
  assert.equal(ports[0].label, 'COM3 — CH340（疑似鱼）')
  assert.equal(ports[1].fishSuspect, true)
  assert.equal(ports[2].fishSuspect, false)
  assert.equal(ports[2].chip, '芯片未知')
  assert.match(ports[2].label, /COM9 — 芯片未知$/)
})

// ---------- 3. 打开失败归类 ----------

await t('classifyOpenError：占用 / 无设备 / 其它三态', async () => {
  assert.equal(classifyOpenError('打不开串口 COM5：Access is denied'), 'busy')
  assert.equal(classifyOpenError('打不开串口 COM5：Unknown error code 5 for path COM5'), 'busy')
  assert.equal(classifyOpenError('打不开串口 COM9：File not found, cannot open COM9'), 'no_device')
  assert.equal(classifyOpenError('打不开串口 COM9：ENOENT no such file or directory'), 'no_device')
  assert.equal(classifyOpenError('打不开串口 COM9：串口驱动炸了'), 'error')
})

// ---------- 4. 探测（假传输层三态 + 清理） ----------

await t('probePort 成功：✓fw / caps / 板型，探测完临时链路已关、不破坏主连接', async () => {
  let fake = null
  const r = await probePort({
    path: 'COM5',
    baudRate: 921600,
    openTransport: async () => { fake = fakeTransport(); return fake },
    log: quietLog,
  })
  assert.equal(r.ok, true)
  assert.equal(r.fw, '1.0.0')
  assert.equal(r.proto, 1)
  assert.equal(r.caps, 0x0078)
  assert.equal(r.board.name, 'STM32F407VET6 DevEBox')
  assert.match(r.message, /✓ COM5：鱼 fw1\.0\.0 caps=0x0078（STM32F407VET6 DevEBox）/)
  assert.equal(fake.closed, true)               // 探测完即关
  assert.ok(fake.sent.length >= 2)              // PING + GET_VERSION 都发出去了
})

await t('probePort 无应答（silent）：reason=no_answer，临时链路照样关掉', async () => {
  let fake = null
  const r = await probePort({
    path: 'COM6',
    openTransport: async () => { fake = fakeTransport({ mode: 'silent' }); return fake },
    log: quietLog,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no_answer')
  assert.match(r.message, /链路能开但鱼没应答/)
  assert.equal(fake.closed, true)
})

await t('probePort ACK 但版本载荷是垃圾：也按 no_answer（valid 判定）', async () => {
  const r = await probePort({
    path: 'COM7',
    openTransport: async () => fakeTransport({ version: Buffer.from([0x01]) }), // 1 字节，valid=false
    log: quietLog,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no_answer')
})

await t('probePort 端口占用：reason=busy，提示先断开；打开失败链路也关闭', async () => {
  let fake = null
  const r = await probePort({
    path: 'COM5',
    openTransport: async () => { throw new Error('Access is denied') },
    log: quietLog,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'busy')
  assert.match(r.message, /串口被占用/)
  assert.match(r.message, /Access is denied/)
  assert.equal(fake, null)                      // 打开都没成，没有链路可关
})

await t('probePort 口上没设备：reason=no_device', async () => {
  const r = await probePort({
    path: 'COM9',
    openTransport: async () => { throw new Error('File not found, cannot open COM9') },
    log: quietLog,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'no_device')
  assert.match(r.message, /口上没有设备/)
})

await t('probePort：没给串口名 → error', async () => {
  const r = await probePort({ path: '  ', log: quietLog })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'error')
})

// ---------- 5. 逐口找鱼 ----------

await t('probeAllPorts：逐口探测，真鱼标 ok，哑口标 no_answer，全部探测完关闭', async () => {
  const ports = [
    { path: 'COM5', chip: 'CH340', fishSuspect: true, label: 'COM5 — CH340（疑似鱼）' },
    { path: 'COM6', chip: '芯片未知', fishSuspect: false, label: 'COM6 — 芯片未知' },
  ]
  const fakes = []
  const found = await probeAllPorts({
    ports,
    openTransportFor: (p) => async () => {
      const fake = fakeTransport(p.path === 'COM5' ? {} : { mode: 'silent' })
      fakes.push(fake)
      return fake
    },
    log: quietLog,
  })
  assert.equal(found.length, 2)
  assert.equal(found[0].probe.ok, true)
  assert.equal(found[0].probe.fw, '1.0.0')
  assert.equal(found[0].chip, 'CH340')
  assert.equal(found[1].probe.ok, false)
  assert.equal(found[1].probe.reason, 'no_answer')
  assert.equal(fakes.length, 2)
  for (const f of fakes) assert.equal(f.closed, true)
})

console.log(`discovery.test: ${pass} passed`)
