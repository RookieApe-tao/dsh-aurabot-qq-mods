// 协议层单测：帧编解码 / CRC / 解析 / 音频分片。
// 跑法：node test/protocol.test.mjs    （不需要串口，也不需要 serialport）
import assert from 'node:assert/strict'
import {
  FrameParser, encodeFrame, crc16, parseReply, isReplyTo, isReplyCmd,
  decodeVersion, decodeStatus, decodeRecData, CMD, EVT, ERR, MAX_PAYLOAD,
  VERSION_LEN_LEGACY, VERSION_LEN_TRANSITIONAL, VERSION_LEN_CURRENT, CAP,
  TEXT_WHO, utf8ByteLength, cutUtf8Safe, splitDisplayText,
} from '../lib/protocol.mjs'
import { parseWav, encodeWav, chunkPcm, paceMsFor, Recorder } from '../lib/audio.mjs'

let pass = 0
const t = (name, fn) => {
  fn()
  pass++
  console.log(`  ok  ${name}`)
}

console.log('protocol.test')

// ---------- CRC16-CCITT-FALSE ----------

t('CRC16 标准校验向量 "123456789" = 0x29B1', () => {
  assert.equal(crc16(Buffer.from('123456789', 'ascii')), 0x29b1)
})

t('CRC16 空输入 = init 0xFFFF', () => {
  assert.equal(crc16(Buffer.alloc(0)), 0xffff)
})

// ---------- 组帧 / 解帧 ----------

t('encodeFrame 头字段与长度正确', () => {
  const f = encodeFrame(CMD.PING, 0x2a)
  assert.equal(f[0], 0xaa)
  assert.equal(f[1], 0x55)
  assert.equal(f[2], 0x01)          // PROTO_VER
  assert.equal(f[3], 0x01)          // CMD.PING
  assert.equal(f[4], 0x2a)          // SEQ
  assert.equal(f.readUInt16LE(5), 0)
  assert.equal(f.length, 7 + 2)
  assert.equal(f.readUInt16LE(7), crc16(f, 2, 7))
})

t('encodeFrame → FrameParser 往返（带载荷）', () => {
  const payload = Buffer.from([1, 2, 3, 250])
  const p = new FrameParser()
  const frames = p.push(encodeFrame(CMD.SERVO_SET, 7, payload))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].cmd, CMD.SERVO_SET)
  assert.equal(frames[0].seq, 7)
  assert.deepEqual([...frames[0].payload], [1, 2, 3, 250])
})

t('载荷超上限拒绝组帧', () => {
  assert.throws(() => encodeFrame(CMD.PING, 1, Buffer.alloc(MAX_PAYLOAD + 1)), /超过上限/)
})

t('半帧分多次喂（逐字节）能拼出完整帧', () => {
  const buf = encodeFrame(CMD.GET_STATUS, 9, Buffer.from('hello'))
  const p = new FrameParser()
  let got = []
  for (const b of buf) got = got.concat(p.push(Buffer.from([b])))
  assert.equal(got.length, 1)
  assert.equal(got[0].payload.toString(), 'hello')
})

t('粘包：两帧一次喂都能解出', () => {
  const a = encodeFrame(CMD.PING, 1)
  const b = encodeFrame(CMD.GET_VERSION, 2)
  const p = new FrameParser()
  const frames = p.push(Buffer.concat([a, b]))
  assert.equal(frames.length, 2)
  assert.equal(frames[0].cmd, CMD.PING)
  assert.equal(frames[1].cmd, CMD.GET_VERSION)
})

t('前导垃圾字节能重新同步', () => {
  const p = new FrameParser()
  const frames = p.push(Buffer.concat([Buffer.from([0x00, 0x13, 0xaa]), encodeFrame(CMD.PING, 3)]))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].seq, 3)
  assert.ok(p.stats.resync > 0)
})

t('CRC 错只跳 1 字节重找同步头，后面的好帧不丢', () => {
  const bad = Buffer.from(encodeFrame(CMD.PING, 1))
  bad[bad.length - 1] ^= 0xff
  const good = encodeFrame(CMD.GET_STATUS, 2)
  const p = new FrameParser()
  const frames = p.push(Buffer.concat([bad, good]))
  assert.equal(p.stats.crcErrors, 1)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].cmd, CMD.GET_STATUS)
})

t('假同步头（长度非法）不卡死解析器', () => {
  // 造一个 SOF 后面跟着超大 LEN 的假头
  const junk = Buffer.from([0xaa, 0x55, 0x01, 0x03, 0x00, 0xff, 0xff])
  const p = new FrameParser()
  const frames = p.push(Buffer.concat([junk, encodeFrame(CMD.PING, 5)]))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].seq, 5)
})

// ---------- 应答判定 ----------

t('isReplyTo：只认 0x7E/0x7F 且 SEQ 必须一致（R22）', () => {
  // 正常应答：ACK/NAK + 请求的 SEQ
  assert.equal(isReplyTo({ cmd: 0x7e, seq: 7 }, { seq: 7 }), true)
  assert.equal(isReplyTo({ cmd: 0x7f, seq: 7 }, { seq: 7 }), true)
  // SEQ 不符不认（应答-请求唯一关联凭据就是 SEQ）
  assert.equal(isReplyTo({ cmd: 0x7e, seq: 8 }, { seq: 7 }), false)
  assert.equal(isReplyTo({ cmd: 0x7f, seq: 8 }, { seq: 7 }), false)
  // 旧规则 CMD|0x80 与旧别名 0xFE/0xFF 全部废止
  assert.equal(isReplyTo({ cmd: 0x81, seq: 7 }, { seq: 7 }), false)
  assert.equal(isReplyTo({ cmd: 0x83, seq: 7 }, { seq: 7 }), false)
  assert.equal(isReplyTo({ cmd: 0xfe, seq: 7 }, { seq: 7 }), false)
  assert.equal(isReplyTo({ cmd: 0xff, seq: 7 }, { seq: 7 }), false)
  // 上行自发帧不是应答（即使 SEQ 撞上挂起请求）
  assert.equal(isReplyTo({ cmd: 0xa5, seq: 7 }, { seq: 7 }), false)
  assert.equal(isReplyTo({ cmd: 0xa6, seq: 7 }, { seq: 7 }), false)
})

t('isReplyCmd / replyCmd 常量：0x7E、0x7F 为唯一应答码', () => {
  assert.equal(isReplyCmd(0x7e), true)
  assert.equal(isReplyCmd(0x7f), true)
  assert.equal(isReplyCmd(0x80), false)
  assert.equal(isReplyCmd(0xfe), false)
  assert.equal(isReplyCmd(0xff), false)
  assert.equal(isReplyCmd(CMD.PING), false)
  assert.equal(isReplyCmd(EVT.AUDIO_REC_DATA), false)   // 0xA5 音频帧不再被当成应答
  assert.equal(CMD.ACK, 0x7e)
  assert.equal(CMD.NAK, 0x7f)
})

t('parseReply：ACK 首字节 0x00 = 成功，data 去掉错误码', () => {
  const r = parseReply({ cmd: 0x7e, payload: Buffer.from([0x00, 0x11, 0x22]) })
  assert.equal(r.ok, true)
  assert.equal(r.code, 0)
  assert.deepEqual([...r.data], [0x11, 0x22])
})

t('parseReply：ACK 非 0 首字节 = 失败并带中文错误', () => {
  const r = parseReply({ cmd: 0x7e, payload: Buffer.from([ERR.ERR_BUSY]) })
  assert.equal(r.ok, false)
  assert.match(r.error, /忙/)
})

t('parseReply：NAK 帧一律失败', () => {
  const r = parseReply({ cmd: 0x7f, payload: Buffer.from([ERR.ERR_UNSUPPORTED]) })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_UNSUPPORTED)
})

t('parseReply：ACK 空载荷视为成功', () => {
  assert.equal(parseReply({ cmd: 0x7e, payload: Buffer.alloc(0) }).ok, true)
})

// ---------- 载荷解码 ----------

t('decodeVersion：文档示例那种无 0x00 前缀的 20 字节（01 00 00 01 + build[16]）', () => {
  const p = Buffer.concat([
    Buffer.from([1, 0, 0, 1]),                // major=1 minor=0 patch=0 proto=1
    Buffer.from('aufish-hw-1.0.0\0', 'ascii'),
  ])
  assert.equal(p.length, 20)
  const v = decodeVersion(p)
  assert.equal(v.fw, '1.0.0')
  assert.equal(v.proto, 1)
  assert.equal(v.build, 'aufish-hw-1.0.0')
})

t('decodeVersion：带 0x00 前缀的 21 字节（§5.2 口径）', () => {
  const build = Buffer.alloc(16, 0)
  build.write('fw', 0, 'ascii')
  const p = Buffer.concat([Buffer.from([0x00, 1, 0, 0, 1]), build])
  assert.equal(p.length, 21)
  const v = decodeVersion(p)
  assert.equal(v.fw, '1.0.0')
  assert.equal(v.proto, 1)
  assert.equal(v.build, 'fw')
})

// R15/R16：版本应答长度常量与 caps 位表

t('VERSION_LEN_* 三档：20 / 22 / 24，且 CAP 位值符合定案', () => {
  assert.equal(VERSION_LEN_LEGACY, 20)
  assert.equal(VERSION_LEN_TRANSITIONAL, 22)
  assert.equal(VERSION_LEN_CURRENT, 24)
  assert.equal(CAP.DISPLAY, 0x0001)
  assert.equal(CAP.CAMERA, 0x0002)
  assert.equal(CAP.CHASSIS, 0x0004)
  assert.equal(CAP.SERVO, 0x0008)
  assert.equal(CAP.AUDIO_OUT, 0x0010)
  assert.equal(CAP.MIC, 0x0020)
  assert.equal(CAP.KEY, 0x0040)
  assert.equal(CAP.NET, 0x0080)
  assert.equal(CAP.CLIP_STORE, 0x0100)
  assert.equal(CAP.PTT_AUTO, 0x0200)
  assert.equal(CAP.TOUCH, 0x0400)
  assert.equal(CAP.VENDOR, 0x4000)
})

t('decodeVersion：24 字节新载荷照样读出前 20 字节（板型/caps 由 board.mjs 管）', () => {
  const p = Buffer.concat([
    Buffer.from([2, 5, 1, 1]),
    Buffer.from('esp32s3-2026-12-08\0'.slice(0, 16), 'ascii'),
    Buffer.from([0x02, 0x01]),          // board_id=0x02, board_rev=1
    Buffer.from([0x81, 0x00]),          // caps=0x0081 → DISPLAY|NET
  ])
  assert.equal(p.length, 24)
  const v = decodeVersion(p)
  assert.equal(v.fw, '2.5.1')
  assert.equal(v.proto, 1)
})

t('decodeStatus：小端字段位置正确', () => {
  const p = Buffer.alloc(10)
  p.writeUInt16LE(4950, 0)   // vin 4.95 V
  p.writeInt8(-3, 2)         // -3 ℃
  p.writeUInt32LE(12345, 3)  // uptime
  p[7] = 0x02                // err flags
  p[8] = 1                   // link ok
  const s = decodeStatus(p)
  assert.equal(s.vinMv, 4950)
  assert.equal(s.tempC, -3)
  assert.equal(s.uptimeS, 12345)
  assert.equal(s.errFlags, 0x02)
  assert.equal(s.linkState, 1)
})

t('decodeRecData：u16 seq + u16 len + pcm（§5.4 / §11 R1）', () => {
  // 帧头 LEN = payload 字节数 = 4 + 4（PCM）；len 必须等于 LEN-4 = 4
  const p = Buffer.from([0x34, 0x12, 4, 0, 9, 8, 7, 6])
  const r = decodeRecData(p)
  assert.equal(r.ok, true)
  assert.equal(r.seq, 0x1234)
  assert.equal(r.len, 4)
  assert.deepEqual([...r.pcm], [9, 8, 7, 6])
})

t('decodeRecData：len ≠ 帧头 LEN-4 整帧丢弃（上行无 NAK）', () => {
  // 声称 len=4，实际只有 3 字节 PCM（帧头 LEN-4 = 3）
  const short = decodeRecData(Buffer.from([0x34, 0x12, 4, 0, 9, 8, 7]))
  assert.equal(short.ok, false)
  assert.equal(short.pcm.length, 0)
  assert.match(short.why, /len=4 .*LEN-4=3/)
  // 声称 len=2，实际 4 字节
  const long = decodeRecData(Buffer.from([0x34, 0x12, 2, 0, 9, 8, 7, 6]))
  assert.equal(long.ok, false)
  assert.equal(long.pcm.length, 0)
  // 载荷不足头部 4 字节
  assert.equal(decodeRecData(Buffer.from([0x34, 0x12, 4])).ok, false)
  // 512 B 大分片（u16 装得下，u8 装不下 → 这正是 R1 要改成 u16 的原因）
  const big = Buffer.concat([Buffer.from([1, 0, 0, 2]), Buffer.alloc(512, 0x5a)])
  const rb = decodeRecData(big)
  assert.equal(rb.ok, true)
  assert.equal(rb.len, 512)
  assert.equal(rb.pcm.length, 512)
})

t('decodeRecData：len 超出 1–1020 视为非法帧（R29 已把上行上限从 512 放宽到 1020）', () => {
  const zero = decodeRecData(Buffer.from([0x01, 0x00, 0, 0]))          // len=0
  assert.equal(zero.ok, false)
  const huge = decodeRecData(Buffer.concat([Buffer.from([1, 0, 0xfd, 0x03]), Buffer.alloc(1021)])) // len=1021，与 LEN-4 一致但超 1020 上限
  assert.equal(huge.ok, false)
  assert.match(huge.why, /超出 1–1020/)
  // 1020 本身合法（帧载荷上限 1024 - 4 B 头）
  const max = decodeRecData(Buffer.concat([Buffer.from([1, 0, 0xfc, 0x03]), Buffer.alloc(1020)]))
  assert.equal(max.ok, true, max.why)
  assert.equal(max.len, 1020)
  assert.equal(max.pcm.length, 1020)
})

// ---------- 音频 ----------

t('encodeWav → parseWav 往返', () => {
  const pcm = Buffer.alloc(3200, 1)          // 100 ms @16k/mono/16bit
  const wav = encodeWav(pcm, { rate: 16000, channels: 1, bits: 16 })
  const back = parseWav(wav)
  assert.equal(back.rate, 16000)
  assert.equal(back.channels, 1)
  assert.equal(back.bits, 16)
  assert.equal(back.data.length, 3200)
  assert.equal(back.durationMs, 100)
})

t('parseWav 拒绝非 WAV / 非 PCM', () => {
  assert.throws(() => parseWav(Buffer.alloc(64)), /不是标准的 WAV/)
  const bad = encodeWav(Buffer.alloc(64))
  bad.writeUInt16LE(3, 20)                   // audioFormat = 3 (float)
  assert.throws(() => parseWav(bad), /只支持 PCM/)
})

t('parseWav：data size 写错时按实际剩余兜底', () => {
  const wav = encodeWav(Buffer.alloc(400), { rate: 16000, channels: 1, bits: 16 })
  wav.writeUInt32LE(0, 40)                   // data 长度被写成 0
  assert.equal(parseWav(wav).data.length, 400)
})

t('chunkPcm：512 分片，尾片不超限', () => {
  const chunks = chunkPcm(Buffer.alloc(1300))
  assert.deepEqual(chunks.map((c) => c.length), [512, 512, 276])
  assert.equal(chunkPcm(Buffer.alloc(0)).length, 0)
  // 传入超大分片要求也被夹到 512
  assert.equal(chunkPcm(Buffer.alloc(1000), 4096)[0].length, 512)
})

t('paceMsFor：512 B @16k/mono/16bit ≈ 16 ms', () => {
  assert.equal(paceMsFor(512, { rate: 16000, channels: 1, bits: 16 }), 16)
})

// ---------- 上行录音拼装（Recorder） ----------

// 0xA5 载荷 = u16 seq + u16 len + PCM，len = 本片 PCM 字节数，且必须等于帧头 LEN-4
// （帧头 LEN 即 payload 字节数）。见 ARCHITECTURE.md §5.4 / §11 R1。
const recPayload = (seq, pcm) => {
  const head = Buffer.alloc(4)
  head.writeUInt16LE(seq & 0xffff, 0)
  head.writeUInt16LE(pcm.length, 2)
  return Buffer.concat([head, pcm])
}

t('Recorder：连续分片按序拼接，seq 连续时 dropped=0', () => {
  const rec = new Recorder({ dir: process.env.TEMP || '.', idleMs: 60000, log: { info() {}, warn() {} } })
  rec.start()
  for (let i = 0; i < 3; i++) rec.push(recPayload(i, Buffer.alloc(320, i + 1)))
  assert.equal(rec.bytes, 960)
  assert.equal(rec.state().dropped, 0)
  rec.active = false
  if (rec.timer) clearTimeout(rec.timer)
})

t('Recorder：seq 是 u16，0xFFFF→0x0000 回绕不算丢帧', () => {
  const rec = new Recorder({ dir: process.env.TEMP || '.', idleMs: 60000, log: { info() {}, warn() {} } })
  rec.start()
  rec.push(recPayload(0xfffe, Buffer.alloc(320)))
  rec.push(recPayload(0xffff, Buffer.alloc(320)))
  rec.push(recPayload(0x0000, Buffer.alloc(320)))
  assert.equal(rec.state().dropped, 0, '回绕不能被算成丢了 65536 帧')
  assert.equal(rec.bytes, 960)
  rec.active = false
  if (rec.timer) clearTimeout(rec.timer)
})

t('Recorder：seq 缺口补静音（ARCHITECTURE §4「缺帧直接补静音」）', () => {
  const rec = new Recorder({ dir: process.env.TEMP || '.', idleMs: 60000, log: { info() {}, warn() {} } })
  rec.start()
  rec.push(recPayload(0, Buffer.alloc(320, 0x7f)))
  rec.push(recPayload(3, Buffer.alloc(320, 0x7f)))   // 丢了 seq 1、2
  assert.equal(rec.state().dropped, 2)
  assert.equal(rec.bytes, 1280, '第一片 320 + 两片静音 640 + 第二片 320')
  const silence = rec.chunks[1]
  assert.equal(silence.length, 640)
  assert.ok(silence.every((b) => b === 0), '补齐的必须是静音 0x00')
  rec.active = false
  if (rec.timer) clearTimeout(rec.timer)
})

t('Recorder：缺口静音上限 1 秒，串口乱序不会撑爆内存', () => {
  const rec = new Recorder({ dir: process.env.TEMP || '.', idleMs: 60000, log: { info() {}, warn() {} } })
  rec.start()
  rec.push(recPayload(0, Buffer.alloc(320, 0x7f)))
  rec.push(recPayload(200, Buffer.alloc(320, 0x7f)))  // 缺 199 片 = 63680 B
  assert.equal(rec.state().dropped, 199)
  assert.equal(rec.bytes, 320 + 32000 + 320, '静音补到 1 秒就封顶，前后两片真实数据照算')
  rec.active = false
  if (rec.timer) clearTimeout(rec.timer)
})

t('Recorder：len 与帧头 LEN-4 不符的分片整帧丢弃并计入 badFrames', () => {
  const rec = new Recorder({ dir: process.env.TEMP || '.', idleMs: 60000, log: { info() {}, warn() {} } })
  rec.start()
  rec.push(recPayload(0, Buffer.alloc(320, 0x11)))
  // 坏帧：len 写成 999，与实际 PCM 长度不符
  const broken = Buffer.alloc(4 + 320)
  broken.writeUInt16LE(1, 0)
  broken.writeUInt16LE(999, 2)
  broken.fill(0x22, 4)
  rec.push(broken)
  assert.equal(rec.state().badFrames, 1, '错帧要计数')
  assert.equal(rec.bytes, 320, '坏帧的 PCM 不得进入录音缓冲')
  assert.equal(rec.nextSeq, 1, '坏帧不推进 seq 期望值，下一片仍按 seq=1 接')
  rec.active = false
  if (rec.timer) clearTimeout(rec.timer)
})

// ---------- R24：聊天页文本 0x30/0x31 与切句工具 ----------

t('R24：CMD.TEXT_SHOW=0x30 / CMD.TEXT_CLEAR=0x31 / TEXT_WHO 枚举', () => {
  assert.equal(CMD.TEXT_SHOW, 0x30)
  assert.equal(CMD.TEXT_CLEAR, 0x31)
  assert.equal(TEXT_WHO.OWNER, 0x00)
  assert.equal(TEXT_WHO.AI, 0x01)
  assert.equal(utf8ByteLength('你好'), 6)
})

t('R24：TEXT_SHOW 帧构造（who + UTF-8，LEN=1+字节数，FrameParser 可回解）', () => {
  const frame = encodeFrame(CMD.TEXT_SHOW, 7, Buffer.concat([Buffer.from([TEXT_WHO.AI]), Buffer.from('你好', 'utf8')]))
  assert.equal(frame[3], 0x30, 'CMD 位')
  assert.equal(frame[4], 7, 'SEQ 位')
  assert.equal(frame.readUInt16LE(5), 7, 'LEN = 1B who + 6B UTF-8')
  assert.deepEqual([...frame.subarray(7, 14)], [1, 0xe4, 0xbd, 0xa0, 0xe5, 0xa5, 0xbd], 'who=1 + 你好 的 UTF-8')
  const parsed = new FrameParser().push(frame)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].cmd, CMD.TEXT_SHOW)
  assert.equal(parsed[0].seq, 7)
  assert.equal(parsed[0].payload[0], TEXT_WHO.AI)
})

t('R24：LEN≤1024 边界——who+1023B 文本可发，who+1024B 文本 encodeFrame 拒发', () => {
  const ok = encodeFrame(CMD.TEXT_SHOW, 1, Buffer.concat([Buffer.from([TEXT_WHO.AI]), Buffer.alloc(1023, 0x61)]))
  assert.equal(ok.readUInt16LE(5), 1024, 'LEN 恰好 1024')
  assert.throws(() => encodeFrame(CMD.TEXT_SHOW, 1, Buffer.concat([Buffer.from([TEXT_WHO.AI]), Buffer.alloc(1024, 0x61)])), /超过上限/, '文本 1024B → 载荷 1025B 必须拒发')
})

t('R24：splitDisplayText——短文原样返回 / 1024B ASCII 切成 1023+1', () => {
  assert.deepEqual(splitDisplayText('你好'), ['你好'])
  const long = 'x'.repeat(1024)
  const parts = splitDisplayText(long)
  assert.equal(parts.length, 2)
  assert.equal(parts[0].length, 1023)
  assert.equal(parts[1].length, 1)
  assert.equal(parts.join(''), long, 'join 恒还原原文')
})

t('R24：splitDisplayText——句读边界优先（。！？!?；;\\n 留在本段末尾）', () => {
  const src = '第一句。第二句！第三句？第四句；第五句；\n第六句' + 'x'.repeat(1020)
  const parts = splitDisplayText(src)
  assert.equal(parts.join(''), src)
  for (const p of parts) assert.ok(utf8ByteLength(p) <= 1023, '每段 ≤1023B')
  assert.ok(/[。！？；;\n]$/.test(parts[0]), '切点落在句读/换行后（本例最后可用边界是 \\n）')
})

t('R24：splitDisplayText——无标点长文码点安全硬切（中文/emoji 不切坏）', () => {
  const cjk = '甲乙丙丁'.repeat(600) // 3B/字，1800B 无标点
  const p1 = splitDisplayText(cjk)
  assert.equal(p1.join(''), cjk)
  for (const p of p1) assert.ok(utf8ByteLength(p) <= 1023)
  const emoji = '😀'.repeat(600) // 4B/字，2400B
  const p2 = splitDisplayText(emoji)
  assert.equal(p2.join(''), emoji, 'emoji 按码点切，不产生半个字符')
  for (const p of p2) {
    assert.ok(utf8ByteLength(p) <= 1023)
    assert.ok(!/[\uDC00-\uDFFF]/.test(p[0]) , '段首不得是低代理项（半个 emoji）')
    assert.ok(!/[\uD800-\uDBFF]$/.test(p), '段尾不得是高代理项')
  }
})

t('R24：cutUtf8Safe 码点安全 + 自定义 maxBytes', () => {
  assert.equal(cutUtf8Safe('a你好b', 2), 'a', '你 是 3B，放不下就停在 a')
  assert.equal(cutUtf8Safe('a你好b', 4), 'a你')
  assert.equal(cutUtf8Safe('a你好b', 100), 'a你好b')
  const parts = splitDisplayText('甲'.repeat(50), 10) // 3B/字 → 每段最多 3 字 9B
  for (const p of parts) assert.ok(utf8ByteLength(p) <= 10)
  assert.equal(parts.join('').length, 50)
})

console.log(`\nprotocol.test: ${pass} passed`)
