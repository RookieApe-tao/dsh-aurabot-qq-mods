#!/usr/bin/env node
/**
 * 临时 e2e：真 relay(18099) + fish-sim + 真 aquafish 模块，验证
 *   ① 16k WAV 正常播完（节奏 16ms/片，不灌爆）
 *   ② 22050 WAV 直发 → 固件 NAK ERR_PARAM 拒流（PC 侧灯下黑，只在 toWav16 拦住）
 *   ③ ack-delay 300 + ack-drop 0.2 → 不中断、不重发整条流、STOP 照发
 * 用法：node test/tmp-e2e-fishsim.mjs
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import mod from '../index.mjs'
import { encodeWav } from '../lib/audio.mjs'
import { CMD } from '../lib/protocol.mjs'

const PORT = 18099
const TOKEN = 'e2e-module-token'
const DEV_ID = 'E2E001'
const RELAY = 'D:\\Project\\DaFeiYu\\aufish-relay\\src\\index.mjs'
const SIM = 'D:\\Project\\DaFeiYu\\tools\\fish-sim\\fish-sim.mjs'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
const ok = (n, cond, extra = '') => {
  results.push({ n, pass: !!cond })
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${n}${!cond && extra ? ` — ${extra}` : ''}`)
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aquafish-e2e-'))

function makeApi(settings) {
  const store = { settings: { ...settings }, routes: {}, tools: [], played: [], turns: [], logs: [] }
  const api = {
    id: 'aquafish', apiVersion: 3, version: '0.1.0',
    dir: path.join(tmpRoot, 'module'),
    log: {
      info: (m) => store.logs.push(`info ${m}`),
      warn: (m) => store.logs.push(`warn ${m}`),
      error: (m) => store.logs.push(`error ${m}`),
      debug: (m) => store.logs.push(`debug ${m}`),
    },
    config: () => ({}),
    settings: () => ({ ...store.settings }),
    saveSettings: (p) => { store.settings = { ...store.settings, ...p }; return { ...store.settings } },
    dataDir: (...p) => path.join(tmpRoot, 'modules-data', 'aquafish', ...p),
    tool: (b) => { store.tools.push(b); return () => {} },
    defineTool: (x) => x,
    context: () => () => {},
    rule: () => () => {},
    every: () => () => {},
    onDispose: () => () => {},
    route: (p, fn) => { store.routes[String(p)] = fn; return () => {} },
    use: () => ({}),
    has: () => false,
    isOwner: () => true,
    ownerChat: () => 'private:owner-1',
    sendText: async () => ({ ok: true }),
    core: { hub: { turnSendersAllOwner: () => true, sessions: () => ({}), runSystemTurn: async () => 'ok' } },
  }
  return { api, store }
}

/**
 * 就绪探测基础设施（治 flaky）：
 * 固定 sleep 在慢机器/端口尚未释放时会短了，快机器上又是白等。统一改成"轮询到条件成立"。
 */
async function waitFor(label, fn, { timeout = 8000, interval = 50 } = {}) {
  const t0 = Date.now()
  let last
  for (;;) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) { last = e }
    if (Date.now() - t0 > timeout) {
      throw new Error(`就绪等待超时（${timeout}ms）：${label}${last instanceof Error ? ` — ${last.message}` : ''}`)
    }
    await sleep(interval)
  }
}

/** relay 的 /healthz 报当前连接数（只用于测试就绪判断，不含业务信息）。 */
function relayPeers() {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/healthz', timeout: 1000 }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { body += c })
      res.on('end', () => {
        try { resolve(JSON.parse(body).peers | 0) } catch (e) { reject(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('healthz timeout')))
    req.on('error', reject)
  })
}

async function startRelay() {
  const p = spawn(process.execPath, [RELAY, '--port', String(PORT), '--host', '127.0.0.1', '--tokens', TOKEN, '--log-level', 'warn'], { stdio: ['ignore', 'pipe', 'pipe'] })
  await waitFor('relay /healthz 可访问（端口已监听）', async () => {
    const n = await relayPeers()
    return Number.isInteger(n)
  })
  return p
}

async function startSim(extraArgs = []) {
  const p = spawn(process.execPath, [SIM, '--url', `ws://127.0.0.1:${PORT}/aufish/v1`, '--token', TOKEN, '--device-id', DEV_ID, '--log-level', 'info', ...extraArgs], { stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  p.stdout.on('data', (d) => { log += d.toString() })
  p.stderr.on('data', (d) => { log += d.toString() })
  let exited = false
  p.on('exit', () => { exited = true })
  // 就绪判据：sim 自己打出"已连接（模拟器 device_id=…）"（见 fish-sim.mjs:504 的 ws 日志）。
  await waitFor('fish-sim 与 relay 建连成功', () => {
    if (exited) throw new Error(`fish-sim 提前退出，日志尾部：\n${log.slice(-600)}`)
    return /已连接（模拟器 device_id=/.test(log)
  })
  return { p, getLog: () => log }
}

/** 杀 sim 并**等连接真正释放**（原来只 sleep(600)，慢机器上会把重启用例拖成 flaky）。 */
async function stopSim(sim) {
  const { p } = sim
  // 记下杀之前的连接数（可能还挂着 PC 侧一条），杀完应严格变少 —— 比硬等 0 更耐前序用例的残留。
  const before = await relayPeers().catch(() => 0)
  if (p.exitCode === null && p.signalCode === null) {
    await new Promise((resolve) => {
      p.once('exit', resolve)
      p.kill()
      setTimeout(() => { try { p.kill('SIGKILL') } catch { /* 已退出 */ } }, 3000).unref?.()
    })
  }
  await waitFor('relay 侧该 sim 的连接已释放', async () => (await relayPeers()) < Math.max(before, 1), { timeout: 5000 })
}

/** 等模块连上设备（替代 sleep(2500)）。 */
async function waitOnline(ex, { timeout = 8000 } = {}) {
  return waitFor('aquafish 模块进入 ONLINE', () => (String(ex.status().state).toUpperCase() === 'ONLINE' ? true : false), { timeout })
}

const relay = await startRelay()
console.log('【relay】已起 127.0.0.1:' + PORT)

// ---------- 场景 1：16k WAV 正常播完 ----------
console.log('\n【场景 1】16 kHz WAV → 应该正常播完')
let sim = await startSim()
{
  const { api, store } = makeApi({
    transport: 'ws', wsUrl: `ws://127.0.0.1:${PORT}/aufish/v1`, deviceId: DEV_ID, deviceToken: TOKEN,
    autoConnect: true, defaultVolume: 80, paceRealtime: true,
  })
  const ex = mod.setup(api)
  await waitOnline(ex)
  ok('模块状态 ONLINE', String(ex.status().state).toUpperCase() === 'ONLINE', JSON.stringify(ex.status()))
  const pcm = Buffer.alloc(16000 * 2, 0x10) // 1s = 32000B = 63 片
  const t0 = Date.now()
  const r = await ex.playWav(encodeWav(pcm, { rate: 16000 }), { volume: 70 })
  const elapsed = Date.now() - t0
  ok('playWav ok', r.ok === true, JSON.stringify(r))
  ok('全部片发出（无跳过）', r.sent === r.chunks && r.skipped === 0, JSON.stringify({ sent: r.sent, skipped: r.skipped, chunks: r.chunks }))
  // 容差判据（2026-12-12 复测回归 + R41 深预灌；2026-12-14 尾裁修复修订——原上界 paceMs+400
  // 在新收尾下必假阴性：正常完成路径等设备自然播完（0xA1 CLIP_DONE）才 STOP（index.mjs:736-750，
  // 上限 STREAM_EOS_WAIT_MS=2000），fish-sim 按实时耗尽 1s 音频后才报 CLIP_DONE → elapsed≈1013ms）。
  // 改为「分区计时」（方案②，裁决 accepter-2/lead 2026-12-14）：
  //  ① EOS 等待单独断言：store.logs 里的「EOS 等待 Xms」必须走「设备自然播完 CLIP_DONE」路径
  //     （不是 2000ms 超时兜底），且 ≤1500ms（fish-sim 在音频耗尽点报 CLIP_DONE，
  //     末片→CLIP_DONE ≈ 音频时长−滴灌段 ≈ 800ms，实测 804）。
  //  ② 数据相位还原：elapsed ≈ 滴灌跨度 + EOS 等待 + STOP 往返 → dataSpan = elapsed − eosWaited
  //     ≈ 末片发送时刻。判据与原断言同口径（0.85×paceMs ~ paceMs+400），把「节奏回归」的
  //     检出能力原样保留；31ms 老粒度的精细检出仍由 module.test 的「片间隔中位≈16ms」用例专责。
  //  ③ 整体耗时语义：总耗时 ≈ 音频时长（fish-sim 实时消费 1s 才收尾，实时比 0.85~1.4x）。
  // 预灌深度 R55 起 = min(总片数, 52)（index.mjs LEAD_CHUNKS_MAX，历程 8→44→52）——
  // 本场景 63 片 → 预灌 52、滴灌 11 片 × 16ms = 176ms。别再写回 44（那是 R41 旧值）。
  const lead = Math.min(63, 52)
  const paceMs = (63 - lead) * 16
  const audioMs = Math.round(pcm.length / 32) // 16k·mono·16bit = 32B/ms → 1000ms
  const eosLine = store.logs.find((l) => l.includes('EOS 等待'))
  const eosMs = eosLine ? Number((/EOS 等待 (\d+)ms/.exec(eosLine) || [])[1]) : null
  ok(
    'EOS 等待走「设备自然播完 CLIP_DONE」路径（非 2s 超时兜底）',
    eosMs != null && eosMs <= 1500 && /设备自然播完/.test(eosLine || ''),
    `${eosLine || '（没有 EOS 日志行）'}`,
  )
  const dataSpan = elapsed - (eosMs ?? 0)
  ok(
    '滴灌段接近实时（dataSpan = elapsed − EOS 等待，预灌段之外 16ms/片）',
    dataSpan >= paceMs * 0.85 && dataSpan <= paceMs + 400,
    `dataSpan=${dataSpan}ms（elapsed=${elapsed} − eosWaited=${eosMs ?? 'n/a'}），滴灌段理论=${paceMs}ms（预灌 ${lead} 片）`,
  )
  ok(
    '整体耗时 ≈ 音频时长（含 EOS 等待，实时比 0.85~1.4x）',
    elapsed >= audioMs * 0.85 && elapsed <= audioMs + 400,
    `elapsed=${elapsed}ms 音频=${audioMs}ms`,
  )
  const simLog = sim.getLog()
  ok('sim 收到 START 且 fs=16000', /stream start fs=16000/.test(simLog), simLog.slice(-400))
  ok('sim 收到 STOP（正常退出路径）', /STREAM_STOP/.test(simLog))
  ok('PC 侧没有「跳过」告警', !store.logs.some((l) => l.includes('ACK 超时')))
  await ex.dispose?.()
  ex.dispose?.()
}
await stopSim(sim)

// ---------- 场景 2：22050 WAV 直发 → 固件拒流（ERR_PARAM） ----------
console.log('\n【场景 2】22.05 kHz WAV 直发（绕过 toWav16 的现场）→ 固件应 NAK ERR_PARAM')
sim = await startSim()
{
  const { api, store } = makeApi({
    transport: 'ws', wsUrl: `ws://127.0.0.1:${PORT}/aufish/v1`, deviceId: DEV_ID, deviceToken: TOKEN,
    autoConnect: true, defaultVolume: 80,
  })
  const ex = mod.setup(api)
  await waitOnline(ex)
  const pcm = Buffer.alloc(22050 * 2, 0x20) // 1s @22050
  const r = await ex.playWav(encodeWav(pcm, { rate: 22050 }), { volume: 70 })
  ok('playWav 失败（设备拒流）', r.ok === false, JSON.stringify(r))
  ok('报错文案含「开始播放失败」+ 参数错误说明', /开始播放失败/.test(r.message || '') && /参数/.test(r.message || ''), r.message)
  ok('PC 侧有 16k 告警日志', store.logs.some((l) => l.includes('不是 16 kHz 单声道')))
  ok('sim 记录拒流（fs!=16000 → NAK err=0x04）', /fs=22050/.test(sim.getLog()) && /err=0x04/.test(sim.getLog()), sim.getLog().slice(-500))
  ok('拒流后仍然发了 STOP（退出路径必发）', /STREAM_STOP/.test(sim.getLog()))
  ex.dispose?.()
}
await stopSim(sim)

// ---------- 场景 3：ack-delay 300 + ack-drop 0.2 → 不中断不重发 ----------
// 注：drop 率原为 0.1 —— 32 片全部"恰好没被丢"的概率 0.9^32 ≈ 3.4%，于是「有超时跳过」这条
// 断言本身就有 ~3% 的假阴性，是 5 跑 1 败的另一半原因（不只是就绪竞态）。改 0.2 后 0.8^32 ≈ 0.13%。
console.log('\n【场景 3】--ack-delay 300 --ack-drop 0.2 → 抖动容忍')
sim = await startSim(['--ack-delay', '300', '--ack-drop', '0.2'])
{
  const { api, store } = makeApi({
    transport: 'ws', wsUrl: `ws://127.0.0.1:${PORT}/aufish/v1`, deviceId: DEV_ID, deviceToken: TOKEN,
    autoConnect: true, defaultVolume: 80,
  })
  const ex = mod.setup(api)
  await waitOnline(ex)
  // 就绪复位（治 flaky，2026-12-13）：先用 0x26 AUDIO_STOP 把设备拉回非播放态。
  // 固件语义：0x26 在播放态 abort 并丢弃环内数据、非播放态恒回 ACK OK（幂等），
  // 所以这条复位在任何状态下都安全、重发也安全，用来清掉前序用例/上一次尝试残留的 PLAYING。
  // 复位要"确认空闲"而不是"发一次就算"：0x26 的 ACK 同样会被 --ack-drop 丢掉，
  // 只看单次结果会误判（实测 20 跑里有 5 次复位自身报超时，但设备其实已经 abort 了）。
  // 0x26 幂等 → 重发安全，所以这里循环到 ACK OK（最多 4 次）；仍失败也不阻塞用例，
  // 后续 playWav 的尝试循环还会再兜一次。
  const resetIdle = async () => {
    for (let i = 1; i <= 4; i++) {
      const rs = await ex.link.request(CMD.AUDIO_STOP, Buffer.alloc(0), { timeoutMs: 800 }).catch(() => ({ ok: false }))
      if (rs.ok) return true
      await sleep(120)
    }
    return false
  }
  await resetIdle()
  // 就绪探针：先握一次 GET_VERSION，确认 PC↔sim 的协议往返真的通了，再开始计时的播放用例。
  // （原来这里只 sleep(2500)：模拟器刚被重启时若模块尚未重连，首片会被丢进"无对端"，正是 flaky 源头。）
  const probe = await waitFor('GET_VERSION 往返成功', async () => {
    try {
      const r = await ex.link.request(CMD.GET_VERSION, Buffer.alloc(0), { retries: 0, timeoutMs: 1500 })
      return r.ok ? r : false
    } catch { return false }
  }, { timeout: 8000 })
  ok('就绪探针：GET_VERSION 往返成功', probe.ok === true, JSON.stringify(probe))
  const pcm = Buffer.alloc(16000, 0x30) // 0.5s = 16000B = 32 片
  // 已知真实竞态（已单独报 lead/architect-3，不是本用例要考的行为）：
  // --ack-drop 0.2 也会作用在 0x21 START 的 ACK 上（sim 的 _sendWithFault 只区分"是不是 ACK"）。
  // START 的 ACK 一丢，serial.mjs 按 §5.2「300ms 未应答重发同帧」重发 START —— 而设备此刻
  // 已经 state=PLAYING，重发必得 NAK ERR_BUSY(0x05)，playWav 就报「开始播放失败：忙…」。
  // 这是「START 应答丢失 + 重发」的产品级竞态（P≈drop 率），修法与协议裁定不在测试里；
  // 这里复位后重跑一次，让本用例只断言"滴灌+逐片 ACK 抖动容忍"这一件事。
  let r
  let elapsed = 0
  let logBase = 0
  for (let attempt = 1; attempt <= 3; attempt++) {
    await resetIdle()
    logBase = sim.getLog().length   // 只统计本次尝试之后的新日志（重跑时不能把上一轮的 START 算进来）
    const t0 = Date.now()
    r = await ex.playWav(encodeWav(pcm, { rate: 16000 }), { volume: 70 })
    elapsed = Date.now() - t0
    if (r.ok || !/忙/.test(r.message || '')) break
    console.log(`  （第 ${attempt} 次起跑撞上 START-ACK 丢包→重发→ERR_BUSY 的真实竞态，复位后重跑；见上方注释）`)
  }
  const simLog = sim.getLog().slice(logBase)
  const startCount = (simLog.match(/stream start fs=/g) || []).length
  ok('playWav 不中断（ok:true）', r.ok === true, JSON.stringify(r))
  ok('START 只发一次（没有重发整条流）', startCount === 1, `startCount=${startCount}`)
  ok('片数守恒 sent+skipped === chunks', r.sent + r.skipped === r.chunks, JSON.stringify({ sent: r.sent, skipped: r.skipped, chunks: r.chunks }))
  ok('有超时跳过（说明注入生效且被容忍）', r.skipped > 0, `skipped=${r.skipped}`)
  ok('链路仍在线（没被 4 次失败判死）', String(ex.status().state).toUpperCase() === 'ONLINE', JSON.stringify(ex.status()))
  ok('结尾照发 STOP', /STREAM_STOP/.test(simLog))
  // R26 后本项判据反转：改写前「发一片 await 一片」会被 300ms ACK 完全门控（32 片 ≥ 9.6s），
  // 那正是真机「语速特别慢」的机制。滴灌+窗口下应当明显快于串行等待，但仍不快于实时。
  // 阈值定在 9600ms = 串行等待的无丢包下界：注入 ack-drop 后串行会到 12s 以上，
  // 而滴灌实测在 2.5~5.6s（跳片各自 1000ms 超时是并行的，只会把尾部长出几秒）。
  ok('不被 ACK 往返门控（明显快于串行等待的 9.6s，且不慢于实时）', elapsed >= 500 && elapsed < 9600,
    `elapsed=${elapsed}ms（串行等待下这里会是 ≥9600ms）`)
  ex.dispose?.()
}
await stopSim(sim)
// relay 退出也要等真的退出（原来 sleep(300) 就 process.exit，慢机器上端口还没放掉，下一次运行 5 跑 1 败）。
await new Promise((resolve) => {
  if (relay.exitCode !== null || relay.signalCode !== null) return resolve()
  relay.once('exit', resolve)
  relay.kill()
  setTimeout(() => { try { relay.kill('SIGKILL') } catch { /* 已退出 */ } }, 3000).unref?.()
})
await waitFor('relay 端口已释放', () => relayPeers().then(() => false, () => true), { timeout: 5000 })

const passed = results.filter((r) => r.pass).length
console.log(`\ne2e: ${passed}/${results.length} passed`)
await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
process.exit(passed === results.length ? 0 : 1)
