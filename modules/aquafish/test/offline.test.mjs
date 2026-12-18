// 离线降级 / 链路行为测试：注入假传输层，不需要真实串口、不需要 serialport。
// 跑法：node test/offline.test.mjs
import assert from 'node:assert/strict'
import { FishLink, STATE } from '../lib/serial.mjs'
import { encodeFrame, CMD, EVT, ERR } from '../lib/protocol.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

const quietLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 假传输层。
 * mode: 'ack'    —— 收到什么就回 ACK(0x7E) + 请求的 SEQ（带 0x00 成功前缀）
 *       'silent' —— 收什么都不回（模拟设备没应答 / 固件没刷）
 *       'nak'    —— 回 NAK(0x7F) + ERR_UNSUPPORTED（模拟 P1 固件的 DISP_*）
 * R22 之后应答码只有 0x7E/0x7F，关联凭据是 SEQ。
 */
function fakeTransport({ mode = 'ack', replyDelayMs = 0, payloadFor = null } = {}) {
  const sent = []
  const handlers = { data: [], error: [], close: [] }
  const port = {
    path: 'FAKE',
    baudRate: 921600,
    sent,
    closed: false,
    write(buf) {
      sent.push(Buffer.from(buf))
      if (mode === 'silent') return Promise.resolve()
      const cmd = buf[3]
      const seq = buf[4]
      const body = mode === 'nak'
        ? encodeFrame(0x7f, seq, Buffer.from([ERR.ERR_UNSUPPORTED]))
        : encodeFrame(0x7e, seq, payloadFor ? Buffer.from(payloadFor(cmd)) : Buffer.from([0x00]))
      const fire = () => { for (const fn of handlers.data) fn(body) }
      if (replyDelayMs) setTimeout(fire, replyDelayMs); else setTimeout(fire, 0)
      return Promise.resolve()
    },
    close() { port.closed = true; return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError(fn) { handlers.error.push(fn) },
    onClose(fn) { handlers.close.push(fn) },
  }
  return port
}

const makeLink = (opts = {}) => new FishLink({
  log: quietLog,
  getConfig: () => ({ serialPort: 'FAKE', baudRate: 921600, autoConnect: false, reconnectMs: 1000, ...opts.config }),
  openTransport: opts.openTransport || (async () => fakeTransport(opts)),
  onAudio: opts.onAudio,
  onLevel: opts.onLevel,
  onEvent: opts.onEvent,
})

console.log('offline.test')

await t('silent 恢复只读一次新版能力，迟到旧连接不得覆盖',async()=>{
  let reads=0
  const link=makeLink({payloadFor:cmd=>{
    if(cmd!==CMD.GET_VERSION) return [0]
    const b=Buffer.alloc(25)
    b[1]=1; b[21]=2
    b.writeUInt16LE(++reads===1?0x30f1:0x30f3,23)
    return b
  }})
  try {
    await link.connect()
    assert.equal(link.board.hasCamera,false)
    link._setState(STATE.SILENT,'模拟设备烧录')
    assert.equal(link.board,null)
    for(let i=0;i<100 && !link.board;i++) await sleep(10)
    assert.ok(link.isOnline && link.board?.hasCamera)
    await sleep(250)
    assert.equal(reads,2)
    const late=link.identify()
    await link.disconnect()
    assert.equal(await late,null)
    assert.equal(link.board,null)
  } finally {await link.disconnect()}
})
// ---------- 1. 没配串口 → 离线降级 ----------

await t('没配串口：connect 返回明确原因，状态 offline', async () => {
  const link = new FishLink({ log: quietLog, getConfig: () => ({ serialPort: '' }) })
  const r = await link.connect()
  assert.equal(r.ok, false)
  assert.match(r.message, /没有配置串口/)
  assert.equal(link.state, STATE.OFFLINE)
})

await t('没配串口：offline() 设置可读原因', async () => {
  const link = new FishLink({ log: quietLog, getConfig: () => ({ serialPort: '' }) })
  const r = await link.offline('没有配置串口（面板里填 COM5）')
  assert.equal(r.ok, false)
  assert.equal(link.reason, '没有配置串口（面板里填 COM5）')
  assert.equal(link.state, STATE.OFFLINE)
})

await t('离线时 request 不抛异常，返回带原因的 ok:false（工具据此给提示）', async () => {
  const link = new FishLink({ log: quietLog, getConfig: () => ({ serialPort: '' }) })
  await link.offline('没有配置串口')
  for (const cmd of [CMD.PING, CMD.GET_VERSION, CMD.GET_STATUS, CMD.SERVO_SET, CMD.MOTION_PLAY]) {
    const r = await link.request(cmd)
    assert.equal(r.ok, false)
    assert.equal(r.offline, true)
    assert.match(r.message, /机器鱼没连上/)
  }
})

await t('离线时 playWav 之类调用方拿到的是干净错误，不是崩溃', async () => {
  const link = new FishLink({ log: quietLog, getConfig: () => ({ serialPort: '' }) })
  await link.offline('没口')
  // index.mjs 的 playWav 会在 isOnline 前抛错；协议层这里只保证 request 不炸
  const r = await link.request(CMD.AUDIO_STREAM_START, Buffer.alloc(8))
  assert.equal(r.ok, false)
  assert.ok(typeof r.message === 'string')
})

// ---------- 2. 串口打不开（端口不存在 / 被占用） ----------

await t('openTransport 抛错：保持 offline 且原因里带原始错误', async () => {
  const link = makeLink({
    openTransport: async () => { throw new Error('Error: No such file or directory, cannot open COM99') },
  })
  const r = await link.connect()
  assert.equal(r.ok, false)
  assert.equal(link.state, STATE.OFFLINE)
  assert.match(link.reason, /打不开串口 FAKE/)
  assert.match(link.reason, /COM99/)
})

await t('serialport 没装：原因提示去 npm install serialport@13', async () => {
  const link = makeLink({
    openTransport: async () => {
      throw new Error('serialport 没装好（在模块目录里 npm install serialport@13）：Cannot find package')
    },
  })
  const r = await link.connect()
  assert.equal(r.ok, false)
  assert.match(r.message, /npm install serialport@13/)
})

// ---------- 3. 正常链路 ----------

await t('设备应答复：connect 成功，ping/version/status 全通', async () => {
  const link = makeLink({ mode: 'ack' })
  try {
    const c = await link.connect()
    assert.equal(c.ok, true)
    assert.equal(link.state, STATE.ONLINE)
    assert.equal((await link.ping()).ok, true)
    assert.equal((await link.getVersion()).ok, true)
    assert.equal((await link.getStatus()).ok, true)
    const st = link.stats()
    assert.ok(st.bytesTx > 0)
    assert.ok(st.bytesRx > 0)
    assert.equal(st.port, 'FAKE')
  } finally { await link.disconnect() }
})

await t('SEQ 逐帧递增（1,2,3…），回绕到 0', async () => {
  const link = makeLink({ mode: 'ack' })
  try {
    await link.connect()
    const port = link.transport
    port.sent.length = 0
    await link.ping(); await link.ping(); await link.ping()
    const seqs = port.sent.map((b) => b[4])
    assert.deepEqual(seqs, [seqs[0], (seqs[0] + 1) & 0xff, (seqs[0] + 2) & 0xff])
    link.seq = 0xfe
    port.sent.length = 0
    await link.ping(); await link.ping()
    assert.deepEqual(port.sent.map((b) => b[4]), [0xff, 0x00]) // 回绕
  } finally { await link.disconnect() }
})

await t('NAK（P1 固件的 ERR_UNSUPPORTED）原样透出，不当崩溃', async () => {
  const link = makeLink({ mode: 'nak' })
  try {
    await link.connect() // connect 里带一次 ping，会失败但 connect 仍返回 ok:true
    const r = await link.request(CMD.TEXT_SHOW, Buffer.from('hi'))
    assert.equal(r.ok, false)
    assert.equal(r.code, ERR.ERR_UNSUPPORTED)
    assert.match(r.error, /该期未实现/)
  } finally { await link.disconnect() }
})

// ---------- 4. 设备不应答：超时 + 重传 + 判链路断 ----------

await t('设备不应答：300ms 超时 + 重传 3 次共写 4 帧（同一 SEQ）', async () => {
  const link = makeLink({ mode: 'silent' })
  await link.connect()                    // 内部 ping 会失败 → silent
  const port = link.transport
  port.sent.length = 0
  const t0 = Date.now()
  const r = await link.request(CMD.PING)
  const cost = Date.now() - t0
  assert.equal(r.ok, false)
  assert.ok(r.timeout, '应标记 timeout')
  assert.equal(port.sent.length, 4, `应发 4 帧（1 + 3 重传），实际 ${port.sent.length}`)
  const seqs = new Set(port.sent.map((b) => b[4]))
  assert.equal(seqs.size, 1, '重传必须沿用同一个 SEQ')
  assert.ok(cost >= 1150 && cost < 2600, `总耗时应在 4×300ms 左右，实际 ${cost}ms`)
  await link.disconnect()
})

await t('连续失败后自动判链路断开并降级 offline（不崩模块）', async () => {
  const link = makeLink({ mode: 'silent' })
  try {
    await link.connect()          // 内部 ping 失败 → silent
    assert.equal(link.state, STATE.SILENT)
    const results = []
    for (let i = 0; i < 5; i++) results.push(await link.request(CMD.PING, Buffer.alloc(0), { retries: 0 }))
    assert.ok(results.every((r) => r.ok === false))
    assert.equal(link.state, STATE.OFFLINE, '连续失败应掉到 offline')
    assert.equal(link.transport, null, '传输层应已关闭')
  } finally { await link.dispose?.() }
})

await t('串口开着但设备不回：状态是 silent，reason 可读', async () => {
  const link = makeLink({ mode: 'silent' })
  try {
    await link.connect()
    assert.equal(link.state, STATE.SILENT)
    assert.match(link.reason, /设备没回应/)
  } finally { await link.disconnect() }
})

// ---------- 5. 上行帧分发 ----------

await t('上行 0xA5 → onAudio，0xA6 → onLevel，0xA0 → onEvent', async () => {
  const got = { audio: [], level: [], event: [] }
  const link = makeLink({
    mode: 'ack',
    onAudio: (p) => got.audio.push(p),
    onLevel: (v) => got.level.push(v),
    onEvent: (f) => got.event.push(f.cmd),
  })
  try {
    await link.connect()
    const feed = (buf) => link._onData(buf)
    const pcm = Buffer.from([0x01, 0x00, 4, 0x00, 0xaa, 0xbb, 0xcc, 0xdd])   // u16 seq + u16 len + PCM
    feed(encodeFrame(EVT.AUDIO_REC_DATA, 1, pcm))
    feed(encodeFrame(EVT.AUDIO_LEVEL, 2, Buffer.from([0x7f])))
    feed(encodeFrame(EVT.BUTTON, 3, Buffer.from([0, 1])))
    assert.equal(got.audio.length, 1)
    assert.deepEqual([...got.audio[0]], [...pcm])
    assert.deepEqual(got.level, [0x7f])
    assert.deepEqual(got.event, [EVT.BUTTON])
  } finally { await link.disconnect() }
})

await t('未对应的帧不污染在途请求（忽略而不是错配）', async () => {
  const link = makeLink({ mode: 'ack' })
  try {
    await link.connect()
    // SEQ 对不上：不算本次请求的应答（R22 之后 SEQ 是唯一关联凭据）
    const pendingSeq = (link.seq + 1) & 0xff
    link._onData(encodeFrame(0x7e, (pendingSeq + 5) & 0xff, Buffer.from([0x00])))
    // 旧规则遗留的 CMD|0x80 帧也不再当应答
    link._onData(encodeFrame(0x81, pendingSeq, Buffer.from([0x00])))
    const r = await link.ping()
    assert.equal(r.ok, true)
  } finally { await link.disconnect() }
})

// ---------- R22：应答码 0x7E/0x7F，SEQ 关联，0xA0–0xA6 归自发帧 ----------

/** 等挂起请求真正建立（request 是队列串行的，起手时还没占位）。 */
async function waitPending(link) {
  for (let i = 0; i < 200 && !link.pending; i++) await new Promise((r) => setTimeout(r, 1))
  assert.ok(link.pending, '请求应该已经挂起')
  return link.pending.seq
}

await t('R22：ACK/NAK 按 SEQ 匹配；SEQ 不符的 0x7E 不结束请求', async () => {
  const link = makeLink({ mode: 'silent' })
  try {
    await link.connect()                       // 内部 ping 无应答 → silent
    const p = link.ping({ quiet: true })        // 起一个在途请求
    const seq = await waitPending(link)
    // 先喂一个 SEQ 错的 ACK：不能结束在途请求
    link._onData(encodeFrame(0x7e, (seq + 1) & 0xff, Buffer.from([0x00])))
    assert.ok(link.pending, 'SEQ 不符的 ACK 不应清掉挂起请求')
    // 再喂正确 SEQ 的 ACK
    link._onData(encodeFrame(0x7e, seq, Buffer.from([0x00, 0x2a])))
    const r = await p
    assert.equal(r.ok, true)
    assert.deepEqual([...r.data], [0x2a])
  } finally { await link.disconnect() }
})

await t('R22：NAK(0x7F) 带错误码透出，且不当超时', async () => {
  const link = makeLink({ mode: 'silent' })
  try {
    await link.connect()
    const p = link.request(CMD.TEXT_SHOW, Buffer.from('hi'))
    const seq = await waitPending(link)
    link._onData(encodeFrame(0x7f, seq, Buffer.from([ERR.ERR_UNSUPPORTED])))
    const r = await p
    assert.equal(r.ok, false)
    assert.equal(r.code, ERR.ERR_UNSUPPORTED)
    assert.match(r.error, /该期未实现/)
  } finally { await link.disconnect() }
})

await t('R22：0xA5 录音帧在在途请求期间不被误判为应答', async () => {
  const got = { audio: [] }
  const link = makeLink({ mode: 'silent', onAudio: (p) => got.audio.push(Buffer.from(p)) })
  try {
    await link.connect()
    const p = link.ping({ quiet: true })        // 挂起 PING
    const seq = await waitPending(link)
    const pcm = Buffer.from([0x01, 0x00, 4, 0x00, 0xaa, 0xbb, 0xcc, 0xdd])
    // 关键：0xA5 用同一个 SEQ，旧规则下会被当成 AUDIO_REC_STOP 的应答
    link._onData(encodeFrame(EVT.AUDIO_REC_DATA, seq, pcm))
    assert.equal(got.audio.length, 1, '0xA5 必须走音频回调')
    assert.deepEqual([...got.audio[0]], [...pcm])
    assert.ok(link.pending, '0xA5 不应结束挂起请求')
    link._onData(encodeFrame(0x7e, seq, Buffer.from([0x00])))
    assert.equal((await p).ok, true)
  } finally { await link.disconnect() }
})

await t('R22：0xF0–0xFF 用户自定义段回 NAK(ERR_UNSUPPORTED) 门禁可被识别', async () => {
  const link = makeLink({ mode: 'silent' })
  try {
    await link.connect()
    const p = link.request(0xf3, Buffer.alloc(0))   // 厂商自定义命令
    const seq = await waitPending(link)
    link._onData(encodeFrame(0x7f, seq, Buffer.from([ERR.ERR_UNSUPPORTED])))
    const r = await p
    assert.equal(r.ok, false)
    assert.equal(r.code, ERR.ERR_UNSUPPORTED)
  } finally { await link.disconnect() }
})

// ---------- 6. 断线 / 重连 ----------

await t('disconnect 后再 request 返回离线而不是挂住', async () => {
  const link = makeLink({ mode: 'ack' })
  await link.connect()
  await link.disconnect('手动断开')
  const r = await link.request(CMD.PING)
  assert.equal(r.ok, false)
  assert.equal(link.state, STATE.OFFLINE)
})

await t('关掉 autoConnect 时不会挂重连定时器', async () => {
  const link = makeLink({ mode: 'ack', config: { autoConnect: false } })
  await link.connect()
  await link.disconnect()
  assert.equal(link.reconnectTimer, null)
})

await t('autoConnect 打开且端口打不开时会排一次重连（不再无限抛错）', async () => {
  let attempts = 0
  const link = makeLink({
    config: { autoConnect: true, reconnectMs: 1000 },
    openTransport: async () => { attempts++; throw new Error('打不开') },
  })
  await link.connect()
  assert.equal(attempts, 1)
  assert.ok(link.reconnectTimer, '应排上重连定时器')
  await link.dispose()
  assert.equal(link.reconnectTimer, null, 'dispose 应清掉重连')
})

// ---------- 7. 播放路径的降级（不依赖真实设备） ----------

await t('AUDIO_STREAM_* 全链路：设备应答时 START/DATA/STOP 顺序正确', async () => {
  const link = makeLink({ mode: 'ack' })
  try {
    await link.connect()
    const port = link.transport
    port.sent.length = 0
    await link.request(CMD.AUDIO_STREAM_START, Buffer.alloc(8))
    for (let i = 0; i < 3; i++) await link.request(CMD.AUDIO_STREAM_DATA, Buffer.alloc(512), { retries: 0 })
    await link.request(CMD.AUDIO_STREAM_STOP)
    const cmds = port.sent.map((b) => b[3])
    assert.deepEqual(cmds, [
      CMD.AUDIO_STREAM_START, CMD.AUDIO_STREAM_DATA, CMD.AUDIO_STREAM_DATA, CMD.AUDIO_STREAM_DATA, CMD.AUDIO_STREAM_STOP,
    ])
    assert.equal(port.sent[1].readUInt16LE(5), 512, '分片载荷必须是 512 字节')
  } finally { await link.disconnect() }
})

await t('dispose resolves pending writes and waits for transport closure', async () => {
  const ft = fakeTransport()
  const link = new FishLink({ getConfig: () => ({ serialPort: 'VIRTUAL-AQUAFISH' }), log: quietLog })
  link._injectTransport = async () => ft
  await link.connect()
  ft.write = () => new Promise(() => {})
  let close
  ft.close = () => new Promise((resolve) => { close = resolve })
  const request = link.request(CMD.PING)
  const stream = link.streamSend(CMD.AUDIO_STREAM_DATA, Buffer.alloc(4))
  await new Promise((r) => setImmediate(r))
  const disposal = link.dispose()
  let done = false
  disposal.then(() => { done = true })
  assert.equal((await request).offline, true)
  assert.equal((await stream).offline, true)
  assert.equal(done, false)
  close()
  await disposal
  assert.equal(done, true)
})

console.log(`\noffline.test: ${pass} passed`)
