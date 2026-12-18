// world-link 入口冒烟自测：用假 api 跑 setup，校验元数据一致、路由/工具/设置注册齐全。
// 不联网：WorldLink 连接在后台异步失败，用例只看同步注册出来的东西。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOD = fileURLToPath(new URL('..', import.meta.url))
const mod = await import('../index.mjs')
const meta = JSON.parse(readFileSync(join(MOD, 'module.json'), 'utf8'))

// setup() 末尾会立即 ensure()+connect()，连不上时留一条未 unref 的重连计时器链，
// 会把测试子进程吊住不退出（CI 挂死的根因）。收好每个假 api 的卸载钩子，结束后统一 dispose。
const createdApis = []

function makeApi(preset = {}) {
  const routes = {}
  const toolFns = []
  const hooks = { every: [], context: [], rule: [], command: [], onDispose: [] }
  const api = {
    settings: () => ({ enabled: true, autoPlay: true, nickname: '鲸小鱼', wsUrl: 'ws://127.0.0.1:1', ...preset }),
    config: () => ({ ext: {} }),
    dataDir: (p) => join(MOD, '.test-data', p || ''),
    log: { debug() {}, info() {}, warn() {}, error() {} },
    tool: (fn) => { toolFns.push(fn) },
    defineTool: (t) => t,
    route: (path, handler) => { routes[path] = handler },
    every: (sec, fn, key) => hooks.every.push({ sec, fn, key }),
    onDispose: (fn) => hooks.onDispose.push(fn),
    context: (fn) => hooks.context.push(fn),
    rule: (fn) => hooks.rule.push(fn),
    command: (c) => hooks.command.push(c),
    use: () => null,
    core: { http: { body: async () => ({}) }, hub: {} },
  }
  createdApis.push(hooks)
  return { api, routes, toolFns, hooks }
}

after(() => {
  for (const hooks of createdApis) {
    for (const fn of hooks.onDispose) { try { fn() } catch { /* 忽略 */ } }
  }
})

test('元数据一致：入口的 id/version/api 与 module.json 相同', () => {
  assert.equal(mod.default.id, meta.id)
  assert.equal(mod.default.version, meta.version)
  assert.equal(mod.default.api, meta.api)
})

test('setup 注册状态/重连/断连/思考路由，以及两个世界工具', () => {
  const { api, routes, toolFns } = makeApi()
  mod.default.setup(api)

  for (const p of ['/status', '/reconnect', '/disconnect', '/think']) {
    assert.ok(routes[p], `缺路由 ${p}`)
  }

  const tools = toolFns.flatMap((fn) => fn({ chat: { kind: 'private' } }) || [])
  const names = tools.map((t) => t.name)
  assert.deepEqual(names, ['world_look', 'world_act'])
})

test('未连上世界时 world_look 回未连上提示，不抛错', async () => {
  const { api, toolFns } = makeApi()
  mod.default.setup(api)
  const tools = toolFns.flatMap((fn) => fn({ chat: { kind: 'private' } }) || [])
  const look = tools.find((t) => t.name === 'world_look')
  const res = await look.execute({})
  assert.equal(res.ok, false)
  assert.match(String(res.message), /没连上开放世界/)
})

test('设置项覆盖连接、自主活动、思考间隔与记忆开关', () => {
  const keys = mod.default.settings.map((s) => s.key)
  for (const k of ['enabled', 'wsUrl', 'nickname', 'autoPlay', 'thinkEverySec', 'actionsPerThink', 'awakeOnly', 'rememberEvents']) {
    assert.ok(keys.includes(k), `缺设置项 ${k}`)
  }
})

test('注册了定时守护、上下文注入、规则与卸载清理钩子', () => {
  const { api, hooks } = makeApi()
  mod.default.setup(api)
  assert.ok(hooks.every.length >= 2, '应注册连接守护与自主决策两个定时')
  assert.ok(hooks.context.length === 1)
  assert.ok(hooks.rule.length === 1)
  assert.ok(hooks.onDispose.length === 1)
})
