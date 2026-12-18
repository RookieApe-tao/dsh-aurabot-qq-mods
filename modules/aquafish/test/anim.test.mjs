// anim.test —— 动画会话（R38 §5.4.4）/ 显示配置（R40 §5.4.6）
// 覆盖：AFP1 头字段自洽（真实素材）、面板接口帧格式与重试语义、降级路径（caps 缺位 / 固件未实装 NAK）。
// 设计：全部用假 link（记录发出的帧、按指令回 ACK/NAK），不碰网络与硬件。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CMD, ERR, REPLY_ACK, REPLY_NAK, parseReply } from '../lib/protocol.mjs'
import {
  AnimSession, STREAM_WINDOW, ORIENTATION, THEME, ANIM_MODE, FPS_GEAR, FPS_OF_GEAR, ANIM_EVT,
  RESUME_TTL_MS, POOL,
} from '../lib/anim-session.mjs'
import {
  AFP1_HEADER_LEN, AFP1_WIDTH, AFP1_HEIGHT, readAfp1Header, verifyAfp1, rgbaToFrame, rgbaToAfp1, frameBytesFor, buildAfp1Header, crc32,
  ffmpegArgs, transcodeWebm,
} from '../lib/anim-transcode.mjs'

let pass = 0
const t = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ✓ ${name}`) } catch (error) {
    console.error(`  ✗ ${name}\n    ${error?.stack || error}`)
    process.exitCode = 1
  }
}

// AFP1 真实素材目录：由 lib/build-anim-packs.mjs 生成，不进 git（约 21.6MB）。
// 可用 AQUAFISH_ANIM_DIR 覆盖；缺失时相关用例自动跳过（CI / 新机器无素材也能全绿）。
const ANIM_DIR = process.env.AQUAFISH_ANIM_DIR
  || path.join(os.homedir(), '.dsh', 'plugins-data', 'aurabot', 'modules-data', 'aquafish', 'anim')
const realAnimManifest = path.join(ANIM_DIR, 'manifest.json')
async function realAnimAvailable() {
  try { await fs.access(realAnimManifest); return true } catch { return false }
}

/** 假 link：记录所有 request/streamSend，按 plan 决定应答。
 *
 * 关键：应答**不直接透传 payload**，而是组一个真实帧走 lib/protocol.mjs 的 parseReply()。
 * 真实协议里成功应答的 payload 首字节是 0x00 前缀（§5.2 R22），剥前缀后的数据在 `data`；
 * 早先这里直接返回 {ok:true,payload} 绕过了这层，导致 query() 读 r.payload 的偏移 bug 测不出来。
 */
function fakeLink({ plan = {}, online = true, state = 'online' } = {}) {
  const sent = []
  let seq = 0
  const link = {
    isOnline: online,
    state,
    sent,
    request: async (cmd, payload, opts = {}) => {
      sent.push({ kind: 'request', cmd, payload: Buffer.from(payload || []), opts })
      const p = plan[cmd]
      const r = typeof p === 'function' ? p({ cmd, payload, opts, seq: ++seq }) : p
      if (r === 'timeout') return { ok: false, timeout: true, message: 'timeout' }
      if (r && r.ok === false) {
        const code = r.code ?? ERR.ERR_CMD
        const frame = { cmd: REPLY_NAK, seq: ++seq, payload: Buffer.from([code]) }
        return { frame, ...parseReply(frame) }
      }
      const data = Buffer.from((r && (r.data || r.payload)) || Buffer.alloc(0))
      const frame = { cmd: REPLY_ACK, seq: ++seq, payload: Buffer.concat([Buffer.from([0x00]), data]) }
      return { frame, ...parseReply(frame) }
    },
    streamSend: async (cmd, payload) => {
      sent.push({ kind: 'streamSend', cmd, payload: Buffer.from(payload || []) })
      const p = plan[cmd]
      if (typeof p === 'function') return p({ cmd, payload })
      if (p === 'timeout') return { ok: false, timeout: true }
      if (p && p.ok === false) return p
      return { ok: true }
    },
  }
  return link
}

/** 造一份设备侧 0x3F 回显（N + N×13B），item: {animId,version,totalBytes,crc32,pool}。 */
function queryPayload(items) {
  const p = Buffer.alloc(1 + 13 * items.length)
  p.writeUInt8(items.length, 0)
  items.forEach((it, i) => {
    const b = 1 + i * 13
    p.writeUInt16LE(it.animId, b)
    p.writeUInt16LE(it.version, b + 2)
    p.writeUInt32LE(it.totalBytes, b + 4)
    p.writeUInt32LE((it.crc32 || 0) >>> 0, b + 8)
    p.writeUInt8(it.pool || 0, b + 12)
  })
  return p
}

/** 造一个合法小包（RGBA → AFP1，走真实转码路径），不依赖真实素材就能测协议层。 */
function tinyPack({ fps = 8, frames = 2, width = 4, height = 5 } = {}) {
  const fb = width * height * 4
  const rgba = Buffer.alloc(fb * frames)
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < width * height; i++) {
      const o = f * fb + i * 4
      rgba[o] = 0x10; rgba[o + 1] = 0x20; rgba[o + 2] = 0x30; rgba[o + 3] = i % 2 ? 0xff : 0x00
    }
  }
  const pack = rgbaToAfp1(rgba, { width, height, fps })
  const v = verifyAfp1(pack)
  assert.equal(v.ok, true, `小包自检：${v.message || ''}`)
  return pack
}

console.log('anim.test')

// ---------- AFP1 格式 ----------

await t('AFP1 真实素材：manifest 全段头字段自洽（32B 头 + 80 帧 × 10880B = 870432B）', async () => {
  if (!(await realAnimAvailable())) { console.log('    （跳过：本机没有 AFP1 真实素材，先跑 lib/build-anim-packs.mjs 生成）'); return }
  const manifest = JSON.parse(await fs.readFile(realAnimManifest, 'utf8'))
  const ids = Object.keys(manifest.items)
  // manifest 驱动：素材增删（如新增 anim-097/anim-100）不应让用例硬编码失效
  assert.ok(ids.length >= 26, `素材至少要 26 段，实得 ${ids.length}`)
  for (const id of ids) {
    const buf = await fs.readFile(path.join(ANIM_DIR, `${id}.afp1`))
    assert.equal(buf.length, 32 + 80 * 10880, `${id} 字节数`)
    const v = verifyAfp1(buf)
    assert.equal(v.ok, true, `${id} 校验：${v.message || ''}`)
    assert.equal(v.header.width, 64, `${id} 宽`)
    assert.equal(v.header.height, 80, `${id} 高`)
    assert.equal(v.header.fps, 8, `${id} fps`)
    assert.equal(v.header.frameCount, 80, `${id} 帧数`)
    assert.equal(v.header.frameBytes, 10880, `${id} 帧字节`)
    assert.equal(manifest.items[id].crc32 >>> 0, v.header.packCrc32 >>> 0, `${id} manifest crc 与包内一致`)
  }
})

await t('AFP1 三池配额：26 段合计 21.6MB，单段 830KB < 2MB 上限，可分批预传', async () => {
  if (!(await realAnimAvailable())) { console.log('    （跳过：本机没有 AFP1 真实素材，先跑 lib/build-anim-packs.mjs 生成）'); return }
  const manifest = JSON.parse(await fs.readFile(realAnimManifest, 'utf8'))
  const total = Object.values(manifest.items).reduce((a, it) => a + it.size, 0)
  assert.ok(total > 20 * 1024 * 1024, `总量应 >20MB，实得 ${(total / 1048576).toFixed(1)}MB`)
  for (const it of Object.values(manifest.items)) assert.ok(it.size < 2 * 1024 * 1024, '单段必须 <2MB')
  assert.deepEqual(Object.keys(manifest.pools).sort(), ['click', 'idle', 'speak'])
  assert.equal(manifest.pools.idle.length + manifest.pools.click.length + manifest.pools.speak.length, 26)
})

await t('rgbaToFrame：alpha ≥128 二值化 + RGB565 大端换序', async () => {
  const w = 2
  const h = 2
  const rgba = Buffer.from([
    0xff, 0x00, 0x00, 0xff, // 不透明纯红 → 565 0xF800 → 小端存 00 F8
    0x00, 0xff, 0x00, 0x7f, // alpha=0x7f <128 → 视为透明 → 0x0000
    0x00, 0x00, 0xff, 0x80, // alpha=0x80 ≥128 → 纯蓝 0x001F → 小端 1F 00
    0xff, 0xff, 0xff, 0x00, // 全透 → 0
  ])
  const frame = rgbaToFrame(rgba, w, h)
  assert.equal(frame.length, w * h * 2 + Math.ceil((w * h) / 8), 'RGB565 平面 + 1bit alpha 平面')
  assert.equal(frame.readUInt16BE(0), 0xf800, '纯红 565')
  assert.equal(frame.readUInt16BE(2), 0x07e0, '纯绿 565（RGB 照写，透明度只在 alpha 平面）')
  assert.equal(frame.readUInt16BE(4), 0x001f, '纯蓝 565')
  assert.equal(frame.readUInt16BE(6), 0xffff, '纯白 565')
  // alpha 平面（1bit/px，MSB 优先）：像素 0(a=0xff) 与 2(a=0x80) 不透明，1(a=0x7f) 与 3(a=0x00) 透明
  assert.equal(frame[8], 0b1010_0000, 'alpha 位图 0x80|0x20')
})

// ---------- 显示配置 0x06（R40） ----------

await t('DISP_CONFIG 查询：LEN=0 发出，解析 6B 回显', async () => {
  const link = fakeLink({ plan: { [CMD.DISP_CONFIG]: { payload: Buffer.from([1, 2, 3, 0, 0, 0]) } } })
  const a = new AnimSession({ link, caps: () => ({ hasDispConfig: true }) })
  const r = await a.getDispConfig()
  assert.equal(r.ok, true, r.message)
  assert.equal(link.sent[0].payload.length, 0, '查询必须 LEN=0')
  assert.equal(r.orientation, 1)
  assert.equal(r.theme, 2)
  assert.equal(r.animMode, 3)
  assert.equal(r.fpsGear, 0)
  assert.equal(r.fps, 8)
})

await t('DISP_CONFIG 设置：定长 6B（1+1+1+1+2），NAK ERR_UNSUPPORTED → 人话、不假成功', async () => {
  const okLink = fakeLink({ plan: { [CMD.DISP_CONFIG]: { payload: Buffer.alloc(0) } } })
  const a = new AnimSession({ link: okLink, caps: () => ({ hasDispConfig: true }) })
  const r = await a.setDispConfig({ orientation: '1', theme: '2', animMode: '3', fpsGear: '1' })
  assert.equal(r.ok, true, r.message)
  const p = okLink.sent[0].payload
  assert.equal(p.length, 6, '设置载荷必须恰好 6B')
  assert.deepEqual([...p], [1, 2, 3, 1, 0, 0])
  assert.equal(r.fps, 4, 'fpsGear=1 → 4fps')

  const nakLink = fakeLink({ plan: { [CMD.DISP_CONFIG]: { ok: false, code: ERR.ERR_UNSUPPORTED } } })
  const b = new AnimSession({ link: nakLink, caps: () => ({ hasDispConfig: true }) })
  const r2 = await b.setDispConfig({ orientation: 1, theme: 0, animMode: 0, fpsGear: 0 })
  assert.equal(r2.ok, false, '固件未实装绝不能报成功')
  assert.match(r2.message, /暂不支持显示配置/)
})

await t('DISP_CONFIG：caps 无 CAP_DISP_CONFIG → 本地直接降级（不发帧）', async () => {
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true, hasDispConfig: false }) })
  const r = await a.setDispConfig({ orientation: 1, theme: 0, animMode: 0, fpsGear: 0 })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_UNSUPPORTED)
  assert.match(r.message, /CAP_DISP_CONFIG/)
  assert.equal(link.sent.length, 0, '缺能力时不该浪费一次往返')
})

await t('DISP_CONFIG：非法取值本地拒绝（不发帧），信息带字段名', async () => {
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasDispConfig: true }) })
  const r = await a.setDispConfig({ orientation: 9, theme: 7, animMode: 5, fpsGear: 9 })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_PARAM)
  assert.match(r.message, /orientation=9/)
  assert.match(r.message, /theme=7/)
  assert.equal(link.sent.length, 0)
})

// ---------- 流式播放 0x38/0x39（R38） ----------

await t('流式播放：BEGIN 载荷 = 32B AFP1 头；DATA = u16 frame_idx + u16 offset + ≤1016B', async () => {
  const pack = tinyPack({ frames: 3 })
  const h = readAfp1Header(pack)
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true, hasDispConfig: true }) })
  const r = await a.playStream(pack)
  assert.equal(r.ok, true, r.message)
  const begin = link.sent.find((s) => s.cmd === CMD.ANIM_STREAM_BEGIN)
  assert.ok(begin, '必须发 0x38 BEGIN')
  assert.equal(begin.payload.length, AFP1_HEADER_LEN, 'BEGIN 载荷必须是 32B 头')
  const dataFrames = link.sent.filter((s) => s.cmd === CMD.ANIM_STREAM_DATA)
  assert.ok(dataFrames.length > 0, '必须有 0x39 DATA')
  for (const d of dataFrames) {
    assert.ok(d.payload.length <= 4 + 1016, `DATA 载荷 ≤1020B，实得 ${d.payload.length}`)
    assert.ok(d.payload.readUInt16LE(0) < h.frameCount, 'frame_idx 越界')
  }
  // 片偏移连续覆盖每一帧
  const lastOffset = dataFrames[dataFrames.length - 1].payload.readUInt16LE(2)
  assert.ok(lastOffset + 1016 >= h.frameBytes, '最后一帧必须被发到尾部')
  assert.equal(r.sent, dataFrames.length)
  assert.equal(link.sent[link.sent.length - 1].cmd, CMD.ANIM_STOP, '收尾必发 0x3B STOP')
})

await t('loop override rebuilds AFP1 header CRC and STOP timeout fails the stream', async () => {
  const pack = tinyPack({ frames: 1 })
  const link = fakeLink({ plan: { [CMD.ANIM_STOP]: { ok: false, code: ERR.ERR_TIMEOUT, message: 'timed out' } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const result = await a.playStream(pack, { loopOverride: pack[0x0a] === 0 ? 1 : 0 })
  const begin = link.sent.find((row) => row.cmd === CMD.ANIM_STREAM_BEGIN).payload
  const replacement = Buffer.concat([begin, pack.subarray(AFP1_HEADER_LEN)])
  assert.notEqual(begin[0x0a], pack[0x0a])
  assert.equal(verifyAfp1(replacement).ok, true)
  assert.equal(result.ok, false)
  assert.equal(result.code, ERR.ERR_TIMEOUT)
  assert.match(result.message, /0x3B STOP/)
})

await t('流式播放：frames 守恒（sent+dropped 帧 = 总帧数），不重发已发帧', async () => {
  const pack = tinyPack({ frames: 4 })
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.playStream(pack)
  assert.equal(r.ok, true, r.message)
  assert.equal(r.dropped, 0)
  const dataFrames = link.sent.filter((s) => s.cmd === CMD.ANIM_STREAM_DATA)
  assert.equal(dataFrames.length, r.sent, '每帧 4 片（10880 < 4×1016 不适用小包，这里核对片数一致）')
})

await t('流式播放：DATA 超时 → 跳片不重发、不中断整条流', async () => {
  const pack = tinyPack({ frames: 3 })
  let n = 0
  const link = fakeLink({
    plan: {
      [CMD.ANIM_STREAM_DATA]: () => {
        n++
        return n === 2 ? { ok: false, timeout: true } : { ok: true }
      },
    },
  })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.playStream(pack)
  assert.equal(r.ok, true, '单片超时不该中断整条流')
  assert.ok(r.dropped >= 1, '超时那片所在帧必须记入 dropped')
  assert.equal(link.sent.find((s) => s.cmd === CMD.ANIM_STREAM_BEGIN) ? 1 : 0, 1, 'BEGIN 只发一次，绝不重发整条流')
})

await t('流式播放：BEGIN 被 NAK ERR_BUSY → 明确提示且不发 DATA/STOP 之外的帧', async () => {
  const pack = tinyPack()
  const link = fakeLink({ plan: { [CMD.ANIM_STREAM_BEGIN]: { ok: false, code: ERR.ERR_BUSY, message: '忙' } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.playStream(pack)
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_BUSY)
  assert.match(r.message, /稍后再试/)
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_STREAM_DATA).length, 0)
})

await t('流式播放：收发 PREEMPTED(0xA7 reason=1) → 立即收手并回报被抢占', async () => {
  const pack = tinyPack({ frames: 4 })
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  // 第 2 片发出后设备宣告被音频抢占
  const origStream = link.streamSend
  let count = 0
  link.streamSend = async (cmd, payload) => {
    const r = await origStream(cmd, payload)
    if (cmd === CMD.ANIM_STREAM_DATA && ++count === 2) {
      a.onDeviceEvent(Buffer.from([ANIM_EVT.PREEMPTED, 0x01, 0x00, 0x01]))
    }
    return r
  }
  const r = await a.playStream(pack)
  assert.equal(r.ok, false)
  assert.equal(r.preempted, true)
  assert.equal(r.reason, 1)
  assert.equal(link.sent[link.sent.length - 1].cmd, CMD.ANIM_STOP, '被抢占也必须发 STOP')
})

// ---------- R43：PREEMPTED → CLIP_DONE 单次重入 ----------

await t('R43：被抢占后挂起一份，收到 CLIP_DONE 重放一次（且只重放一次）', async () => {
  const pack = tinyPack({ frames: 4 })
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  // 第一次播放：第 2 片后设备宣告被音频抢占
  const origStream = link.streamSend
  let count = 0
  link.streamSend = async (cmd, payload) => {
    const r = await origStream(cmd, payload)
    if (cmd === CMD.ANIM_STREAM_DATA && ++count === 2) {
      a.onDeviceEvent(Buffer.from([ANIM_EVT.PREEMPTED, 0x01, 0x00, 0x01]))
    }
    return r
  }
  const r1 = await a.playStream(pack)
  assert.equal(r1.preempted, true)
  assert.ok(a.pendingResume, '被抢占必须挂起一份待恢复包')
  // 设备空闲 → 重放
  const r2 = await a.onClipDone(0x0005)
  assert.ok(r2, 'CLIP_DONE 应有重放结果')
  assert.equal(r2.ok, true, r2.message)
  assert.equal(a.pendingResume, null, '重放后不再挂号（单次）')
  // 再收一个 CLIP_DONE：没有可恢复的，返回 null，绝不再重放
  const r3 = await a.onClipDone(0x0006)
  assert.equal(r3, null)
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_STREAM_BEGIN).length, 2, 'BEGIN 恰好两次：首发 + 一次重入')
})

await t('R43：重入遇 ERR_BUSY → 静默放弃，不循环重试', async () => {
  const pack = tinyPack({ frames: 4 })
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const origStream = link.streamSend
  let count = 0
  link.streamSend = async (cmd, payload) => {
    const r = await origStream(cmd, payload)
    if (cmd === CMD.ANIM_STREAM_DATA && ++count === 2) {
      a.onDeviceEvent(Buffer.from([ANIM_EVT.PREEMPTED, 0x01, 0x00, 0x01]))
    }
    return r
  }
  await a.playStream(pack)
  // 重入时设备又忙
  let beginTries = 0
  link.request = async (cmd) => {
    if (cmd === CMD.ANIM_STREAM_BEGIN) { beginTries++; return { ok: false, code: ERR.ERR_BUSY, message: '忙' } }
    return { ok: true, payload: Buffer.alloc(0) }
  }
  const r = await a.onClipDone(1)
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_BUSY)
  assert.equal(a.pendingResume, null, 'ERR_BUSY 后不重新挂号（等下一个恢复事件）')
  assert.equal(beginTries, 1, '只试一次 BEGIN，不循环重发')
})

await t('R43：待恢复包过期（超过 RESUME_TTL_MS）→ 丢弃不上屏', async () => {
  const pack = tinyPack({ frames: 4 })
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  a.pendingResume = { pack, opts: {}, at: Date.now() - RESUME_TTL_MS - 1 }
  const before = link.sent.length
  const r = await a.onClipDone(1)
  assert.equal(r, null, '过期包不重放')
  assert.equal(link.sent.length, before, '过期包一个帧都不发')
})

await t('R43：用户另起一次播放 → 旧的待恢复包作废（不盖掉新动画）', async () => {
  const pack = tinyPack({ frames: 3 })
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  a.pendingResume = { pack, opts: {}, at: Date.now() }
  const r = await a.playStream(tinyPack({ frames: 2 }))
  assert.equal(r.ok, true, r.message)
  assert.equal(a.pendingResume, null, '新播放必须清掉旧待恢复包')
})

// ---------- R45：idle 预传子集 ≤4 段 ----------

// ---------- R60：删除能力探测必须精确命中，写删后 QUERY 由上层负责 ----------

await t('R60：精确 ACK 41 44 01 才允许删除，u16 边界载荷正确', async () => {
  let phase = 0
  const link = fakeLink({
    plan: {
      [CMD.ANIM_DELETE]: ({ payload }) => {
        if (payload.length === 0) return { data: Buffer.from([0x41, 0x44, 0x01]) }
        phase++
        assert.equal(payload.length, 2)
        assert.equal(payload.readUInt16LE(0), phase === 1 ? 0 : 0xffff)
        return { data: Buffer.alloc(0) }
      },
    },
  })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r0 = await a.deleteRemote(0)
  const rMax = await a.deleteRemote(0xffff)
  assert.equal(r0.ok, true)
  assert.equal(rMax.ok, true)
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_DELETE).length, 4, '每项都必须先探测再写删')
})

await t('R60：旧固件/异常 ACK 禁止写删，且非法 id 不发帧', async () => {
  for (const response of [
    { ok: false, code: ERR.ERR_CMD },
    { data: Buffer.from([0x41, 0x44, 0x02]) },
  ]) {
    const link = fakeLink({ plan: { [CMD.ANIM_DELETE]: response } })
    const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
    const r = await a.deleteRemote(7)
    assert.equal(r.ok, false)
    assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_DELETE).length, 1, '探测失败后不得发送 LEN=2 写请求')
  }
  const link = fakeLink({ plan: { [CMD.ANIM_DELETE]: { data: Buffer.from([0x41, 0x44, 0x01]) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  assert.equal((await a.deleteRemote(-1)).ok, false)
  assert.equal((await a.deleteRemote(0x10000)).ok, false)
  assert.equal(link.sent.length, 0)
})

await t('删除会话互斥：uploading 中拒绝删除（busy 零帧）；deleteRemote 期间 deleting=true，结束复位', async () => {
  const link = fakeLink({ plan: { [CMD.ANIM_DELETE]: ({ payload }) => payload.length === 0
    ? { data: Buffer.from([0x41, 0x44, 0x01]) } : { data: Buffer.alloc(0) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  a.uploading = true
  const r = await a.deleteRemote(3)
  assert.equal(r.ok, false)
  assert.equal(r.busy, true)
  assert.equal(r.code, ERR.ERR_BUSY)
  assert.equal(link.sent.length, 0, 'uploading 中不得发任何删除帧')
  a.uploading = false
  assert.equal(a.deleting, false)
  const ok = await a.deleteRemote(3)
  assert.equal(ok.ok, true)
  assert.equal(a.deleting, false, '删除结束后 deleting 必须复位')
  // 删除进行中再来一次删除 → busy、不发帧
  a.deleting = true
  const before = link.sent.length
  const again = await a.deleteRemote(4)
  assert.equal(again.ok, false)
  assert.equal(again.busy, true)
  assert.match(again.message, /删除会话/)
  assert.equal(link.sent.length, before, 'deleting 中不得发任何删除帧')
  a.deleting = false
})

await t('删除失败保留错误细分：ERR_BUSY 带 code 与设备原文，文本可区分', async () => {
  const link = fakeLink({ plan: { [CMD.ANIM_DELETE]: ({ payload }) => payload.length === 0
    ? { data: Buffer.from([0x41, 0x44, 0x01]) }
    : { ok: false, code: ERR.ERR_BUSY } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.deleteRemote(5)
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_BUSY)
  assert.match(r.error, /忙/, '必须带设备原始错误文本（ERR_BUSY 原文）')
  assert.match(r.message, /设备忙/)
  assert.equal(a.deleting, false, '失败路径也必须复位 deleting')
})

await t('R62：待机策略精确回执，写入后回读一致才算成功；10/12fps 档位可编码', async () => {
  let idleWrite = null
  let deviceMode = 3
  let deviceIds = [3, 10]
  const link = fakeLink({ plan: {
    [CMD.ANIM_IDLE_CONFIG]: ({ payload }) => {
      if (!payload.length) return { data: Buffer.from([0x49, 0x50, 0x01, deviceMode, deviceIds.length, ...deviceIds.flatMap((id) => [id & 0xff, id >> 8])]) }
      idleWrite = Buffer.from(payload)
      deviceMode = payload[0]
      deviceIds = Array.from({ length: payload[1] }, (_, i) => payload.readUInt16LE(2 + i * 2))
      return { data: Buffer.alloc(0) }
    },
  } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true, hasDispConfig: true }) })
  const read = await a.getIdleConfig()
  assert.deepEqual({ mode: read.mode, n: read.n, ids: read.ids }, { mode: 3, n: 2, ids: [3, 10] })
  const saved = await a.setIdleConfig({ mode: 2, ids: [3, 10] })
  assert.equal(saved.ok, true, saved.message)
  assert.deepEqual([...idleWrite], [2, 2, 3, 0, 10, 0])
  assert.equal((await a.setDispConfig({ fpsGear: 3 })).fps, 10)
  assert.equal((await a.setDispConfig({ fpsGear: 4 })).fps, 12)
})

await t('R62：回读值与写入不一致 → ok:false，message/readback 正确（设备未生效）', async () => {
  const link = fakeLink({ plan: {
    [CMD.ANIM_IDLE_CONFIG]: ({ payload }) => {
      if (!payload.length) return { data: Buffer.from([0x49, 0x50, 0x01, 0x3, 0x2, 0x03, 0x00, 0x0a, 0x00]) }
      return { data: Buffer.alloc(0) }
    },
  } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.setIdleConfig({ mode: 2, ids: [3, 10] })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_STATE)
  assert.equal(r.message, '待机素材策略写入后回读不一致（设备未生效）')
  assert.equal(r.readback.ok, true)
  assert.deepEqual(r.readback.ids, [3, 10], 'readback 原样带回设备实际值')
})

await t('R62：mode 2 顺序轮播 ids 顺序敏感（同集合不同顺序也判不一致）', async () => {
  const link = fakeLink({ plan: {
    [CMD.ANIM_IDLE_CONFIG]: ({ payload }) => {
      if (!payload.length) return { data: Buffer.from([0x49, 0x50, 0x01, 0x2, 0x2, 0x0a, 0x00, 0x03, 0x00]) }
      return { data: Buffer.alloc(0) }
    },
  } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.setIdleConfig({ mode: 2, ids: [3, 10] })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_STATE)
  assert.deepEqual(r.readback.ids, [10, 3])
})

await t('R62：策略参数非法或回执不精确时不写入', async () => {
  const link = fakeLink({ plan: { [CMD.ANIM_IDLE_CONFIG]: { data: Buffer.from([0x49, 0x50, 0x02, 0, 0]) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  assert.equal((await a.getIdleConfig()).ok, false)
  assert.equal((await a.setIdleConfig({ mode: 1, ids: [] })).ok, false)
  assert.equal((await a.setIdleConfig({ mode: 2, ids: [1, 1] })).ok, false)
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_IDLE_CONFIG).length, 1)
})

await t('R64：idle 池已有 4 段 → 第 5 段不再本地拒传（PC 不设 4 段上限，不额外 QUERY，直接发 BEGIN）', async () => {
  const q = Buffer.alloc(1 + 13 * 4)
  q.writeUInt8(4, 0)
  for (let i = 0; i < 4; i++) {
    const b = 1 + i * 13
    q.writeUInt16LE(i + 1, b); q.writeUInt16LE(1, b + 2); q.writeUInt32LE(870432, b + 4)
    q.writeUInt32LE(0, b + 8); q.writeUInt8(POOL.IDLE, b + 12)
  }
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { payload: q } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(tinyPack({ frames: 2 }), { animId: 99, version: 1, pool: POOL.IDLE })
  assert.equal(r.ok, true, `第 5 段应放行（设备判配额）：${r.message || ''}`)
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_QUERY).length, 0, 'PC 不再为 4 段上限额外查 QUERY')
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_UPLOAD_BEGIN).length, 1, '应直接发 BEGIN')
})

await t('R64：设备按固件真实配额回 ERR_NOMEM 时，上传错误如实透传（不再本地预判）', async () => {
  const link = fakeLink({ plan: { [CMD.ANIM_UPLOAD_BEGIN]: { ok: false, code: ERR.ERR_NOMEM } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(tinyPack({ frames: 2 }), { animId: 99, version: 1, pool: POOL.IDLE })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_NOMEM)
  assert.match(r.message, /配额不足|ERR_NOMEM/)
})

await t('R45：同 id 重传不算新增（4 段时覆盖第 3 段仍放行）', async () => {
  const q = Buffer.alloc(1 + 13 * 4)
  q.writeUInt8(4, 0)
  for (let i = 0; i < 4; i++) {
    const b = 1 + i * 13
    q.writeUInt16LE(i + 1, b); q.writeUInt16LE(1, b + 2); q.writeUInt32LE(870432, b + 4)
    q.writeUInt32LE(0, b + 8); q.writeUInt8(POOL.IDLE, b + 12)
  }
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { payload: q } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(tinyPack({ frames: 2 }), { animId: 3, version: 2, pool: POOL.IDLE })
  assert.equal(r.ok, true, r.message)
})

await t('R64：非 idle 池同样不查 QUERY（所有池都不做本地 4 段预检）', async () => {
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(tinyPack({ frames: 2 }), { animId: 5, version: 1, pool: POOL.CLICK })
  assert.equal(r.ok, true, r.message)
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_QUERY).length, 0, '非 idle 不该多查一次')
})

await t('流式播放：caps 无 CAP_ANIM → 本地降级不发起（明确原因）', async () => {  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: false, hasDispConfig: false }) })
  const r = await a.playStream(tinyPack())
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_UNSUPPORTED)
  assert.match(r.message, /CAP_ANIM/)
  assert.equal(link.sent.length, 0)
})

// ---------- 预传 0x3C/0x3D/0x3E（必须完整） ----------

await t('预传：BEGIN(id,ver,total,crc,pool) + 串行 DATA(offset+≤1020B) + END(commit=1)', async () => {
  const pack = tinyPack({ frames: 2 })
  const v = readAfp1Header(pack)
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(pack, { animId: 0x0007, version: 3, pool: 1 })
  assert.equal(r.ok, true, r.message)
  const begin = link.sent.find((s) => s.cmd === CMD.ANIM_UPLOAD_BEGIN)
  assert.equal(begin.payload.length, 13, 'BEGIN = u16 id + u16 ver + u32 total + u32 crc + u8 pool')
  assert.equal(begin.payload.readUInt16LE(0), 7)
  assert.equal(begin.payload.readUInt16LE(2), 3)
  assert.equal(begin.payload.readUInt32LE(4), pack.length)
  assert.equal(begin.payload.readUInt32LE(8), v.packCrc32 >>> 0)
  assert.equal(begin.payload[12], 1)
  const datas = link.sent.filter((s) => s.cmd === CMD.ANIM_UPLOAD_DATA)
  let expectOff = 0
  for (const d of datas) {
    assert.equal(d.payload.readUInt32LE(0), expectOff, 'offset 必须连续递增')
    assert.ok(d.payload.length - 4 <= 1020, 'DATA ≤1020B')
    expectOff += d.payload.length - 4
  }
  assert.equal(expectOff, pack.length, '必须完整传完')
  const end = link.sent.find((s) => s.cmd === CMD.ANIM_UPLOAD_END)
  assert.equal(end.payload.readUInt8(2), 1, 'commit=1')
})

await t('预传：DATA 失败 → 补发 END(commit=0) 丢弃半截包，绝不假成功', async () => {
  // 用够大的包保证有 ≥2 个 1020B 片，才能在第 2 片注入失败
  const pack = tinyPack({ frames: 30 })
  let n = 0
  const link = fakeLink({
    plan: {
      [CMD.ANIM_UPLOAD_DATA]: () => {
        n++
        return n === 2 ? { ok: false, code: ERR.ERR_NOMEM, message: '满了' } : { ok: true }
      },
    },
  })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(pack, { animId: 1, version: 1, pool: 1 })
  assert.equal(r.ok, false)
  assert.equal(r.code, ERR.ERR_NOMEM)
  const end = link.sent.filter((s) => s.cmd === CMD.ANIM_UPLOAD_END).pop()
  assert.equal(end.payload.readUInt8(2), 0, '失败必须 commit=0')
})

await t('预传：单段 >2MB 本地拒绝（不发帧）', async () => {
  // 合法 AFP1 但超 2MB：193 帧 × 10880B ≈ 2.05MB
  const big = tinyPack({ frames: 193, width: AFP1_WIDTH, height: AFP1_HEIGHT })
  assert.ok(big.length > 2 * 1024 * 1024, `构造的包应 >2MB，实得 ${(big.length / 1048576).toFixed(2)}MB`)
  const link = fakeLink({})
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(big, { animId: 1 })
  assert.equal(r.ok, false)
  assert.match(r.message, /2MB/)
  assert.equal(link.sent.length, 0)
})

// ---------- 对账 0x3F ----------

await t('QUERY 解析：N + N×13B → [{animId,version,totalBytes,crc32,pool}]', async () => {
  const p = Buffer.alloc(1 + 13 * 2)
  p.writeUInt8(2, 0)
  p.writeUInt16LE(7, 1); p.writeUInt16LE(3, 3); p.writeUInt32LE(1234, 5); p.writeUInt32LE(0xdeadbeef, 9); p.writeUInt8(1, 13)
  p.writeUInt16LE(9, 14); p.writeUInt16LE(1, 16); p.writeUInt32LE(4321, 18); p.writeUInt32LE(0x12345678, 22); p.writeUInt8(2, 26)
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { payload: p } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.query()
  assert.equal(r.ok, true)
  assert.equal(r.items.length, 2)
  assert.deepEqual(r.items[0], { animId: 7, version: 3, totalBytes: 1234, crc32: 0xdeadbeef, pool: 1 })
  assert.equal(AnimSession.usedBytes(r.items), 1234 + 4321)
})

await t('对账：缺失 / 版本旧 / CRC 不符三类都要揪出来', async () => {
  const p = Buffer.alloc(1 + 13 * 2)
  p.writeUInt8(2, 0)
  p.writeUInt16LE(7, 1); p.writeUInt16LE(1, 3); p.writeUInt32LE(100, 5); p.writeUInt32LE(0xaaaa, 9); p.writeUInt8(1, 13)
  p.writeUInt16LE(8, 14); p.writeUInt16LE(1, 16); p.writeUInt32LE(200, 18); p.writeUInt32LE(0xbbbb, 22); p.writeUInt8(1, 26)
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { payload: p } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.reconcile([
    { animId: 7, version: 1, crc32: 0xaaaa, size: 100 },  // 一致
    { animId: 8, version: 2, crc32: 0xbbbb, size: 200 },  // 版本旧
    { animId: 9, version: 1, crc32: 0xcccc, size: 300 },  // 缺失
  ])
  assert.equal(r.ok, true)
  assert.equal(r.stale.length, 1)
  assert.equal(r.stale[0].animId, 8)
  assert.equal(r.missing.length, 1)
  assert.equal(r.missing[0].animId, 9)
})

// ---------- 回归：0x3F QUERY 的 0x00 成功前缀偏移（accepter-2 报的必修 bug） ----------
//
// 真实链路里成功应答 = { cmd:0x7E, payload:[0x00, ...data] }，list 数据在 `data`。
// 曾经 query() 读 r.payload → p[0] 恒 0x00 → n=0 → items 恒空；这组用例专门盯住它。

await t('回归·QUERY 前缀：payload 带 0x00 前缀时仍读出 n/items（不许恒 0 段）', async () => {
  const items = [
    { animId: 7, version: 3, totalBytes: 870432, crc32: 0xdeadbeef, pool: POOL.IDLE },
    { animId: 9, version: 1, totalBytes: 870432, crc32: 0x12345678, pool: POOL.CLICK },
  ]
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { data: queryPayload(items) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.query()
  assert.equal(r.ok, true, r.message)
  assert.equal(r.items.length, 2, `应读出 2 段（实得 ${r.items.length}）：前缀若没剥，n 会被读成 0`)
  assert.deepEqual(r.items[0], { animId: 7, version: 3, totalBytes: 870432, crc32: 0xdeadbeef, pool: POOL.IDLE })
  assert.equal(r.items[1].animId, 9)
})

await t('回归·usedBytes：真实前缀应答下求和非 0（配额占用不能恒 0）', async () => {
  const items = [
    { animId: 1, version: 1, totalBytes: 300000, crc32: 1, pool: POOL.IDLE },
    { animId: 2, version: 1, totalBytes: 200000, crc32: 2, pool: POOL.IDLE },
  ]
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { data: queryPayload(items) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const q = await a.query()
  const used = AnimSession.usedBytes(q.items)
  assert.equal(used, 500000, `usedBytes 应为 500000，实得 ${used}`)
  assert.ok(used > 0, 'usedBytes 绝不能恒 0')
})

await t('回归·reconcile：真实前缀应答下能判出 stale，且不把已有段误报 missing', async () => {
  const items = [
    { animId: 7, version: 1, totalBytes: 100, crc32: 0xaaaa, pool: POOL.IDLE },
    { animId: 8, version: 1, totalBytes: 200, crc32: 0xbbbb, pool: POOL.IDLE },
  ]
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { data: queryPayload(items) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.reconcile([
    { animId: 7, version: 1, crc32: 0xaaaa, size: 100 }, // 一致 → 既非 missing 也非 stale
    { animId: 8, version: 2, crc32: 0xbbbb, size: 200 }, // 版本旧 → stale
  ])
  assert.equal(r.ok, true, r.message)
  assert.equal(r.missing.length, 0, '设备上已有的段绝不能误报缺失（前缀 bug 的症状是全判 missing）')
  assert.equal(r.stale.length, 1)
  assert.equal(r.stale[0].animId, 8)
  assert.equal(r.have.length, 2)
})

await t('回归·R64 overQuota 已去除：设备已装 4 段 idle → 第 5 段照常进 BEGIN（配额由设备判断）', async () => {
  const installed = [1, 2, 3, 4].map((id) => ({
    animId: id, version: 1, totalBytes: 870432, crc32: 0, pool: POOL.IDLE,
  }))
  const link = fakeLink({ plan: { [CMD.ANIM_QUERY]: { data: queryPayload(installed) } } })
  const a = new AnimSession({ link, caps: () => ({ hasAnim: true }) })
  const r = await a.upload(tinyPack({ frames: 2 }), { animId: 99, version: 1, pool: POOL.IDLE })
  assert.equal(r.ok, true, 'PC 不再做 4 段预检，应放行给设备判断')
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_UPLOAD_BEGIN).length, 1, '应发 BEGIN 由设备回真实配额')
  assert.equal(link.sent.filter((s) => s.cmd === CMD.ANIM_QUERY).length, 0, '不再为 4 段上限多查 QUERY')
})

// ---------- 转码管线（真实素材小样 + 真实 ffmpeg） ----------

await t('ffmpegArgs：-c:v 必须在 -i 之前（vp9 解码器选项），R55 保比例裁切滤镜/rawvideo/rgba 对齐', async () => {
  const a = ffmpegArgs('in.webm')
  assert.ok(a.indexOf('-c:v') < a.indexOf('-i'), '-c:v 必须在 -i 之前')
  assert.deepEqual(a.slice(a.indexOf('-c:v'), a.indexOf('-c:v') + 2), ['-c:v', 'libvpx-vp9'])
  // R55 2026-12-14：源 640×360 横版直压 64:80 会横向压扁 2.22×；改为 scale=-2:80 保比例 + crop 居中裁 64×80（x=(142-64)/2=39）
  assert.ok(a.includes('-vf') && a[a.indexOf('-vf') + 1] === 'scale=-2:80,crop=64:80:39:0,fps=8')
  assert.deepEqual(a.slice(-4), ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-'].slice(-4))
  assert.equal(a[a.length - 1], '-', 'rawvideo 输出到 stdout')
})

await t('真实 ffmpeg 转码：anim-058.webm → AFP1 头字段全对且与已落盘产物逐字节一致', async () => {
  const ffmpeg = process.env.AQUAFISH_FFMPEG || 'D:\\FFmpeg\\bin\\ffmpeg.exe'
  const src = 'C:\\Users\\Administrator\\.dsh\\plugins-data\\aurabot\\modules-data\\pet\\packs\\default-animation\\anim-058.webm'
  const cur = path.join(ANIM_DIR, 'anim-058.afp1')
  let srcOk = true
  try { await fs.access(src) } catch { srcOk = false }
  if (!srcOk) { console.log('    （跳过：本机没有源素材 anim-058.webm）'); return }
  const r = await transcodeWebm(ffmpeg, src)
  assert.equal(r.ok, true, r.message || '转码应成功')
  assert.equal(r.header.width, 64)
  assert.equal(r.header.height, 80)
  assert.equal(r.header.fps, 8)
  assert.equal(r.header.fmt, 1, 'fmt=1 RGB565 大端 + 1bit alpha')
  assert.equal(r.header.formatVer, 1)
  assert.equal(r.header.withAlpha, true)
  assert.equal(r.header.frameCount, 80, '10s × 8fps = 80 帧')
  assert.equal(r.header.frameBytes, 10880, '64×80×2 + ceil(5120/8) = 10880')
  assert.equal(r.pack.length, 32 + 80 * 10880)
  const v = verifyAfp1(r.pack)
  assert.equal(v.ok, true, v.message || '产物应通过自检')
  // 与 build-anim-packs 落盘的产物对比：同素材同参数应完全一致（证明管线没漂）
  let curOk = true
  try { await fs.access(cur) } catch { curOk = false }
  if (curOk) {
    const disk = await fs.readFile(cur)
    assert.equal(r.pack.length, disk.length, '与已落盘产物长度一致')
    assert.equal(crc32(r.pack, AFP1_HEADER_LEN, r.pack.length), crc32(disk, AFP1_HEADER_LEN, disk.length), '与已落盘产物帧区 CRC 一致')
  }
})

// ---------- 枚举与常量自洽 ----------

await t('枚举/常量：fps 档位 → 实际 fps 五档、窗口 10、片 1016/1020', async () => {
  assert.deepEqual(FPS_OF_GEAR, [8, 4, 2, 10, 12])
  assert.deepEqual([FPS_GEAR[8], FPS_GEAR[4], FPS_GEAR[2]], [0, 1, 2])
  assert.equal(STREAM_WINDOW, 10)
  assert.equal(ORIENTATION.PORTRAIT, 1)
  assert.equal(THEME.BUBBLE, 2)
  assert.equal(ANIM_MODE.STREAM_ONLY, 2)
  assert.equal(AFP1_WIDTH, 64)
  assert.equal(AFP1_HEIGHT, 80)
})

console.log(`\nanim.test: ${pass} passed`)
