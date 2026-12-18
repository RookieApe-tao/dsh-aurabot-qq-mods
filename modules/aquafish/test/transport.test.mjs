// 传输层测试（M12）：本地起一个 WS 假设备（等于 ESP32-S3 + 哑管道中间层），跑全链路
//   连 → AUTH（Bearer + 子协议）→ GET_VERSION（板型识别）→ PING（心跳）→ 帧收发
// 不需要真板子、不需要服务器。跑法：node test/transport.test.mjs
import assert from 'node:assert/strict'
import { WebSocketServer } from 'ws'

import { FishLink, STATE } from '../lib/serial.mjs'
import {
  CMD, EVT, ERR, encodeFrame, FrameParser, CAP, REPLY_ACK,
  VERSION_LEN_CURRENT, VERSION_LEN_LEGACY, VERSION_LEN_TRANSITIONAL,
} from '../lib/protocol.mjs'
import { parseVersion, capabilitiesOfBoard, describeBoard, BOARD_ID } from '../lib/board.mjs'
import { createTransport, TRANSPORT_KINDS } from '../lib/transport/index.mjs'
import { WsTransport, TIMING as WS_TIMING, normalizeWsUrl } from '../lib/transport/ws.mjs'
import { TIMING as SERIAL_TIMING } from '../lib/transport/serial.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 假设备：一个真 WebSocketServer。
 * 校验 Bearer；收帧 → 按命令应答；支持主动推送（模拟 0xA5/0xA6 上行）。
 */
async function startDevice({ token = 'good-token', boardId = BOARD_ID.ESP32S3, legacy = false, intercept } = {}) {
  const seen = { headers: [], protocols: [], frames: [] }
  const sockets = new Set()

  const versionPayload = () => {
    const head = Buffer.from([1, 5, 2, PROTO.dummy])   // fw 1.5.2 + proto_ver
    const build = Buffer.alloc(16)
    build.write(legacy ? 'stm32-2026' : 'esp32s3-2026', 'utf8')
    return legacy
      ? Buffer.concat([head, build])                                  // 20 字节旧格式
      : Buffer.concat([head, build, Buffer.from([boardId, 0x01])])     // 22 字节新格式
  }

  const wss = new WebSocketServer({
    port: 0,
    handleProtocols: (protocols) => (protocols.has('aufish.v1') ? 'aufish.v1' : false),
    verifyClient: (info, cb) => {
      seen.headers.push(info.req.headers)
      const auth = String(info.req.headers.authorization || '')
      if (auth !== `Bearer ${token}`) { cb(false, 401, 'Unauthorized'); return }
      cb(true)
    },
  })
  await new Promise((r) => wss.once('listening', r))
  const port = wss.address().port

  wss.on('connection', (socket, req) => {
    seen.protocols.push(req.headers['sec-websocket-protocol'])
    sockets.add(socket)
    const parser = new FrameParser()
    socket.on('message', (data, isBinary) => {
      if (!isBinary) return
      for (const frame of parser.push(Buffer.from(data))) {
        seen.frames.push(frame)
        if (intercept?.(socket, frame)) continue
        let payload
        if (frame.cmd === CMD.GET_VERSION) payload = Buffer.concat([Buffer.from([0x00]), versionPayload()])
        else if (frame.cmd === CMD.GET_STATUS) {
          // vin=5000mV, temp=31, uptime=3600s, err=0, link=1
          const st = Buffer.from([0x00, 0x88, 0x13, 0x1f, 0x10, 0x0e, 0x00, 0x00, 0x00, 0x01])
          payload = st
        } else if (frame.cmd === CMD.TEXT_SHOW) payload = Buffer.from([ERR.ERR_UNSUPPORTED])
        else payload = Buffer.from([0x00])
        // R22：成功一律 ACK(0x7E) + 0x00 前缀；失败一律 NAK(0x7F) + 错误码开头。
        const replyCmd = payload[0] === 0x00 ? REPLY_ACK : 0x7f
        socket.send(encodeFrame(replyCmd, frame.seq, payload), { binary: true })
      }
    })
    socket.on('close', () => sockets.delete(socket))
  })

  return {
    port,
    url: `ws://127.0.0.1:${port}/aufish/v1`,
    seen,
    /** 主动推一帧（0xA0–0xAF 上行事件）。 */
    push: (cmd, payload) => {
      for (const s of sockets) s.send(encodeFrame(cmd, 1, payload), { binary: true })
    },
    /** 推一条「一消息两帧」的违规消息。 */
    pushDouble: (cmd, payload) => {
      const two = Buffer.concat([encodeFrame(cmd, 2, payload), encodeFrame(cmd, 3, payload)])
      for (const s of sockets) s.send(two, { binary: true })
    },
    /** 推一条原始字节（测短消息 / 坏 CRC）。 */
    pushRaw: (buf) => { for (const s of sockets) s.send(buf, { binary: true }) },
    pushText: (text) => { for (const s of sockets) s.send(text) },
    async close() {
      for (const s of sockets) { try { s.terminate() } catch (e) {} }
      await new Promise((r) => wss.close(r))
    },
  }
}

// proto_ver 用协议常量，避免在这里生造数字
const PROTO = { dummy: 0x01 }

console.log('transport.test')

// ---------- 1. URL 规整 ----------

await t('normalizeWsUrl：只给域名时补 /aufish/v1 + role=pc + id', async () => {
  const u = new URL(normalizeWsUrl('wss://fish.example.com', 'A1B2C3'))
  assert.equal(u.pathname, '/aufish/v1')
  assert.equal(u.searchParams.get('role'), 'pc')
  assert.equal(u.searchParams.get('id'), 'A1B2C3')
})

await t('normalizeWsUrl：已有路径不覆盖，其它查询参数保留', async () => {
  const u = new URL(normalizeWsUrl('wss://x.example.com/aufish/v1?role=pc&region=cn', 'DDE EFF'))
  assert.equal(u.pathname, '/aufish/v1')
  assert.equal(u.searchParams.get('region'), 'cn')
  assert.equal(u.searchParams.get('id'), 'DDE EFF')
})

await t('normalizeWsUrl：空 / 非法 / 非 ws 协议都给中文原因', async () => {
  assert.throws(() => normalizeWsUrl(''), /没有配置 WebSocket 地址/)
  assert.throws(() => normalizeWsUrl('不是URL'), /不是合法 URL/)
  assert.throws(() => normalizeWsUrl('https://x.example.com/aufish/v1'), /必须以 ws:\/\/ 或 wss:\/\//)
})

// ---------- 2. 工厂与统一接口 ----------

await t('createTransport：缺省 serial / ws 别名 / tcp 报未实现 / 未知值报错', async () => {
  assert.deepEqual(TRANSPORT_KINDS, ['serial', 'ws'])
  assert.equal(createTransport({}).constructor.name, 'SerialTransport')
  assert.equal(createTransport({ transport: 'ws' }).constructor.name, 'WsTransport')
  assert.equal(createTransport({ transport: 'websocket' }).constructor.name, 'WsTransport')
  assert.throws(() => createTransport({ transport: 'tcp' }), /TCP 传输层本期未实现/)
  assert.throws(() => createTransport({ transport: 'bluetooth' }), /不认识的传输方式/)
})

await t('两个传输层实现同一套接口（open/send/on/close + timing）', async () => {
  for (const kind of ['serial', 'ws']) {
    const tr = createTransport({ transport: kind })
    for (const m of ['open', 'send', 'on', 'close']) assert.equal(typeof tr[m], 'function', `${kind}.${m}`)
    assert.ok(tr.timing, `${kind}.timing`)
    for (const k of ['heartbeatMs', 'ackTimeoutMs', 'reconnectDelay']) assert.ok(k in tr.timing, `${kind}.timing.${k}`)
  }
})

// ---------- 2b. M11：transport=tcp 不许静默退回串口 ----------

await t('M11：配置 transport=tcp 时 FishLink 明确离线并说明未实现，不退回串口', async () => {
  const link = new FishLink({ log: quietLog, getConfig: () => ({ transport: 'tcp', autoConnect: false }) })
  assert.equal(link.config().transport, 'tcp')
  const r = await link.connect()
  assert.equal(r.ok, false)
  assert.match(r.message, /TCP 直连本期未实现/)
  assert.equal(link.state, STATE.OFFLINE)
  // 工具层拿到的话术也提 tcp，而不是提示填 COM 口
  const req = await link.request(CMD.PING)
  assert.equal(req.ok, false)
})

// ---------- 3. M10：时序按传输层区分 ----------

await t('M10：串口 200/300 ms，WS 1000/1000 ms', async () => {
  assert.equal(SERIAL_TIMING.heartbeatMs, 200)
  assert.equal(SERIAL_TIMING.ackTimeoutMs, 300)
  assert.equal(WS_TIMING.heartbeatMs, 1000)
  assert.equal(WS_TIMING.ackTimeoutMs, 1000)
  // 重连退避 1,2,4,8,16,30,30…（±20% 抖动）
  const at = (n) => WS_TIMING.reconnectDelay(n, {})
  for (const [n, base] of [[1, 1000], [2, 2000], [3, 4000], [4, 8000], [5, 16000], [6, 30000], [9, 30000]]) {
    const v = at(n)
    assert.ok(v >= base * 0.8 && v <= base * 1.2, `第 ${n} 次退避应约 ${base}ms，实际 ${v}`)
  }
})

// ---------- 4. M5 + R15/R16：板型识别（唯一入口 board.mjs） ----------

/** 造一份版本载荷：20 / 22 / 24 字节三档，可选 0x00 前缀。 */
function versionPayload({ major = 1, minor = 5, patch = 2, proto = 1, build = '', boardId, boardRev = 0, caps, prefix = false } = {}) {
  const parts = [Buffer.from([major, minor, patch, proto]), Buffer.alloc(16, 0)]
  if (build) Buffer.from(build, 'ascii').copy(parts[1], 0, 0, Math.min(15, build.length))
  if (boardId != null) { parts.push(Buffer.from([boardId, boardRev])) }
  if (caps != null) { const c = Buffer.alloc(2); c.writeUInt16LE(caps, 0); parts.push(c) }
  const body = Buffer.concat(parts)
  return prefix ? Buffer.concat([Buffer.from([0x00]), body]) : body
}

await t('R15/R16：24 字节新载荷读 board_id/board_rev/caps，能力以 caps 为准', async () => {
  const payload = versionPayload({
    build: 'esp32s3-2026', boardId: 0x02, boardRev: 3,
    caps: CAP.DISPLAY | CAP.NET | CAP.MIC | CAP.AUDIO_OUT,
  })
  assert.equal(payload.length, VERSION_LEN_CURRENT)
  const v = parseVersion(payload)
  assert.equal(v.fw, '1.5.2')
  assert.equal(v.boardId, BOARD_ID.ESP32S3)
  assert.equal(v.boardRev, 3)
  assert.equal(v.caps, CAP.DISPLAY | CAP.NET | CAP.MIC | CAP.AUDIO_OUT)
  assert.equal(v.legacy, false)
  assert.equal(v.tier, 'current')
  assert.equal(v.capsSource, 'firmware')

  // caps 为准：静态表说 ESP32-S3 无屏，但固件报了 DISPLAY → 有屏
  const board = describeBoard(v)
  assert.equal(board.hasDisplay, true, 'caps 的 DISPLAY 位必须覆盖静态表的 false')
  assert.equal(board.hasNet, true)
  assert.equal(board.hasMic, true)
  assert.equal(board.hasAudio, true)
  assert.equal(board.hasCamera, false, 'caps 没报 CAMERA 就是没有')
})

await t('R15/R16：22 字节过渡固件读板型但能力回落静态表', async () => {
  const payload = versionPayload({ build: 'esp32s3-trans', boardId: 0x02, boardRev: 1 })
  assert.equal(payload.length, VERSION_LEN_TRANSITIONAL)
  const v = parseVersion(payload)
  assert.equal(v.boardId, BOARD_ID.ESP32S3)
  assert.equal(v.caps, null)
  assert.equal(v.tier, 'transitional')
  assert.equal(v.capsSource, 'static')
  assert.equal(v.legacy, false, '过渡固件已经有板型字段，不算 legacy')
  // 能力走静态表：ESP32-S3 静态表有摄像头、无屏
  const board = describeBoard(v)
  assert.equal(board.hasCamera, true)
  assert.equal(board.hasDisplay, false)
})

await t('R15/R16：20 字节旧载荷按 board_id=0x01（STM32）兼容，legacy=true、无 caps', async () => {
  const payload = versionPayload({ build: 'stm32-2026' })
  assert.equal(payload.length, VERSION_LEN_LEGACY)
  const v = parseVersion(payload)
  assert.equal(v.boardId, BOARD_ID.STM32F407)
  assert.equal(v.boardRev, 0)
  assert.equal(v.caps, null)
  assert.equal(v.legacy, true)
  assert.equal(v.tier, 'legacy')
  assert.equal(describeBoard(v).hasDisplay, false)
})

await t('R15/R16：带 0x00 成功前缀的 21/23/25 字节也认（不误判板型与 caps）', async () => {
  const legacy = versionPayload({ prefix: true })
  const trans = versionPayload({ prefix: true, boardId: 0x02, boardRev: 1 })
  const current = versionPayload({ prefix: true, boardId: 0x02, boardRev: 1, caps: CAP.DISPLAY })
  assert.equal(legacy.length, 21)
  assert.equal(trans.length, 23)
  assert.equal(current.length, 25)
  assert.equal(parseVersion(legacy).boardId, BOARD_ID.STM32F407)
  assert.equal(parseVersion(trans).boardId, BOARD_ID.ESP32S3)
  assert.equal(parseVersion(trans).caps, null)
  assert.equal(parseVersion(current).boardId, BOARD_ID.ESP32S3)
  assert.equal(parseVersion(current).caps, CAP.DISPLAY)
})

await t('R15/R16：非常规长度（截断/超长）按上一档处理并 warn，不抛异常', async () => {
  const warnings = []
  const warn = (m) => warnings.push(m)
  // 18 字节 = 截断的旧载荷 → legacy 档，warn
  const truncated = Buffer.from([1, 5, 0, 1, ...Buffer.alloc(14)])
  assert.equal(truncated.length, 18)
  const v1 = parseVersion(truncated, { warn })
  assert.equal(v1.boardId, BOARD_ID.STM32F407)
  assert.equal(v1.tier, 'legacy')
  // 23 字节（无前缀）= 22 档被截断一字节 → transitional，caps 读不到就是 null
  const cut = versionPayload({ boardId: 0x02, boardRev: 1, caps: 0xffff }).subarray(0, 23)
  const v2 = parseVersion(Buffer.from(cut), { warn })
  assert.equal(v2.tier, 'transitional')
  assert.equal(v2.boardId, BOARD_ID.ESP32S3)
  // 26 字节 = 24 档后面多两字节 → current（只读前 24）
  const long = Buffer.concat([versionPayload({ boardId: 0x02, boardRev: 1, caps: CAP.DISPLAY }), Buffer.from([9, 9])])
  const v3 = parseVersion(long, { warn })
  assert.equal(v3.tier, 'current')
  assert.equal(v3.caps, CAP.DISPLAY)
  assert.equal(warnings.length, 3, '三档非常规长度都要 warn')
  assert.ok(warnings.every((m) => /不是 20\/22\/24/.test(m)))
})

await t('R15/R16：capabilitiesOfBoard 有 caps 用 caps、无则回落静态表', async () => {
  // 无 caps → 静态表
  assert.equal(capabilitiesOfBoard(BOARD_ID.STM32F407).hasDisplay, false)
  assert.equal(capabilitiesOfBoard(BOARD_ID.ESP32S3).hasCamera, true)
  assert.equal(capabilitiesOfBoard(BOARD_ID.ESP32S3).capsSource, undefined)
  // 有 caps → 以 caps 为准
  const stm32WithScreen = capabilitiesOfBoard(BOARD_ID.STM32F407, CAP.DISPLAY | CAP.TOUCH)
  assert.equal(stm32WithScreen.hasDisplay, true)
  assert.equal(stm32WithScreen.hasTouch, true)
  assert.equal(stm32WithScreen.hasServo, false, 'caps 没报 SERVO 就不能凭静态表说有')
  assert.equal(stm32WithScreen.capsSource, 'firmware')
  // 保留位/未定义位一律按 0：只给 VENDOR 位不能带出任何具体能力
  const vendorOnly = capabilitiesOfBoard(BOARD_ID.UNKNOWN, CAP.VENDOR)
  assert.equal(vendorOnly.hasVendorExt, true)
  assert.equal(vendorOnly.hasDisplay, false)
  assert.equal(vendorOnly.hasMic, false)
})

await t('M5：能力表 —— ESP32-S3 有摄像头/有 AEC，STM32 没有；两板 P1.5 静态表都无屏', async () => {
  assert.equal(capabilitiesOfBoard(BOARD_ID.STM32F407).name, 'STM32F407VET6 DevEBox')
  assert.equal(capabilitiesOfBoard(BOARD_ID.ESP32S3).name, 'ESP32-S3-DevKitC-1 N16R8')
  assert.equal(capabilitiesOfBoard(BOARD_ID.ESP32S3).hasAec, true)
  assert.equal(capabilitiesOfBoard(BOARD_ID.STM32F407).hasAec, undefined)
  // P1.5 无屏 → index.mjs 据此不注册 fish_display/fish_expression
  assert.equal(capabilitiesOfBoard(BOARD_ID.STM32F407).hasDisplay, false)
  assert.equal(capabilitiesOfBoard(BOARD_ID.ESP32S3).hasDisplay, false)
  // 未知板型一律保守 false
  const unknown = capabilitiesOfBoard(0x7e)
  assert.equal(unknown.hasDisplay, false)
  assert.equal(unknown.hasServo, false)
  assert.equal(unknown.name, '未知板型')
})

// ---------- 5. 连不上时的降级（不抛到模块） ----------

await t('缺 wsUrl / 缺 deviceId：open 抛明确原因，不会去连', async () => {
  await assert.rejects(() => new WsTransport({ deviceId: 'A1B2C3' }).open(), /没有配置 WebSocket 地址/)
  await assert.rejects(() => new WsTransport({ wsUrl: 'ws://127.0.0.1:1/aufish/v1' }).open(), /没有配置设备 ID/)
})

// ---------- 6. 全链路：连 → AUTH → GET_VERSION → PING → 帧收发 ----------

const device = await startDevice({ boardId: BOARD_ID.ESP32S3 })

await t('握手带上 Bearer 令牌与 aufish.v1 子协议', async () => {
  const tr = new WsTransport({ wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token' })
  await tr.open()
  try {
    assert.equal(device.seen.protocols.at(-1), 'aufish.v1')
    const last = device.seen.headers.at(-1)
    assert.equal(last.authorization, 'Bearer good-token')
    assert.match(last['sec-websocket-protocol'], /aufish\.v1/)
    // 一消息一帧：transport 发出去的必须是一整帧
    await tr.send(encodeFrame(CMD.PING, 7, Buffer.alloc(0)))
    await sleep(60)
    const got = device.seen.frames.at(-1)
    assert.equal(got.cmd, CMD.PING)
    assert.equal(got.seq, 7)
  } finally { await tr.close() }
})

await t('全链路（ws 板）：connect → 自动 GET_VERSION 识别 ESP32-S3 → 心跳 1000/1000', async () => {
  const link = new FishLink({
    log: quietLog,
    getConfig: () => ({ transport: 'ws', wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token', autoConnect: false }),
  })
  try {
    const c = await link.connect()
    assert.equal(c.ok, true, c.message)
    assert.equal(link.state, STATE.ONLINE)
    // M6：连上自动读版本
    assert.ok(link.version, '应缓存版本')
    assert.equal(link.version.fw, '1.5.2')
    // M5：板型走 board.mjs
    assert.equal(link.board.boardId, BOARD_ID.ESP32S3)
    assert.equal(link.board.name, 'ESP32-S3-DevKitC-1 N16R8')
    assert.equal(link.board.track, 'B')
    assert.equal(link.board.legacy, false)
    // M10：时序跟着传输层走
    const st = link.stats()
    assert.equal(st.transport, 'ws')
    assert.equal(st.heartbeatMs, 1000)
    assert.equal(st.ackTimeoutMs, 1000)
    assert.equal(st.board.name, 'ESP32-S3-DevKitC-1 N16R8')
    // PING / STATUS 走通
    assert.equal((await link.ping()).ok, true)
    const status = await link.getStatus()
    assert.equal(status.ok, true)
  } finally { await link.disconnect() }
})

await t('全链路：设备主动上行 0xA6 → onLevel，0xA5 → onAudio（WS 一消息一帧）', async () => {
  const got = { level: [], audio: [] }
  const link = new FishLink({
    log: quietLog,
    getConfig: () => ({ transport: 'ws', wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token', autoConnect: false }),
    onLevel: (v) => got.level.push(v),
    onAudio: (p) => got.audio.push(p),
  })
  try {
    await link.connect()
    device.push(EVT.AUDIO_LEVEL, Buffer.from([0x7f]))
    const pcm = Buffer.from([0x01, 0x00, 0x04, 0x00, 0xaa, 0xbb, 0xcc, 0xdd])
    device.push(EVT.AUDIO_REC_DATA, pcm)
    await sleep(150)
    assert.deepEqual(got.level, [0x7f])
    assert.equal(got.audio.length, 1)
    assert.deepEqual([...got.audio[0]], [...pcm])
  } finally { await link.disconnect() }
})

await t('NAK（ERR_UNSUPPORTED）经 WS 原样透出（屏命令等 P2 功能）', async () => {
  const link = new FishLink({
    log: quietLog,
    getConfig: () => ({ transport: 'ws', wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token', autoConnect: false }),
  })
  try {
    await link.connect()
    const r = await link.request(CMD.TEXT_SHOW, Buffer.from('hi'))
    assert.equal(r.ok, false)
    assert.equal(r.code, ERR.ERR_UNSUPPORTED)
  } finally { await link.disconnect() }
})

// ---------- 7. 协议违例：WS 一条消息必须恰好一帧 ----------

await t('一消息两帧 → 报错并整条丢弃（不把半帧塞进链路）', async () => {
  const errors = []
  const tr = new WsTransport({ wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token' })
  await tr.open()
  tr.on('error', (e) => errors.push(e.message))
  try {
    device.pushDouble(EVT.AUDIO_LEVEL, Buffer.from([0x01]))
    await sleep(120)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /禁止拼帧/)
  } finally { await tr.close() }
})

await t('过短消息 / 文本消息：前者报错丢弃，后者直接忽略', async () => {
  const errors = []
  const frames = []
  const tr = new WsTransport({ wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token' })
  await tr.open()
  tr.on('error', (e) => errors.push(e.message))
  tr.on('frame', (f) => frames.push(f))
  try {
    device.pushRaw(Buffer.from([0xaa, 0x55, 0x01]))
    await sleep(80)
    assert.match(errors[0], /过短消息/)
    device.pushText('hello')
    await sleep(80)
    assert.equal(frames.length, 0, '文本消息不能当数据帧')
    assert.equal(errors.length, 1, '文本消息不算错误')
  } finally { await tr.close() }
})

// ---------- 8. 鉴权失败 / 旧固件 20 字节 ----------

await t('令牌错误 → 握手被拒，报「鉴权失败（HTTP 401）」', async () => {
  const locked = await startDevice({ token: 'right-token' })
  try {
    const tr = new WsTransport({ wsUrl: locked.url, deviceId: 'A1B2C3', deviceToken: 'wrong-token' })
    await assert.rejects(() => tr.open(), /鉴权失败（HTTP 401）/)
  } finally { await locked.close() }
})

await t('旧 STM32 固件（20 字节）经 ws 连也按 board_id=0x01 + legacy 处理', async () => {
  const legacyDev = await startDevice({ legacy: true })
  const link = new FishLink({
    log: quietLog,
    getConfig: () => ({ transport: 'ws', wsUrl: legacyDev.url, deviceId: 'A1B2C3', deviceToken: 'good-token', autoConnect: false }),
  })
  try {
    await link.connect()
    assert.equal(link.board.boardId, BOARD_ID.STM32F407)
    assert.equal(link.board.track, 'A')
    assert.equal(link.board.legacy, true)
    assert.equal(link.stats().board.legacy, true)
  } finally { await link.disconnect(); await legacyDev.close() }
})

await t('断开后 request 立刻返回离线原因，不会挂住（WS 也一样）', async () => {
  const link = new FishLink({
    log: quietLog,
    getConfig: () => ({ transport: 'ws', wsUrl: device.url, deviceId: 'A1B2C3', deviceToken: 'good-token', autoConnect: false }),
  })
  await link.connect()
  await link.disconnect('手动断开')
  const r = await link.request(CMD.PING)
  assert.equal(r.ok, false)
  assert.equal(link.state, STATE.OFFLINE)
})

await t('WS 坏帧不误断链、不认嵌套 ACK，BEGIN 接受随后正确应答，DATA 超时同序重试', async () => {
  const sequences = []
  const fake = await startDevice({ intercept(socket, frame) {
    if (![CMD.ANIM_UPLOAD_BEGIN, CMD.ANIM_UPLOAD_DATA].includes(frame.cmd)) return false
    const ack = encodeFrame(REPLY_ACK, frame.seq, Buffer.of(0))
    if (frame.cmd === CMD.ANIM_UPLOAD_DATA) {
      sequences.push(frame.seq)
      if (sequences.length > 1) return false
    }
    const corrupt = encodeFrame(0xab, 0, Buffer.concat([Buffer.alloc(4), ack]))
    corrupt[corrupt.length - 1] ^= 1
    for (const b of [corrupt, ack.subarray(0,9), ack.subarray(9), Buffer.concat([ack,ack]), Buffer.concat([Buffer.of(1),ack])]) socket.send(b)
    if (frame.cmd === CMD.ANIM_UPLOAD_BEGIN) {
      socket.send(encodeFrame(0xab, 1, Buffer.alloc(1024)))
      socket.send(encodeFrame(REPLY_ACK,frame.seq,Buffer.of(0,42)))
    }
    return true
  } })
  const link = new FishLink({log: quietLog, getConfig: () => ({transport:'ws',wsUrl:fake.url,deviceId:'A1B2C3',deviceToken:'good-token',autoConnect:false})})
  try {
    assert((await link.connect()).ok)
    const generation = link.connectionGeneration
    const begin = await link.request(CMD.ANIM_UPLOAD_BEGIN,Buffer.alloc(13),{retries:0})
    assert.equal(begin.data[0],42)
    assert.equal(link.stats().parser.discarded,5)
    const data = await link.request(CMD.ANIM_UPLOAD_DATA,Buffer.alloc(1024),{timeoutMs:100,retries:1})
    assert(data.ok)
    assert.equal(sequences.length,2)
    assert.equal(sequences[0],sequences[1])
    assert.equal(link.connectionGeneration,generation)
    assert.equal(link.state,STATE.ONLINE)
    assert((await link.request(CMD.PING)).ok)
    await fake.close()
    await sleep(100)
    assert.equal(link.state,STATE.OFFLINE)
  } finally { await link.dispose() }
})

await t('连续坏应答不刷新在线时间，原超时保护仍会断链', async () => {
  let corrupt = false
  const fake = await startDevice({ intercept(socket, frame) {
    if (!corrupt) return false
    const bad = encodeFrame(REPLY_ACK, frame.seq, Buffer.of(0))
    bad[bad.length-1] ^= 1
    socket.send(bad)
    return true
  } })
  const link = new FishLink({log: quietLog, getConfig: () => ({transport:'ws',wsUrl:fake.url,deviceId:'A1B2C3',deviceToken:'good-token',autoConnect:false})})
  try {
    assert((await link.connect()).ok)
    const last = link.lastRxAt
    corrupt = true
    for (let i=0; i<4; i++) {
      const r = await link.request(CMD.PING, Buffer.alloc(0), {timeoutMs:40,retries:0})
      assert.equal(r.ok,false)
      if (i===0) assert.equal(link.state,STATE.ONLINE)
    }
    assert.equal(link.lastRxAt,last)
    assert.equal(link.state,STATE.OFFLINE)
  } finally { await link.dispose(); await fake.close() }
})

await device.close()

console.log(`\ntransport.test: ${pass} passed`)
