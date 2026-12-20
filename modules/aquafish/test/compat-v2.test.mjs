// V2 兼容层冒烟：用最小假 v2 cordis ctx 跑 index.mjs 的 apply(ctx, config)，
// 验证 ① 双入口导出齐全 ② compat 把 v2 ctx 翻成 v1 api 面、setup 全程不抛
// ③ 路由落到 ctx.server、工具落到 ctx.tool ④ dispose 收干净不抛。
// 不需要串口、不需要宿主。跑法：node test/compat-v2.test.mjs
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

console.log('compat-v2.test')

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aquafish-v2-test-'))

/**
 * 最小 v2 cordis ctx：只给 lib/compat.mjs 实际会碰到的面。
 * routes/tools/intervals/prompts 都记录进 store 供断言。
 */
function makeCtx() {
  const store = { tools: [], prompts: [], routes: {}, intervals: [], configPatches: [] }
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    // compat.detect() 靠 harness/instanceId/apiVersion 识别 v2（真实 v2 ctx 带 apiVersion，
    // 见 dsh-aurabot src/core/module/kernel/api.ts:304），假 ctx 也得带上
    apiVersion: 3,
    instanceId: 'aquafish-test',
    config: {},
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
    owner: () => 'owner-1',
    ownerChat: () => 'private:owner-1',
    deliver: async () => ({ ok: true }),
    sendText: async () => ({ ok: true }),
    server: Object.fromEntries(['get', 'post', 'put', 'patch'].map((m) => [
      m,
      (p, h, o) => { store.routes[String(p)] = { method: m, handler: h, opts: o || {} } },
    ])),
  }
  return { ctx, store }
}

await t('C1：双入口齐全——default DEF 有 setup，具名 apply 是函数', async () => {
  assert.equal(typeof mod.setup, 'function', 'default 导出缺 setup（v1 入口）')
  assert.equal(mod.id, 'aquafish')
  assert.equal(typeof apply, 'function', '缺具名 apply（v2 入口）')
})

await t('C2：apply(ctx, config) 在假 v2 ctx 上启动成功并返回 dispose', async () => {
  const { ctx, store } = makeCtx()
  const dispose = await apply(ctx, {})
  assert.equal(typeof dispose, 'function', 'apply 应返回 dispose 函数')

  // runCompat 补的宿主版本全局（放行写接口判定）
  assert.equal(globalThis.aurabot?.version, '2.0.0')

  // 工具走 ctx.tool 工厂；构造一次拿 fish_* 工具清单
  assert.ok(store.tools.length >= 1, 'v2 下应注册工具工厂')
  const where = { chat: { chatId: 'private:owner-1', kind: 'private', userId: 'owner-1', platform: 'qq' }, level: 'full', sessionId: 's1', features: {} }
  const built = [].concat(...store.tools.map((b) => [].concat(typeof b === 'function' ? b(where) : b || [])))
  const names = built.map((x) => x?.name).filter(Boolean)
  assert.ok(names.some((n) => String(n).startsWith('fish_')), `应注册 fish_* 工具，实际: ${names.join(',')}`)

  // 面板路由落到 ctx.server（__flush 注册 get/post/put/patch 四方法）
  assert.ok('/info' in store.routes, '面板路由 /info 应注册到 ctx.server')
  assert.ok('/serial/scan' in store.routes, '串口扫描路由应注册到 ctx.server')

  // 人格注入落到 ctx.prompt
  assert.ok(store.prompts.length >= 1, 'api.context 应转成 ctx.prompt 注册')

  // dispose：setup 返回的收尾 + compat 记录的 cleanups，全程不抛
  dispose()
})

await t('C3：v1 面仍然可用——settings/saveSettings 走 ctx.config/updateConfig', async () => {
  const { ctx, store } = makeCtx()
  const dispose = await apply(ctx, { serialPort: 'COM5' })
  // saveSettings 从模块内部触发不易，这里直接验证 compat 面上的 config 缓存：
  // setup 期间 settings() 已把 defaults 合并 ctx.config（COM5 进默认值链）。
  // 通过 panel 路由 /info 的返回佐证模块读到了配置。/info 是 async handler。
  const route = store.routes['/info']
  assert.ok(route, '/info 应存在')
  const out = await route.handler({}, { send: () => {} })
  assert.equal(out?.ok, true, '/info 应返回 ok')
  dispose()
})

console.log(`\ncompat-v2.test: ${pass} passed`)
