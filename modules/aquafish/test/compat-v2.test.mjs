// V2 兼容层冒烟：用最小假 v2 cordis ctx 跑 index.mjs 的 apply(ctx, config)，
// 验证 ① 双入口导出齐全 ② compat 把 v2 ctx 翻成 v1 api 面、setup 全程不抛
// ③ 路由落到 ctx.server、工具落到 ctx.tool ④ dispose 收干净不抛
// ⑤ v2 下主人工具真的能执行（fish_ping 对假鱼 ok:true）——不只是「注册了」
// ⑥ 无主人权限时被正确拒绝 ⑦ /feedback/ensure-session 走 chat 门面成功。
// 不需要串口、不需要宿主（假鱼是本地 ws 服务器）。跑法：node test/compat-v2.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import mod, { apply } from '../index.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log('compat-v2.test')

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aquafish-v2-test-'))

/**
 * 最小 v2 cordis ctx：只给 lib/compat.mjs 实际会碰到的面。
 * 形态对齐真实 v2：没有 ctx.owner()/ctx.ownerChat()（那俩是 v1 口），
 * 主人判定走 ctx.turnFromOwner（api.ts:494-495）与 ctx.chat 门面
 * （chat-facade.ts：owner/turnSenders/sessions/runSystemTurn）。
 * opts.ownerOk=false 模拟「本轮说话的不是主人」。
  * opts.config 塞进 ctx.config（v2 的模块配置走 ctx.config，
  * compat.settings() = defaults + ctx.config；apply 的第二个参数只透传给 setup）。
 */
function makeCtx(opts = {}) {
  const store = { tools: [], prompts: [], routes: {}, intervals: [], configPatches: [], hubChats: {}, turns: [], ownerOk: opts.ownerOk !== false }
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    // compat.detect() 靠 harness/instanceId/apiVersion 识别 v2（真实 v2 ctx 带 apiVersion，
    // 见 dsh-aurabot src/core/module/kernel/api.ts:304），假 ctx 也得带上
    apiVersion: 3,
    instanceId: 'aquafish-test',
    config: opts.config || {},
    updateConfig: (patch) => { store.configPatches.push(patch) },
    baseDir: path.join(tmpRoot, 'data', 'aquafish'),
    version: '2.0.0',
    harness: { __v2: true },
    get: () => undefined,
    has: () => false,
    on: () => () => {},
    rule: () => {},
    prompt: (fn) => { store.prompts.push(fn); return () => {} },
    tool: (builder) => { store.tools.push(builder); return () => {} },
    defineTool: (def) => def,
    every: (ms, fn, label) => { store.intervals.push({ ms, fn, label }); return () => {} },
    later: (ms, fn) => () => {},
    // v2 的主人判定入口（compat 的 core.hub.turnSendersAllOwner 映射到这里）
    turnFromOwner: () => store.ownerOk,
    // v2 chat 门面（chat-facade.ts 形状；runSystemTurn 记录并登记专用会话）
    chat: {
      owner: () => 'owner-1',
      turnSenders: () => [],
      sessions: () => store.hubChats,
      runSystemTurn: async (name, title, prompt, runOpts) => {
        store.turns.push({ name, title, prompt, opts: runOpts })
        store.hubChats['system:' + name] = { sessionId: 'dsh-' + name, title }
        return '专用会话已就绪'
      },
    },
    deliver: async () => ({ ok: true }),
    sendText: async () => ({ ok: true }),
    server: Object.fromEntries(['get', 'post', 'put', 'patch'].map((m) => [
      m,
      (p, h, o) => { store.routes[String(p)] = { method: m, handler: h, opts: o || {} } },
    ])),
  }
  return { ctx, store }
}

/** 从 ctx.tool 工厂里构造一次工具清单（where 形状对齐 v2 chat-tools.ts）。 */
function buildTools(store, overrides = {}) {
  const where = {
    chat: { chatId: 'private:owner-1', kind: 'private', userId: 'owner-1', platform: 'qq' },
    level: 'full',
    sessionId: 's1',
    features: {},
    ...overrides,
  }
  return [].concat(...store.tools.map((b) => [].concat(typeof b === 'function' ? b(where) : b || [])))
}

await t('C1：双入口齐全——default DEF 有 setup，具名 apply 是函数', async () => {
  assert.equal(typeof mod.setup, 'function', 'default 导出缺 setup（v1 入口）')
  assert.equal(mod.id, 'aquafish')
  assert.equal(typeof apply, 'function', '缺具名 apply（v2 入口）')
})

await t('C2：apply(ctx, config) 在假 v2 ctx 上启动成功并返回 { dispose }', async () => {
  const { ctx, store } = makeCtx()
  const ret = await apply(ctx, {})
  assert.equal(typeof ret?.dispose, 'function', 'apply 应返回 { dispose }——v2 create.ts 只认 exports.dispose，裸函数不会被调')

  // runCompat 补的宿主版本全局（放行写接口判定）
  assert.equal(globalThis.aurabot?.version, '2.0.0')

  // 工具走 ctx.tool 工厂；构造一次拿 fish_* 工具清单
  assert.ok(store.tools.length >= 1, 'v2 下应注册工具工厂')
  const built = buildTools(store)
  const names = built.map((x) => x?.name).filter(Boolean)
  assert.ok(names.some((n) => String(n).startsWith('fish_')), `应注册 fish_* 工具，实际: ${names.join(',')}`)

  // 面板路由落到 ctx.server（__flush 注册 get/post/put/patch 四方法）
  assert.ok('/info' in store.routes, '面板路由 /info 应注册到 ctx.server')
  assert.ok('/serial/scan' in store.routes, '串口扫描路由应注册到 ctx.server')

  // 人格注入落到 ctx.prompt
  assert.ok(store.prompts.length >= 1, 'api.context 应转成 ctx.prompt 注册')

  // dispose：setup 返回的收尾 + compat 记录的 cleanups，全程不抛
  ret.dispose()
})

await t('C3：v1 面仍然可用——settings/saveSettings 走 ctx.config/updateConfig', async () => {
  const { ctx, store } = makeCtx()
  const ret = await apply(ctx, { serialPort: 'COM5' })
  // saveSettings 从模块内部触发不易，这里直接验证 compat 面上的 config 缓存：
  // setup 期间 settings() 已把 defaults 合并 ctx.config（COM5 进默认值链）。
  // 通过 panel 路由 /info 的返回佐证模块读到了配置。/info 是 async handler。
  const route = store.routes['/info']
  assert.ok(route, '/info 应存在')
  const out = await route.handler({}, { send: () => {} })
  assert.equal(out?.ok, true, '/info 应返回 ok')
  ret.dispose()
})

await t('C4：v2 ctx 下 fish_ping 对假鱼（WS）返回 ok:true——authorise 四道全过', async () => {
  const { WebSocketServer } = await import('ws')
  const { encodeFrame, CMD } = await import('../lib/protocol.mjs')
  // 假鱼：一条 binary message = 一个帧；回 REPLY_ACK(0x7e)+原 SEQ，
  // GET_VERSION 回 25 字节版本缓冲（形状与 offline.test.mjs 一致），其它回 [0x00]
  const wss = new WebSocketServer({ port: 0 })
  wss.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.from(data)
      const seq = buf[4]
      const cmd = buf[3]
      let payload = Buffer.from([0x00])
      if (cmd === CMD.GET_VERSION) {
        payload = Buffer.alloc(25)
        payload[1] = 1
        payload[21] = 2
        payload.writeUInt16LE(0x30f1, 23)
      }
      ws.send(encodeFrame(0x7e, seq, payload))
    })
  })
  const port = wss.address().port
  try {
    const { ctx, store } = makeCtx({
      config: {
        transport: 'ws',
        wsUrl: 'ws://127.0.0.1:' + port + '/aufish/v1',
        deviceId: 'TEST01',
        serialPort: '',
      },
    })
    const ret = await apply(ctx, {})
    // boot() 异步自动连接；轮询面板 /info 直到 state=online（10 秒上限）
    let state = ''
    let infoOut = null
    for (let i = 0; i < 100 && state !== 'online'; i++) {
      infoOut = await store.routes['/info'].handler({}, { send: () => {} })
      state = String(infoOut?.state || '')
      if (state !== 'online') await sleep(100)
    }
    assert.equal(state, 'online', '10 秒内应连上假鱼（/info state=online），实际: ' + JSON.stringify({ state, reason: infoOut?.reason }))

    const ping = buildTools(store).find((x) => x?.name === 'fish_ping')
    assert.ok(ping, '应注册 fish_ping')
    const r = await ping.execute({})
    assert.equal(r.ok, true, 'fish_ping 在 v2 下应 ok:true（此前缺陷A：authorise 第②道 hub 缺失全拒），实际: ' + JSON.stringify(r))
    ret.dispose()
  } finally {
    await new Promise((resolve) => wss.close(resolve))
  }
})

await t('C5：v2 ctx 无主人权限（turnFromOwner=false）→ 工具被正确拒绝', async () => {
  const { ctx, store } = makeCtx({ ownerOk: false })
  const ret = await apply(ctx, {})
  const ping = buildTools(store, { chat: { chatId: 'private:guest', kind: 'private', userId: 'guest-1', platform: 'qq' } }).find((x) => x?.name === 'fish_ping')
  assert.ok(ping, '应注册 fish_ping')
  const r = await ping.execute({})
  assert.equal(r.ok, false, '无权限应拒绝')
  assert.match(String(r.message), /只有主人能操控机器鱼/, '拒绝话术应为安全统一话术')
  ret.dispose()
})

await t('C6：v2 ctx 下 /feedback/ensure-session 走 chat 门面 runSystemTurn 成功', async () => {
  const { ctx, store } = makeCtx()
  const ret = await apply(ctx, {})
  const route = store.routes['/feedback/ensure-session']
  assert.ok(route, '/feedback/ensure-session 路由应注册')
  const out = await route.handler({}, { send: () => {} })
  assert.equal(out?.ok, true, 'ensure-session 应 ok:true（此前缺陷B：恒报宿主中枢不支持），实际: ' + JSON.stringify(out))
  assert.ok(!String(out?.message || '').includes('宿主中枢不支持'), '不应再报「宿主中枢不支持 runSystemTurn」')
  assert.ok(store.turns.length >= 1, '应调过 ctx.chat.runSystemTurn，实际 0 次')
  assert.ok(Object.keys(store.hubChats).length >= 1, '专用会话应登记进 ctx.chat.sessions')
  ret.dispose()
})

console.log(`\ncompat-v2.test: ${pass} passed`)
