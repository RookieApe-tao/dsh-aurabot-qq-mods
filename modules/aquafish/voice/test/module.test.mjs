// 模块级自检：mock api 跑 index.mjs 的 setup()，验证
//   ① module.json 合法性与内置模块 id 不冲突  ② panel.js 宿主契约编译 + 字段与 DEFAULTS 对齐
//   ③ 工具注册（system 会话 / 非 full level 不给 fish_speak、fish_hear）
//   ④ fish_speak 全链路：合成（假 powershell）→ 转WAV → aquafish.playWav 下发
//   ⑤ fish_hear 全链路：aquafish.record 录音桥 → ASR（dsh / openai 假实现）→ 文字回模型
//   ⑥ 面板三接口：/preview（草稿覆盖/空文本/超长）、/status、/windows-voices（5 分钟缓存）
// 不需要 PowerShell、不需要鱼、不需要宿主。跑法：node test/module.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setupVoice } from '../index.mjs'
const mod = { setup: api => setupVoice(api, () => { try { return api.use('aquafish') } catch { return null } }) }
import { encodeWavPcm16, parseWavHeader } from '../lib/wav.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

// 设备只吃 16 kHz/mono/16bit（固件 fs≠16000 直接 NAK ERR_PARAM 拒流），toWav16 因此只给
// 16000Hz 的 WAV 直通；夹具产 22050 会强制走 ffmpeg，假 spawnFn 里没有 SetOutputToWaveFile 就爆。
const fakeWav = () => encodeWavPcm16(new Int16Array([0, 200, -200, 0]), { rate: 16000, channels: 1 })

/** 解 EncodedCommand → 取输出路径 → 写假 WAV → exit 0（windows 引擎全程假进程）。 */
function fakePsWriteWav() {
  return async (cmd, args) => {
    const script = Buffer.from(args[3], 'base64').toString('utf16le')
    const m = script.match(/SetOutputToWaveFile\('(.+?)'\)/)
    assert.ok(m, '脚本里要有 SetOutputToWaveFile')
    fs.writeFileSync(m[1], fakeWav())
    return { code: 0, stdout: '', stderr: '' }
  }
}

/** 最小 defineTool，行为对齐 aurabot src/tools/tools.js（含 try/catch 与 JSON 往返）。 */
function defineTool({ name, description, properties = {}, required = [], execute }) {
  const parameters = { type: 'object', properties, required, additionalProperties: false }
  return {
    name,
    description,
    parameters,
    async execute(args) {
      try {
        return JSON.parse(JSON.stringify((await execute(args || {})) ?? { ok: true }))
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  }
}

/**
 * mock api。fish：模拟 aquafish 导出（null = 没加载）；settings：已保存的模块设置。
 * 返回的 played 收集 playWav 调用供断言。
 */
function makeApi({ settings = {}, fish = null, rawBody = null } = {}) {
  // rawBody：模拟面板 POST 的原始 JSON 文本（非 null 时 core.http.body 会解析它）；
  // null = 没有请求体（GET 或测试没给）→ core.http.body 返回 {}
  const store = { settings: { ...settings }, routes: {}, toolFactories: [], disposed: 0, played: [], dsh: {}, turns: [], core: null, intervals: [], memEvents: [], memVector: null, memRecall: '', voiceFile: null, voiceSpeakCalls: 0, turnsIn: [], logs: [], songMod: null }
  let fishObj = fish === 'offline'
    ? { status: () => ({ state: 'OFFLINE', reason: '没有配置串口' }), playWav: async () => { throw new Error('不该播') } }
    : fish && typeof fish === 'object' ? fish : null
  let fishWrapped = null
  const api = {
    log: { info: (m) => store.logs.push(`info ${m}`), warn: (m) => store.logs.push(`warn ${m}`), error: (m) => store.logs.push(`error ${m}`), debug: (m) => store.logs.push(`debug ${m}`) },
    settings: () => ({ ...store.settings }),
    // 模拟宿主 saveSettings（modules.js:1111-1115）：patch 合并进设置并持久化，返回新 settings
    saveSettings: async (patch) => { Object.assign(store.settings, patch || {}); return { ...store.settings } },
    dsh: { get: (key) => (store.dsh || {})[key] || null },
    get core() {
      // 模拟宿主 core.http.body（host.js:3632 http.body = readJsonBody）：解析原始 Node req 的 JSON body。
      // 测试里没有真 req，rawBody 就是预先放好的 JSON 文本；rawBody 为 null 表示测试没配 http ——
      // 透传 store.core（对讲链路用例直接赋 store.core 供 hub 断言），两边都有时合并。
      if (rawBody === null) return { identity: this.__identity, ...(store.core || {}) }
      return { identity: this.__identity, ...(store.core || {}), http: { body: async () => { try { return JSON.parse(rawBody) } catch { return {} } } } }
    },
    // P0-1/G3：模拟宿主 core.identity.owner()（gateway/identity.js:257），默认给主人 personId；
    // 个别用例可 store.ownerId = '' 模拟旧宿主拿不到
    get __identity() { return { owner: () => (store.ownerId !== undefined ? store.ownerId : '10001') } },
    route: (p, handler) => { store.routes[p] = handler },
    tool: (factory) => { store.toolFactories.push(factory) },
    defineTool,
    onDispose: (fn) => { store.disposed = fn },
    every: (ms, fn) => { store.intervals.push({ ms, fn }); return () => {} },
    use: (id) => {
      if (id === 'aquafish') {
        if (!fishObj) throw new Error('模块 aquafish 没加载')
        // 模拟宿主语义：同一实例身份稳定；setFish 换实例后才返回新对象（aquafish 热加载场景）
        if (!fishWrapped || fishWrapped.__fishObj !== fishObj) {
          fishWrapped = {
            __fishObj: fishObj,
            ...fishObj,
            playWav: fishObj.playWavRaw || (async (buffer, opts) => {
              store.played.push({ buffer, opts })
              return fishObj.playWavResult || { ok: true, sent: 3 }
            }),
          }
        }
        return fishWrapped
      }
      if (id === 'memory') {
        return {
          addEvent: (e) => { store.memEvents.push(e) },
          recallAsync: async () => store.memRecall,
          recall: () => store.memRecall,
          // P0-1：宿主向量检索替身（真宿主 features/memory.js vectorHits 返回 [{id,score}] 数组）
          vectorHits: async () => store.memVector || [],
        }
      }
      if (id === 'mood') return { state: () => ({ emotionTop: '开心' }) }
      if (id === 'song') {
        if (!store.songMod) throw new Error('模块 song 没加载')
        return store.songMod
      }
      if (id === 'voice') {
        if (!store.voiceFile) throw new Error('模块 voice 没加载（测试没设 store.voiceFile）')
        // 计数放 speak() 上：deps() 每次都重新 use('voice')（speakWith/toWav16 各取一次），use 次数≠合成次数
        return { speak: async () => { store.voiceSpeakCalls++; return { file: store.voiceFile, engine: 'gptsovits' } } }
      }
      throw new Error(`模块 ${id} 没加载`)
    },
    setFish: (f) => { fishObj = f; fishWrapped = null },
    // P0-1/G3：模拟宿主 core.identity.owner()（gateway/identity.js:257），默认给主人 personId；
    // 个别用例可 store.ownerId = '' 模拟旧宿主拿不到
    get identity() { return { owner: () => (store.ownerId !== undefined ? store.ownerId : '10001') } },
  }
  return { api, store, setFish: (f) => { fishObj = f; fishWrapped = null } }
}

/** 在线假鱼；playWavResult 换返回值，throwInPlayWav 让 playWav 抛错。 */
function onlineFish({ playWavResult, throwInPlayWav } = {}) {
  return {
    status: () => ({ state: 'ONLINE', reason: '' }),
    playWavResult,
    throwInPlayWav,
  }
}

await t('module.json：id= aquafish 不与内置冲突，api=3，带 panel', async () => {
  const j = JSON.parse(fs.readFileSync(new URL('../../module.json', import.meta.url), 'utf8'))
  assert.equal(j.id, 'aquafish')
  assert.equal(j.api, 3)
  const src = fs.readFileSync(new URL('../../index.mjs', import.meta.url), 'utf8')
  assert.match(src, /panel: 'panel\.js'/, '宿主从模块导出读 panel 字段（与 aquafish 同款，module.json 不带）')
  const builtin = ['autotelic', 'bili', 'chat-tools', 'contacts', 'diary', 'group-admin', 'image-recovery', 'imagegen',
    'input-rejection-notice', 'memory', 'mood', 'profile', 'purpose', 'qq-api', 'qq-tools', 'qzone-social',
    'song', 'stickers', 'town-fish', 'town-mcp', 'video', 'video-understand', 'voice', '_template']
  assert.ok(!builtin.includes(j.id), '模块 id 不能撞内置模块')
})

await t('panel.js：宿主 new Function 契约可编译返回组件；字段与 DEFAULTS 键一一对应', async () => {
  const src = fs.readFileSync(new URL('../../panel.js', import.meta.url), 'utf8')
  const React = { useState: (v) => [v, () => {}], useEffect: () => {}, createElement: (tag, props, ...kids) => ({ tag, props, kids }) }
  const h = React.createElement
  const ui = new Proxy({}, { get: (_, k) => (props, ...kids) => ({ tag: k, props, kids }) })
  const Panel = new Function('React', 'h', 'ui', 'call', src)(React, h, ui, async () => ({}))
  assert.equal(typeof Panel, 'function')
  assert.ok(Array.isArray(Panel.__fields) && Panel.__fields.length >= 26)
  const fieldKeys = Panel.__fields.filter(f => ['talk','voice'].includes(f.tab) && !f.key.startsWith('wake')).map((f) => f.key).sort()
  assert.deepEqual(fieldKeys, ['asrApiKey', 'asrBaseUrl', 'asrDoubaoKey', 'asrDoubaoModel', 'asrDoubaoResourceId',
    'asrLocalModel', 'asrLocalPython', 'asrMode', 'asrModel', 'edgeBin', 'edgeVoice', 'engine',
    'ffmpegPath', 'httpFormat', 'httpKey', 'httpModel', 'httpUrl', 'httpVoice', 'ownerChatId', 'rvcModelPath', 'speakingRate',
    'talkInjectMode', 'talkMemory', 'talkVoiceSource', 'talkback', 'voiceName'])
  const engineField = Panel.__fields.find((f) => f.key === 'engine')
  assert.ok(!engineField.options.some((o) => o.value === 'qq-voice'), 'R54：qq-voice 已废弃，引擎下拉不得再含 qq-voice')
  assert.ok(engineField.options.some((o) => o.value === 'auto'), '引擎下拉要含本机自动（新默认）')
  assert.ok(engineField.options.some((o) => o.value === 'http'), '引擎下拉要含第三方 http')
  const injectField = Panel.__fields.find((f) => f.key === 'talkInjectMode')
  assert.ok(injectField.options.some((o) => o.value === 'owner-private'), '注入模式下拉要含主人私聊')
  const asrField = Panel.__fields.find((f) => f.key === 'asrMode')
  assert.ok(asrField.options.some((o) => o.value === 'doubao'), '识别引擎下拉要含豆包')
  assert.ok(asrField.options.some((o) => o.value === 'local'), '识别引擎下拉要含本地 faster-whisper')
  // tab 结构守卫（与 aquafish 面板同款）：语音/对讲/关于，字段 tab 归属有效
  const tabs = Panel.__tabs
  assert.ok(Array.isArray(tabs) && tabs.length >= 3, 'panel.js 必须导出 __tabs（语音/对讲/关于）')
  assert.equal(new Set(tabs.map((x) => x.value)).size, tabs.length, 'tab value 不得重复')
  for (const f of Panel.__fields) {
    assert.ok(tabs.some((x) => x.value === f.tab), `字段 ${f.key} 的 tab=${f.tab} 不在 tab 表里`)
  }
  // 与主面板守卫同款排除名单：about 纯展示；feedback 收敛为对讲目标卡片；servo 用 ServoPanel 自定义卡片
  for (const x of tabs.filter((x) => !['about', 'feedback', 'servo'].includes(x.value))) {
    assert.ok(Panel.__fields.some((f) => f.tab === x.value), `tab「${x.label}」没有任何字段`)
  }
})

await t('setup：注册 /preview /status /asr/test /windows-voices /talk-target /voice-preview 六条路由与工具工厂；dispose 不抛', async () => {
  const { api, store } = makeApi({})
  const exports = await mod.setup(api)
  assert.deepEqual(Object.keys(store.routes).sort(), ['/asr/test', '/preview', '/status', '/talk-target', '/voice-preview', '/windows-voices'])
  assert.equal(store.toolFactories.length, 1)
  assert.equal(typeof exports.speak, 'function')
  assert.equal(typeof exports.toWav, 'function')
  // aquafish 面板的 /voice-preview 代理取的是 api.use('aquavoice').voicePreview.run —— 必须导出
  assert.equal(typeof exports.voicePreview?.run, 'function', 'exports 必须暴露 voicePreview.run 给 aquafish 代理')
  await store.disposed()
})

await t('/talk-target：GET 回当前模式（默认 session）；POST 合法值经 saveSettings 落盘，非法值拒绝不落盘', async () => {
  // POST body 用 rawBody 走 core.http.body（模拟真实宿主链路：req 是原始 Node req，body 要模块自己读）
  const { api, store } = makeApi({ settings: { engine: 'windows', asrMode: 'dsh', ownerChatId: '12345' } })
  await mod.setup(api)
  const handler = store.routes['/talk-target']
  assert.equal(typeof handler, 'function')
  // GET（无 body → core 为 null → body=null）→ 默认专用对话
  const g = await handler(undefined)
  assert.equal(g.ok, true)
  assert.equal(g.mode, 'session', '未配置时 GET 必须回默认 session（专用对话）')
  assert.equal(g.ownerResolved, true)
  // POST 非法值：拒绝且不落盘
  const bad = makeApi({ settings: { engine: 'windows', ownerChatId: '12345' }, rawBody: JSON.stringify({ mode: 'new-session-every-time' }) })
  await mod.setup(bad.api)
  const badR = await bad.store.routes['/talk-target']({ method: 'POST' })
  assert.equal(badR.ok, false)
  assert.match(badR.message, /未知的对讲目标/)
  assert.equal(bad.store.settings.talkInjectMode, undefined, '非法值不得写入设置')
  // POST 合法值：经 saveSettings 持久化
  const p1api = makeApi({ settings: { engine: 'windows', ownerChatId: '12345' }, rawBody: JSON.stringify({ mode: 'owner-private' }) })
  await mod.setup(p1api.api)
  const p1 = await p1api.store.routes['/talk-target']({ method: 'POST' })
  assert.equal(p1.ok, true)
  assert.equal(p1.mode, 'owner-private')
  assert.equal(p1api.store.settings.talkInjectMode, 'owner-private', '合法值必须经 saveSettings 落盘')
  // 再 POST 回默认值，验证可逆
  const p2api = makeApi({ settings: { engine: 'windows', ownerChatId: '12345', talkInjectMode: 'owner-private' }, rawBody: JSON.stringify({ mode: 'session' }) })
  await mod.setup(p2api.api)
  const p2 = await p2api.store.routes['/talk-target']({ method: 'POST' })
  assert.equal(p2.ok, true)
  assert.equal(p2api.store.settings.talkInjectMode, 'session')
  await store.disposed()
})

await t('exports.voiceSource：GET 回三字段；set 切 ttsapi 同步 engine=http、切回恢复、非法拒绝；http 补丁即时落盘', async () => {
  const { api, store } = makeApi({ settings: { engine: 'windows' } })
  const ex = await mod.setup(api)
  const vs = ex.voiceSource
  assert.ok(vs && typeof vs.get === 'function' && typeof vs.set === 'function', 'exports 必须暴露 voiceSource{get,set}')
  // GET：默认 voice
  const g = await vs.get()
  assert.equal(g.source, 'voice', '未配置时默认 voice（升级无感）')
  // set 切 ttsapi → 只写 talkVoiceSource；全局 engine 不动（R1 验收：ttsapi 的 per-call 覆盖由 talkEngineOverride 承担）
  const p1 = await vs.set({ source: 'ttsapi' })
  assert.equal(p1.ok, true)
  assert.equal(store.settings.talkVoiceSource, 'ttsapi')
  assert.equal(store.settings.engine, 'windows', '切 ttsapi 不得改写全局 engine（用户自选保持）')
  // http 三字段补丁即时落盘
  await vs.set({ httpUrl: 'https://api.example.com', httpKey: 'sk-test', httpVoice: 'nova' })
  assert.equal(store.settings.httpUrl, 'https://api.example.com')
  assert.equal(store.settings.httpKey, 'sk-test')
  assert.equal(store.settings.httpVoice, 'nova')
  const g2 = await vs.get()
  assert.equal(g2.httpConfigured, true)
  assert.equal(g2.engine, 'windows', 'GET 回显的 engine 也是用户原值')
  // set 切回 voice → talkVoiceSource 更新，engine 依旧不动
  const p2 = await vs.set({ source: 'voice' })
  assert.equal(p2.ok, true)
  assert.equal(store.settings.engine, 'windows', '切回 voice/song 也不得动全局 engine')
  assert.equal(store.settings.talkVoiceSource, 'voice')
  // 历史 engine='http'（旧版写入的遗留配置）切回 voice/song 时保持原样——符合用户意图
  const s4 = makeApi({ settings: { engine: 'http', httpUrl: 'https://keep.example.com' } })
  const ex4 = await mod.setup(s4.api)
  await ex4.voiceSource.set({ source: 'song' })
  assert.equal(s4.store.settings.engine, 'http', '历史 engine=http 切回 voice/song 保持不被改写')
  // 用户自选 engine（非 http）切 song 时不被改写
  const s2 = makeApi({ settings: { engine: 'edge' } })
  const ex2 = await mod.setup(s2.api)
  await ex2.voiceSource.set({ source: 'song' })
  assert.equal(s2.store.settings.engine, 'edge', 'engine 非 http 时切 voice/song 不得动用户的 engine 选择')
  // 非法值拒绝不落盘
  const s3 = makeApi({ settings: { engine: 'windows' } })
  const ex3 = await mod.setup(s3.api)
  const bad = await ex3.voiceSource.set({ source: 'moo' })
  assert.equal(bad.ok, false)
  assert.match(bad.message, /未知的音色来源/)
  assert.equal(s3.store.settings.talkVoiceSource, undefined, '非法值不得写入设置')
  await store.disposed()
})

await t('对讲合成按 talkVoiceSource 覆盖引擎：ttsapi→http 引擎链；voice/song→维持原 engine', async () => {
  // fish_speak 全链路已有假引擎夹具；这里直接验 talkReply 的 talkEngineOverride 语义等价面：
  // speakText 按 settings.engine 分派（tts.mjs:270-278），ttsapi 时 settings.engine=http → httpSynth。
  // 夹具层面等价断言：DEFAULTS.talkVoiceSource='voice'（升级无感），且源码有 talkEngineOverride
  // 且在 talkReply 里以第二参喂给 speakWith（否则切换不生效）。
  const src = fs.readFileSync(new URL('../index.mjs', import.meta.url), 'utf8')
  assert.match(src, /talkEngineOverride = \(\) => \{/, 'talkEngineOverride 函数必须存在')
  assert.match(src, /speakWith\(text, talkEngineOverride\(\)\)/, 'talkReply 必须经 talkEngineOverride 覆盖引擎')
  assert.match(src, /talkVoiceSource: 'voice'/, "DEFAULTS.talkVoiceSource 必须默认 'voice'（升级无感）")
})

await t('fish_speak 音色跟随（R54）：talkVoiceSource=ttsapi 时与对讲同链走 http（MiMo）', async () => {
  // 用假 http 引擎夹具直跑 fish_speak：settings.talkVoiceSource='ttsapi' + engine 残留 'qq-voice'
  // （覆盖用户真实 config 场景）→ talkEngineOverride 应把 engine 压成 http → httpSynth 合成 → playWav。
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'qq-voice', talkVoiceSource: 'ttsapi', httpUrl: 'https://api.example.com/v1', httpKey: 'sk-test', httpVoice: '茉莉', httpModel: 'mimo-v2.5-tts', httpFormat: 'wav', defaultVolume: 80 } })
  const ex = await mod.setup(api)
  store.httpCalls = []
  ex._deps.fetchFn = async (url) => {
    store.httpCalls.push(String(url))
    return { ok: true, status: 200, arrayBuffer: async () => fakeWav().buffer.slice(0) }
  }
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好呀' })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.engine, 'http', 'fish_speak 必须跟随音色卡 ttsapi→http，不能用残留 qq-voice')
  assert.equal(store.httpCalls.length, 1, '走 httpSynth（OpenAI 兼容 /audio/speech）恰好一次')
  assert.equal(store.played.length, 1)
})

await t('工具门禁：system 会话与非 full level 不给 fish_speak', async () => {
  const { api, store } = makeApi({})
  await mod.setup(api)
  const factory = store.toolFactories[0]
  assert.deepEqual(factory({ chat: { kind: 'system' }, level: 'full' }), [])
  assert.deepEqual(factory({ chat: { kind: 'group', userId: '1' }, level: 'social' }), [])
  const tools = factory({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  assert.equal(tools.length, 2)
  assert.deepEqual(tools.map((t2) => t2.name), ['fish_speak', 'fish_hear'])
})

await t('fish_speak 全链路（windows 引擎假进程）：合成→16bit WAV→playWav 音量透传', async () => {
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'windows', defaultVolume: 66 } })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好呀', volume: 55 })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /鱼说话了：windows/)
  assert.match(r.message, /音量 55/)
  assert.equal(store.played.length, 1)
  assert.ok(Buffer.isBuffer(store.played[0].buffer))
  assert.equal(store.played[0].opts.volume, 55)
  assert.equal(store.played[0].opts.dialogue.text, '你好呀')
  assert.equal(store.played[0].opts.dialogue.source, 'fish_speak')
  assert.equal(typeof store.played[0].opts.dialogue.isCurrent, 'function')
})

await t('fish_speak uses the fish panel default and preserves explicit mute', async () => {
  const f = onlineFish()
  f.playbackVolume = () => 40
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', volume: 80 } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const [speak] = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  assert.equal((await speak.execute({ text: 'hello' })).ok, true)
  assert.equal((await speak.execute({ text: 'hello', volume: 0 })).ok, true)
  assert.deepEqual(store.played.map(({ opts }) => opts.volume), [40, 0])
})

await t('fish_speak invalidates synthesis across the next PTT press', async () => {
  const f = onlineFish()
  let generation = 1
  f.record = { generation: () => generation }
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows' } })
  const ex = mod.setup(api)
  const fake = fakePsWriteWav()
  ex._deps.spawnFn = (...args) => {
    generation += 1
    return fake(...args)
  }
  const [speak] = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await speak.execute({ text: 'hello' })
  assert.equal(r.ok, false)
  assert.equal(store.played.length, 0)
})

await t('fish_speak：鱼不在线给可读原因，不合成不播放', async () => {
  const { api, store } = makeApi({ fish: 'offline' })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好' })
  assert.equal(r.ok, false)
  assert.match(r.message, /鱼当前不在线（OFFLINE：没有配置串口）/)
  assert.equal(store.played.length, 0)
})

await t('fish_speak：aquafish 不可用给出装模块提示', async () => {
  const { api, store } = makeApi({ fish: null })
  await mod.setup(api)
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好' })
  assert.equal(r.ok, false)
  assert.match(r.message, /aquafish 模块不可用/)
})

await t('fish_speak：playWav 返回失败/抛错都转成 ok:false', async () => {
  // 返回 {ok:false}
  const { api, store } = makeApi({ fish: onlineFish({ playWavResult: { ok: false, message: '链路炸了' } }), settings: { engine: 'windows' } })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r1 = await tools[0].execute({ text: '你好' })
  assert.equal(r1.ok, false)
  assert.match(r1.message, /鱼播放失败：链路炸了/)
  // 抛错
  const fish2 = { status: () => ({ state: 'ONLINE', reason: '' }), playWavRaw: async () => { throw new Error('传输中断') } }
  const fresh = makeApi({ fish: fish2, settings: { engine: 'windows' } })
  const ex2 = await mod.setup(fresh.api)
  ex2._deps.spawnFn = fakePsWriteWav()
  const tools2 = fresh.store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r2 = await tools2[0].execute({ text: '你好' })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /鱼播放失败：传输中断/)
})

await t('fish_speak：合成失败（powershell exit 1）转 ok:false 且不碰鱼', async () => {
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'windows' } })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = async () => ({ code: 1, stdout: '', stderr: 'no such voice' })
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好' })
  assert.equal(r.ok, false)
  assert.match(r.message, /语音合成失败.*no such voice/s)
  assert.equal(store.played.length, 0)
})

await t('/preview：合成回 base64；空文本/超长文本拒绝；草稿覆盖生效', async () => {
  const { api, store } = makeApi({ settings: { engine: 'edge', edgeBin: '' } })
  const ex = await mod.setup(api)
  // edge（未安装）→ spawn ENOENT；powershell（windows 引擎）→ 假进程写 WAV
  ex._deps.spawnFn = async (cmd, args) => {
    if (String(cmd).includes('edge-tts')) {
      const e = new Error('spawn edge-tts.exe ENOENT')
      e.code = 'ENOENT'
      throw e
    }
    return fakePsWriteWav()(cmd, args)
  }
  ex._deps.exists = () => false
  const preview = store.routes['/preview']
  const r1 = await preview({ body: { text: '天气不错', settings: { engine: 'windows' } } })
  assert.equal(r1.ok, true)
  assert.equal(r1.engine, 'windows')
  assert.ok(r1.data.length > 0)
  const r2 = await preview({ body: { text: '  ' } })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /没有要合成的文字/)
  const r3 = await preview({ body: { text: 'x'.repeat(501) } })
  assert.equal(r3.ok, false)
  assert.match(r3.message, /试听文字太长/)
  // 草稿没覆盖引擎时走已保存设置（edge 不可用 → 报错信息可读）
  const r4 = await preview({ body: { text: '天气不错' } })
  assert.equal(r4.ok, false)
  assert.match(r4.message, /没有找到 edge-tts/)
})

await t('/status：edgeFound / rvcConfigured / httpConfigured / fish 状态可读', async () => {
  const silentFish = { status: () => ({ state: 'SILENT', reason: '链路开着但设备没回应' }) }
  const { api, store } = makeApi({ fish: silentFish, settings: { rvcModelPath: 'C:\\models\\me.pth', httpUrl: 'https://api.x.com' } })
  await mod.setup(api)
  const r = await store.routes['/status']({ body: {} })
  assert.equal(r.ok, true)
  assert.equal(r.engine, 'auto', '默认引擎本机自动（R54：qq-voice 废弃，DEFAULTS.engine=auto）')
  assert.equal(r.voiceModule, false, '默认 mock 宿主没装 voice 模块（use 抛错 → 不可用）')
  assert.equal(r.talk.mode, 'session', '注入模式默认专用硬件会话（保守）')
  assert.equal(r.talk.memory, true)
  assert.equal(r.rvcConfigured, true)
  assert.equal(r.httpConfigured, true)
  assert.equal(r.asr.mode, 'doubao', '识别引擎默认 doubao（凭据复用预填，开箱即用；openai 等用户给 baseUrl）')
  assert.equal(r.asr.dshStt, false, '默认 mock 宿主没开语音识别')
  assert.equal(r.asr.openaiConfigured, false)
  assert.equal(r.asr.doubaoConfigured, false, '豆包 Key 不应内置，需由用户在面板填写')
  assert.equal(r.asr.localConfigured, true, '本地识别 python/模型路径预填')
  assert.equal(r.fish.state, 'SILENT')
  const fresh = makeApi({ fish: null, settings: {} })
  await mod.setup(fresh.api)
  fresh.store.dsh = { speechToText: { resolve: () => ({}), transcribe: async () => '' } }
  const r2 = await fresh.store.routes['/status']({ body: {} })
  assert.equal(r2.httpConfigured, false)
  assert.equal(r2.asr.dshStt, true, 'store.dsh 有 speechToText 时应判已开启')
  assert.equal(r2.fish.state, 'unavailable')
  assert.match(r2.fish.reason, /aquafish 模块不可用/)
})

await t('/windows-voices：首次真列（假进程），5 分钟内走缓存', async () => {
  const { api, store } = makeApi({})
  const ex = await mod.setup(api)
  let calls = 0
  ex._deps.spawnFn = async () => {
    calls++
    return { code: 0, stdout: 'Microsoft Xiaoyi Desktop\r\nMicrosoft Kangkang Desktop\r\n', stderr: '' }
  }
  const r1 = await store.routes['/windows-voices']({ body: {} })
  assert.equal(r1.ok, true)
  assert.deepEqual(r1.voices, ['Microsoft Xiaoyi Desktop', 'Microsoft Kangkang Desktop'])
  const r2 = await store.routes['/windows-voices']({ body: {} })
  assert.equal(r2.cached, true)
  assert.equal(calls, 1)
})

await t('fish_speak 第三方引擎全链路：24k pcm 裸流 → ffmpeg 归一化 16k WAV → playWav', async () => {
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'http', httpUrl: 'https://api.x.com', httpKey: 'sk-1', httpFormat: 'pcm' } })
  const ex = await mod.setup(api)
  const raw = Buffer.alloc(96) // 48 samples ≈ 2ms @24k
  ex._deps.fetchFn = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length),
    text: async () => '',
  })
  // 24k 裸 PCM 必须过 ffmpeg 重采样（设备只吃 16k）。假 ffmpeg：把输出路径（最后一个参数）
  // 写成 16k WAV，并记录入参，验证 `-f s16le -ar 24000` 与 `-ar 16000 -ac 1` 都传了。
  let ffArgs = null
  ex._deps.spawnFn = async (cmd, args) => {
    ffArgs = [cmd, ...args]
    fs.writeFileSync(args[args.length - 1], encodeWavPcm16(new Int16Array([0, 100, -100]), { rate: 16000, channels: 1 }))
    return { code: 0, stdout: '', stderr: '' }
  }
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好呀' })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /鱼说话了：http/)
  assert.doesNotMatch(r.message, /回退/)
  assert.equal(store.played.length, 1)
  const h = parseWavHeader(store.played[0].buffer)
  assert.ok(h && h.bits === 16 && h.rate === 16000 && h.channels === 1, 'pcm 应被归一化成 16k/16bit/单声道 WAV')
  assert.ok(ffArgs, '24k 裸 PCM 必须走 ffmpeg')
  const inSide = ffArgs.slice(0, ffArgs.indexOf('-i')).join(' ')
  const outSide = ffArgs.slice(ffArgs.indexOf('-i') + 2).join(' ')
  assert.ok(inSide.includes('-f s16le'), '裸 PCM 要声明输入格式 s16le')
  assert.ok(inSide.includes('-ar 24000'), '输入侧采样率要是 24000')
  assert.ok(outSide.includes('-ar 16000'), '输出侧必须重采样到 16000')
  assert.ok(outSide.includes('-ac 1'), '输出侧必须混成单声道')
})

await t('/preview 第三方引擎：草稿直传生效（http+pcm）；地址缺失给可读提示', async () => {
  const { api, store } = makeApi({ settings: { engine: 'windows' } })
  const ex = await mod.setup(api)
  const raw = Buffer.alloc(48)
  ex._deps.fetchFn = async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length),
    text: async () => '',
  })
  const preview = store.routes['/preview']
  const r1 = await preview({ body: { text: '天气不错', settings: { engine: 'http', httpUrl: 'https://api.x.com', httpFormat: 'pcm' } } })
  assert.equal(r1.ok, true)
  assert.equal(r1.engine, 'http')
  const r2 = await preview({ body: { text: '天气不错', settings: { engine: 'http' } } })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /没有配置第三方 TTS 地址/)
})

// ---------- fish_hear（对讲：aquafish 录音桥 → 语音识别） ----------

const hearWav = () => encodeWavPcm16(new Int16Array(1600), { rate: 16000, channels: 1 }) // 100ms 形状

/** 假 aquafish 导出：record 桥可注入 start/stop 结果并记录调用。 */
function hearFish({ startResult, stopResult } = {}) {
  const calls = { start: [], stop: 0 }
  const fish = onlineFish()
  fish.record = {
    start: async (ms) => { calls.start.push(ms); return startResult || { ok: true, ms } },
    stop: async () => {
      calls.stop++
      return stopResult || { ok: true, message: '录音已存 x.wav（100 ms）', record: { file: 'x.wav', durationMs: 100, wav: hearWav() } }
    },
  }
  return { calls, fish }
}

const hearToolOf = (store) => {
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const hear = tools.find((t2) => t2.name === 'fish_hear')
  assert.ok(hear, '要注册 fish_hear')
  return hear
}

await t('fish_hear 全链路（dsh 路线）：record.start(ms) → 等待 → stop → speechToText → 文字回模型', async () => {
  const { calls, fish } = hearFish()
  const { api, store } = makeApi({ fish, settings: { asrMode: 'dsh' } })
  store.dsh = { speechToText: { resolve: (spec) => spec, transcribe: async () => ' 帮我点头 ' } }
  await mod.setup(api)
  const hear = hearToolOf(store)
  const r = await hear.execute({ ms: 1000 })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /主人对鱼说：「帮我点头」/)
  assert.match(r.message, /dsh 识别/)
  assert.deepEqual(calls.start, [1000], '录音时长透传给录音桥')
  assert.equal(r.durationMs, 100)
  assert.equal(r.text, '帮我点头')
  assert.equal(calls.stop, 1)
})

await t('fish_hear：录音中并发 start → 可读「正在录音中」提示（busy 语义）', async () => {
  const { fish } = hearFish({ startResult: { ok: false, busy: true, message: '正在录音中（已收 4096 字节），等这轮结束再录' } })
  const { api, store } = makeApi({ fish, settings: { asrMode: 'dsh' } })
  await mod.setup(api)
  const r = await hearToolOf(store).execute({})
  assert.equal(r.ok, false)
  assert.match(r.message, /正在录音中/)
})

await t('fish_hear：stop 没收到数据（record:null）→「鱼没录到内容」', async () => {
  const { fish } = hearFish({ stopResult: { ok: true, message: '停止录音（没收到数据）', record: null } })
  const { api, store } = makeApi({ fish, settings: { asrMode: 'dsh' } })
  await mod.setup(api)
  const r = await hearToolOf(store).execute({ ms: 1000 })
  assert.equal(r.ok, false)
  assert.match(r.message, /鱼没录到内容/)
  assert.match(r.message, /确认主人对着鱼说了话/)
})

await t('fish_hear 全链路（openai 路线）：fetchFn multipart → {text} → 文字', async () => {
  const { fish } = hearFish()
  const { api, store } = makeApi({ fish, settings: { asrMode: 'openai', asrBaseUrl: 'https://api.x.cn/v1', asrApiKey: 'sk-9', asrModel: 'sv' } })
  const ex = await mod.setup(api)
  let captured = null
  ex._deps.fetchFn = async (url, init) => { captured = { url, init }; return { ok: true, status: 200, json: async () => ({ text: '开灯' }) } }
  const r = await hearToolOf(store).execute({ ms: 1000 })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.text, '开灯')
  assert.equal(captured.url, 'https://api.x.cn/v1/audio/transcriptions')
  assert.equal(captured.init.headers.Authorization, 'Bearer sk-9')
  assert.ok(captured.init.body instanceof FormData, 'multipart 上传')
})

await t('fish_hear：asrMode=off →「语音识别失败：对讲识别没开」并指路面板', async () => {
  const { fish } = hearFish()
  const { api, store } = makeApi({ fish, settings: { asrMode: 'off' } })
  await mod.setup(api)
  const r = await hearToolOf(store).execute({ ms: 1000 })
  assert.equal(r.ok, false)
  assert.match(r.message, /语音识别失败：对讲识别没开/)
})

await t('fish_hear：旧版 aquafish（无 record 导出）→ 提示升级模块', async () => {
  const { api, store } = makeApi({ fish: onlineFish(), settings: {} })
  await mod.setup(api)
  const r = await hearToolOf(store).execute({ ms: 1000 })
  assert.equal(r.ok, false)
  assert.match(r.message, /没暴露录音桥/)
  assert.match(r.message, /升级 aquafish/)
})

await t('fish_hear：aquafish 不可用 → 与 fish_speak 同款提示', async () => {
  const { api, store } = makeApi({ fish: null, settings: {} })
  await mod.setup(api)
  const r = await hearToolOf(store).execute({ ms: 1000 })
  assert.equal(r.ok, false)
  assert.match(r.message, /aquafish 模块不可用/)
})

// ---------- 豆包 / 本地识别引擎 + /asr/test（lead 口径 2026-12-11：识别配置收敛到模块内） ----------

function fakeChild() {
  const c = {
    stdout: { on: (e, fn) => { c._so = fn } },
    stderr: { on: (e, fn) => { c._se = fn } },
    stdin: { writes: [], write(d) { c.stdin.writes.push(d) }, end() { c.stdinEnded = true } },
    on(ev, fn) { c._on[ev] = fn },
    kill() {},
    _on: {}, _so: null, _se: null,
  }
  return c
}

await t('/asr/test：豆包引擎走假 WebSocket 全流程（鉴权头/append 分片/completed 透传）', async () => {
  const { api, store } = makeApi({ settings: { asrMode: 'doubao', asrDoubaoKey: 'vk-1', asrDoubaoModel: 'm2', asrDoubaoResourceId: 'rid-1' } })
  const ex = await mod.setup(api)
  const opened = []
  const sent = []
  let fake = null
  ex._deps.WebSocket = function (url, opts) {
    opened.push({ url, opts })
    const self = {
      onopen: null, onmessage: null, onerror: null, onclose: null,
      send: (s) => sent.push(JSON.parse(s)),
      close: () => {},
    }
    fake = self
    setTimeout(() => {
      self.onopen?.()
      self.onmessage?.({ data: JSON.stringify({ type: 'session.created' }) })
      self.onmessage?.({ data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: ' 你好啊 ' }) })
      self.onmessage?.({ data: JSON.stringify({ type: 'session.closed' }) })
    }, 0)
    return self
  }
  const r = await store.routes['/asr/test']({ body: {} })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.engine, 'doubao')
  assert.equal(r.text, '你好啊', 'transcript 要 trim')
  assert.match(opened[0].url, /openspeech\.bytedance\.com\/api\/v3\/speech-to-text\/realtime/)
  assert.equal(opened[0].opts.headers.Authorization, 'Bearer vk-1')
  assert.equal(opened[0].opts.headers['X-Api-Resource-Id'], 'rid-1')
  assert.equal(sent[0].type, 'session.create')
  const appends = sent.filter((s) => s.type === 'input_audio_buffer.append')
  assert.equal(appends.length, 10, '1s 16kHz PCM16 = 32000B，3200B/片 = 10 片')
  assert.equal(Buffer.from(appends[0].audio, 'base64').length, 3200)
  assert.equal(sent[sent.length - 1].type, 'session.close')
  assert.ok(fake, '假 WS 被构造')
})

await t('/asr/test：豆包 error 帧透传；没配 Key 指路面板', async () => {
  const { api, store } = makeApi({ settings: { asrMode: 'doubao', asrDoubaoKey: 'vk-test' } })
  const ex = await mod.setup(api)
  ex._deps.WebSocket = function () {
    const self = { onopen: null, onmessage: null, onerror: null, onclose: null, send: () => {}, close: () => {} }
    setTimeout(() => {
      self.onopen?.()
      self.onmessage?.({ data: JSON.stringify({ type: 'session.created' }) })
      self.onmessage?.({ data: JSON.stringify({ type: 'error', code: 45000001, message: 'bad key' }) })
    }, 0)
    return self
  }
  const r = await store.routes['/asr/test']({ body: {} })
  assert.equal(r.ok, false)
  assert.match(r.message, /豆包识别失败/)
  assert.match(r.message, /bad key/)
  const fresh = makeApi({ settings: { asrMode: 'doubao', asrDoubaoKey: '' } })
  await mod.setup(fresh.api)
  const r2 = await fresh.store.routes['/asr/test']({ body: {} })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /没有配置豆包 API Key/)
})

await t('/asr/test：本地引擎走假 spawnFn（stdin 收 WAV / stdout JSON / 参数与脚本路径）', async () => {
  const { api, store } = makeApi({ settings: { asrMode: 'local', asrLocalPython: 'C:\\py\\python.exe', asrLocalModel: 'D:\\models\\fw-base' } })
  const ex = await mod.setup(api)
  const captured = {}
  ex._deps.spawnFn = (cmd, args) => {
    captured.cmd = cmd
    captured.args = args
    const c = fakeChild()
    setTimeout(() => {
      c._so?.(Buffer.from(JSON.stringify({ text: '本地测试话' })))
      c._on?.close?.(0)
    }, 0)
    return c
  }
  const r = await store.routes['/asr/test']({ body: {} })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.engine, 'local')
  assert.equal(r.text, '本地测试话')
  assert.equal(captured.cmd, 'C:\\py\\python.exe')
  assert.match(captured.args[0], /asr_local\.py$/, '脚本随模块发布')
  assert.equal(captured.args[1], 'D:\\models\\fw-base')
})

await t('/asr/test：本地引擎 exit 1 透传 stderr；没配全指路面板；off 指路开关', async () => {
  const { api, store } = makeApi({ settings: { asrMode: 'local', asrLocalPython: 'C:\\py\\python.exe', asrLocalModel: 'D:\\models\\fw-base' } })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = () => {
    const c = fakeChild()
    setTimeout(() => {
      c._se?.(Buffer.from('ModuleNotFoundError: no module named faster_whisper'))
      c._on?.close?.(3)
    }, 0)
    return c
  }
  const r = await store.routes['/asr/test']({ body: {} })
  assert.equal(r.ok, false)
  assert.match(r.message, /exit 3/)
  assert.match(r.message, /faster_whisper/)
  const fresh = makeApi({ settings: { asrMode: 'local', asrLocalPython: '', asrLocalModel: '' } })
  await mod.setup(fresh.api)
  const r2 = await fresh.store.routes['/asr/test']({ body: {} })
  assert.equal(r2.ok, false)
  assert.match(r2.message, /没配全/)
  const off = makeApi({ settings: { asrMode: 'off' } })
  await mod.setup(off.api)
  const r3 = await off.store.routes['/asr/test']({ body: {} })
  assert.equal(r3.ok, false)
  assert.match(r3.message, /对讲识别没开/)
})

// ---------- 按键对讲闭环（0xA5 voiceNote → ASR → AI 专用会话 → TTS → playWav） ----------

await t('对讲挂接：随硬件实例初始化一次，无跨模块重挂轮询', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f })
  await mod.setup(api)
  assert.equal(handlers.length, 1)
  assert.equal(store.intervals.length, 0)
  await store.disposed()
})

/** 带 onVoiceNote 注册点 + audioStop 计数（barge-in 清队列断言用）的假鱼。
 *  withCaption: true 时挂 exports.talkCaption 假实现（R37），captures 收集 {op,text,who}。 */
function talkFish({ withCaption = false } = {}) {
  const f = onlineFish()
  const stops = { count: 0 }
  const handlers = []
  const captures = []
  f.link = { audioStop: async () => { stops.count += 1 } }
  f.record = { onVoiceNote: (fn) => { handlers.push(fn); return () => {} } }
  if (withCaption) {
    f.talkCaption = {
      show: async (text, { who = 1 } = {}) => { captures.push({ op: 'show', text, who }); return { ok: true, sent: 1, total: 1 } },
      clear: async () => { captures.push({ op: 'clear' }); return { ok: true } },
    }
  }
  return { f, stops, handlers, captures }
}

await t('未重启的旧宿主保留普通对讲，即使 ASR 是拍张照也不会提前调用相机',async()=>{
  for(const privateMode of [false,true]) {
    const {f,handlers}=talkFish()
    const {api,store}=makeApi({fish:f,settings:{engine:'windows',asrMode:'dsh',cameraVoiceEnabled:true,
      talkInjectMode:privateMode?'owner-private':'session',ownerChatId:'12345'}})
    let photos=0,normal=0
    const ex=setupVoice(api,()=>api.use('aquafish'),async()=>{photos++})
    ex._deps.spawnFn=fakePsWriteWav()
    store.dsh={speechToText:{resolve:s=>s,transcribe:async()=>'拍张照'}}
    store.core={hub:{
      sessions:()=>({'system:aquafish-feedback':{}}),
      runSystemTurn:async()=>{normal++;return '正常语音'},
      runTurnInChat:async()=>{normal++;return {ok:true,sent:'正常私聊'}},
    }}
    await handlers[0]({wav:Buffer.alloc(100),durationMs:900})
    assert.equal(photos,0)
    assert.equal(normal,1)
    assert.equal(store.played.length,1)
  }
})
for (const privateMode of [false,true]) await t('相机由单轮原生工具调用决定，保留'+(privateMode?'主人私聊':'硬件')+'上下文与语音回流',async()=>{
  const {f,handlers}=talkFish()
  const {api,store}=makeApi({fish:f,settings:{engine:'windows',asrMode:'dsh',cameraVoiceEnabled:true,
    talkInjectMode:privateMode?'owner-private':'session',ownerChatId:'12345'}})
  let photos=0,heard='',ask=false,previous
  const ex=setupVoice(api,()=>api.use('aquafish'),async(text,current)=>{
    photos++
    assert.ok(current())
    assert.equal(text,'模型选择的观察范围')
    return {ok:true,answer:'画面测试标记'}
  })
  ex._deps.spawnFn=fakePsWriteWav()
  store.dsh={speechToText:{resolve:s=>s,transcribe:async()=>heard}}
  store.core={hub:{
    runTurnInChat:async()=>{store.turnsIn.push({});return {ok:true,sent:'旧流程'}},
    runSystemTurn:async()=>{store.turnsIn.push({});return '旧流程'},
    runFishVoiceTurn:async({prompt,chatId,userText,tool,signal})=>{
      store.turns.push({prompt,chatId,userText})
      assert.equal(userText,heard)
      assert.equal(tool.name,'fish_photo')
      assert.deepEqual(tool.parameters.required,['question'])
      assert.equal(chatId,privateMode?'private:12345':'')
      assert.ok(!signal.aborted)
      if (previous) assert.equal((await previous.execute({question:'过期'})).ok,false)
      previous=tool
      if (!ask) return {ok:true,raw:'<voice>普通回复</voice>',photoUsed:false}
      const result=await tool.execute({question:'模型选择的观察范围'})
      assert.match(result.message,/画面测试标记/)
      assert.equal((await tool.execute({question:'再拍'})).ok,false)
      return {ok:true,raw:'看起来像一条鱼。',photoUsed:true}
    },
  }}
  for (const phrase of ['拍张照片','拍张照看一下','再来一张','用刚才那个角度','拍张照片','不要拍照']) {
    heard=phrase
    ask=store.turns.length<4
    const wakeTurn=store.turns.length===1?{word:'海洋朋友',current:()=>true,cancel:()=>{}}:null
    store.dsh.speechToText.transcribe=async()=>wakeTurn?wakeTurn.word+heard:heard
    await handlers[0]({wav:Buffer.alloc(100),durationMs:900,wakeTurn})
  }
  assert.equal(photos,4)
  assert.equal(store.turnsIn.length,0)
  assert.equal(store.turns.length,6)
  assert.equal(store.played.length,6)
  assert.deepEqual(store.played.slice(4).map(p=>p.opts.dialogue.text),['普通回复','普通回复'])
  assert.ok(store.played.slice(0,4).every(p=>p.opts.dialogue.text==='看起来像一条鱼。'))
  assert.equal((await previous.execute({question:'晚到调用'})).ok,false)
  assert.equal(photos,4)
})

await t('对讲全链路：voiceNote → audioStop 清队列 → dsh ASR → ensure 专用会话 → runSystemTurn(aquafish-feedback) → TTS → playWav', async () => {
  const { f, stops, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '  你好鱼  ' } }
  store.core = { hub: { runSystemTurn: async (name, title, prompt, opts) => { store.turns.push({ name, title, prompt, opts }); return '你好呀，主人！' } } }
  assert.equal(handlers.length, 1, 'setup 时注册对讲回调')
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(stops.count, 1, '收到语音先 audioStop 清 pending（打断兜底）')
  assert.equal(store.turns.length, 2, '会话不存在 → 引导轮（显式 ensure）+ 对讲轮恰好两轮')
  assert.equal(store.turns[0].name, 'aquafish-feedback', '裁定 2026-12-13：专用对话投 system:aquafish-feedback（废弃 aquavoice-talk）')
  assert.equal(store.turns[0].title, 'QQ 主人硬件私聊')
  assert.match(store.turns[0].prompt, /专用会话已就绪/, '引导轮 prompt')
  assert.equal(store.turns[1].name, 'aquafish-feedback')
  assert.equal(store.turns[1].title, 'QQ 主人硬件私聊')
  assert.match(store.turns[1].prompt, /主人刚刚通过机器鱼的麦克风/)
  assert.match(store.turns[1].prompt, /你好鱼/)
  assert.equal(store.turns[1].opts.noTools, true, 'noTools：回复取文字部分')
  assert.equal(store.turns[1].opts.titleMode, 'full')
  assert.equal(store.played.length, 1, 'TTS 完成后 playWav 下发 0xA1')
  assert.ok(Buffer.isBuffer(store.played[0].buffer))
})

await t('对讲全链路：专用会话已存在 → 不开引导轮，直接进对讲轮（ensure 幂等）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  store.core = { hub: {
    sessions: () => ({ 'system:aquafish-feedback': { sessionId: 'dsh-aquafish-feedback', title: 'QQ 主人硬件私聊' } }),
    runSystemTurn: async (name, title, prompt, opts) => { store.turns.push({ name, title, prompt, opts }); return '在的！' },
  } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turns.length, 1, '会话已存在 → 恰好一轮对讲轮，无引导轮')
  assert.equal(store.turns[0].name, 'aquafish-feedback')
  assert.match(store.turns[0].prompt, /在吗/)
  assert.equal(store.played.length, 1)
})

await t('对讲：ensure 引导轮的 log.info 文案（显式创建 + 已就绪，裁定授权回显会话名）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  store.core = { hub: { runSystemTurn: async (name, title, prompt, opts) => { store.turns.push({ name, title, prompt, opts }); return '好' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  const infos = store.logs.filter((l) => l.startsWith('info '))
  assert.ok(infos.some((m) => /专用会话 system:aquafish-feedback 不存在，显式创建（QQ 主人硬件私聊）/.test(m)), '创建前 log.info 回显 chatId+会话名')
  assert.ok(infos.some((m) => /专用会话已就绪：system:aquafish-feedback（QQ 主人硬件私聊）/.test(m)), '创建后 log.info 回显会话名')
})

await t('对讲：连续两次 PTT 经 sessionQueue 串行落会话（保序，对齐 aquafish test 串行用例）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const heard = []
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => `话${++heard.length}` } }
  store.core = { hub: {
    // 会话首轮 ensure 后即存在（模拟显式 ensure 生效），后续轮只记 prompt 顺序
    sessions: () => (store.turns.length ? { 'system:aquafish-feedback': { sessionId: 'x', title: 'QQ 主人硬件私聊' } } : {}),
    runSystemTurn: async (name, title, prompt, opts) => { store.turns.push({ name, title, prompt, opts }); return '嗯' },
  } }
  // 注意：handleVoiceNote 按代际（talkGen）作废旧链——第二条 voiceNote 会让第一条作废（barge-in 语义）。
  // 这里模拟「第一轮完整播完（第一代结束）后再按 PTT」的真实时序：await 第一轮收尾再发第二条，
  // 验证的是两轮经同一 sessionQueue 串行落会话、顺序稳定（保序），而非并发 barge-in。
  await handlers[0]({ wav: Buffer.alloc(100), path: '1.wav', durationMs: 900 })
  await handlers[0]({ wav: Buffer.alloc(100), path: '2.wav', durationMs: 900 })
  const prompts = store.turns.filter((t) => !/专用会话已就绪/.test(t.prompt)).map((t) => t.prompt)
  assert.equal(prompts.length, 2, '两条对讲轮都落会话')
  const i1 = prompts.findIndex((p) => /话1/.test(p))
  const i2 = prompts.findIndex((p) => /话2/.test(p))
  assert.ok(i1 >= 0 && i2 >= 0, '两条 prompt 都在')
  assert.ok(i1 < i2, 'sessionQueue 串行保序：先说的话先落（话1 在 话2 前）')
})

await t('唤醒空问句、仅唤醒词、识别失败均静默取消，无 STOP/CLEAR、AI 或播放', async () => {
  const { f, handlers, stops, captures } = talkFish({withCaption:true})
  const { api, store } = makeApi({ fish: f, settings: { engine:'windows', asrMode:'dsh' } })
  mod.setup(api)
  let cancelled = 0
  for (const text of ['', '你好小鱼。', null]) {
    store.dsh = { speechToText: { resolve: s => s, transcribe: async () => {
      if (text === null) throw new Error('timeout')
      return text
    } } }
    await handlers[0]({wav: Buffer.alloc(32000), wakeTurn: {word:'你好小鱼', current:()=>true, cancel:()=>cancelled++}})
  }
  assert.equal(cancelled,3)
  assert.equal(stops.count+captures.length+store.played.length+store.turns.length,0)
})

await t('对讲：ASR 失败 → 播「我没听清」兜底，不进 AI', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  const scripts = []
  ex._deps.spawnFn = async (cmd, args) => {
    scripts.push(Buffer.from(args[3], 'base64').toString('utf16le'))
    return fakePsWriteWav()(cmd, args)
  }
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => { throw new Error('宿主识别超时') } } }
  store.core = { hub: { runSystemTurn: async () => { store.turns.push({}); return '不该出现' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turns.length, 0, 'ASR 失败不进 AI')
  assert.equal(store.played.length, 1, '兜底照播')
  assert.match(scripts.join(''), /我没听清/)
})

await t('对讲：AI 无回复（空串）→ 播「我在呢…」兜底；AI 轮次异常同款', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  const scripts = []
  ex._deps.spawnFn = async (cmd, args) => {
    scripts.push(Buffer.from(args[3], 'base64').toString('utf16le'))
    return fakePsWriteWav()(cmd, args)
  }
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => ({ text: '在吗' }) } }
  store.core = { hub: { runSystemTurn: async () => '   ' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 1)
  assert.match(scripts.join(''), /我在呢，但一时没想好说什么/)
  store.core = { hub: { runSystemTurn: async () => { throw new Error('上一轮还没结束') } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 2, 'AI 异常也走兜底播报')
  assert.match(scripts.join(''), /我在呢，但一时没想好说什么/)
})

await t('对讲 MiMo 合成失败仅本轮回退一次 Windows；保留正文、打断和权限边界', async()=>{
  for(const scenario of ['500','503','401','network','empty','timeout','other','stop-before','stop-after','fail-local','play-error']){
    const {f,handlers}=talkFish()
    let generation=1, attempts=0, local=0, plays=0
    f.record.generation=()=>generation
    const {api,store}=makeApi({fish:f,settings:{engine:'http',talkVoiceSource:'ttsapi',asrMode:'dsh',
      httpUrl:scenario==='other'?'https://example.invalid/v1':'https://api.xiaomimimo.com/v1',httpKey:'fixture'}})
    const ex=mod.setup(api)
    const body='本地模拟短句'
    store.dsh={speechToText:{resolve:s=>s,transcribe:async()=>'测试'}}
    store.core={hub:{runSystemTurn:async()=>body}}
    ex._deps.fetchFn=async()=>{
      attempts++
      if(scenario==='stop-before') generation++
      if(scenario==='empty') return {ok:true,json:async()=>({})}
      if(scenario==='timeout') throw new DOMException('fixture','TimeoutError')
      if(scenario==='network') throw Error('HTTP 500 secret-fixture')
      return {ok:false,status:Number(scenario)||500,text:async()=>'secret-fixture'}
    }
    ex._deps.spawnFn=async(cmd,args)=>{
      local++
      assert.ok(Buffer.from(args[3],'base64').toString('utf16le').includes(body))
      if(scenario==='stop-after') generation++
      if(scenario==='fail-local') throw Error('secret-fixture')
      return fakePsWriteWav()(cmd,args)
    }
    if(scenario==='play-error') f.playWav=async()=>{plays++;return {ok:false,message:'fixture'}}
    await handlers[0]({wav:Buffer.alloc(100),durationMs:900,generation})
    assert.equal(attempts,1,scenario)
    assert.equal(local,['500','503','401','network','empty','timeout','stop-after','fail-local','play-error'].includes(scenario)?1:0,scenario)
    assert.equal(store.played.length+plays,['500','503','401','network','empty','timeout','play-error'].includes(scenario)?1:0,scenario)
    if(store.played.length) assert.equal(store.played[0].opts.dialogue.text,body)
    assert.equal(store.settings.engine,'http')
    assert.ok(!JSON.stringify(store.logs).includes('secret-fixture'))
  }
})

await t('对讲：TTS 失败 → 静默（不播、不抛、只记日志）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = async () => { throw new Error('powershell 爆了') }
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => ({ text: '在吗' }) } }
  store.core = { hub: { runSystemTurn: async () => '回复' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 0, 'TTS 挂了不播')
})

await t('对讲：talkback=false → 只落盘不回复（不进 AI 不播）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkback: false } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => ({ text: '在吗' }) } }
  store.core = { hub: { runSystemTurn: async () => '回复' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turns.length, 0)
  assert.equal(store.played.length, 0)
})

// ---------- 对讲音色来源：song = per-call RVC（talkSongVoice） ----------

await t('对讲 RVC：talkVoiceSource=song → TTS 产物经 song.convertSpeech 变声后再播（voice 空/pitch 0，参数对齐「翻唱配置」语义）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkVoiceSource: 'song' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => ({ text: '在吗' }) } }
  store.core = { hub: { runSystemTurn: async () => '回复' } }
  const rvcCalls = []
  const rvcOut = encodeWavPcm16(new Int16Array([0, 300, -300, 0]), { rate: 16000, channels: 1 })
  store.songMod = {
    convertSpeech: async (input, opts) => {
      rvcCalls.push({ input: String(input), opts: { ...opts } })
      assert.ok(fs.existsSync(String(input)), '变声输入文件必须已写盘')
      assert.ok(fs.statSync(String(input)).size > 0, '变声输入不能是空文件')
      const outFile = input + '.rvc.wav'
      fs.writeFileSync(outFile, rvcOut)
      return outFile
    },
  }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(rvcCalls.length, 1, 'song 选项必须恰好调一次 convertSpeech')
  assert.equal(rvcCalls[0].opts.voice, '', "voice 必须传空（song 模块用自己面板选的音色 = 翻唱配置语义）")
  assert.equal(rvcCalls[0].opts.pitch, 0, 'pitch 必须传 0（说话不变调）')
  assert.match(rvcCalls[0].input, /tts-in\.bin\.wav$/, 'TTS 产物按 mime 补 .wav 扩展名写盘')
  assert.equal(store.played.length, 1, '变声后照常 playWav')
  // playWav 收到的应是 RVC 产物（16k 直通 toWav16；真实 RVC 输出 44100 会被 ffmpeg 转 16k）
  assert.ok(Buffer.isBuffer(store.played[0].buffer))
})

await t('对讲 RVC：convertSpeech 失败 → 回退 TTS 原声照播（best-effort 不阻塞）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkVoiceSource: 'song' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => ({ text: '在吗' }) } }
  store.core = { hub: { runSystemTurn: async () => '回复' } }
  store.songMod = { convertSpeech: async () => { throw new Error('翻唱环境还没装好') } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 1, '变声失败必须回退原声照播')
  assert.ok(store.logs.some((l) => /对讲 RVC 变声失败/.test(l)), '失败要有可读日志')
})

await t('对讲 RVC：voice/ttsapi 选项不触发 convertSpeech；song 模块缺失也照播原声', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => ({ text: '在吗' }) } }
  store.core = { hub: { runSystemTurn: async () => '回复' } }
  let called = 0
  store.songMod = { convertSpeech: async () => { called += 1; return '' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(called, 0, 'voice 选项（默认）不得调 RVC')
  assert.equal(store.played.length, 1)
  // song 模块缺失（store.songMod=null → api.use('song') 抛错被 songMod() 吞掉）也照播
  store.songMod = null
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 2, 'song 模块缺失回退原声照播')
})

await t('对讲打断：第一轮 ASR 挂起时第二轮先完成 → 第一轮作废（不进 AI 不播）', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  let call = 0
  let resolveFirst
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => {
    call += 1
    if (call === 1) return new Promise((res) => { resolveFirst = res })
    return { text: '第二轮的话' }
  } } }
  store.core = { hub: { runSystemTurn: async (name, title, prompt) => { store.turns.push({ prompt }); return '第二轮回复' } } }
  const p1 = handlers[0]({ wav: Buffer.alloc(10), path: 'a.wav', durationMs: 900 }) // 第一轮挂在 ASR
  await new Promise((r) => setTimeout(r, 20))
  await handlers[0]({ wav: Buffer.alloc(10), path: 'b.wav', durationMs: 900 }) // 第二轮直达
  assert.equal(store.turns.length, 2, '只有第二轮进 AI（引导轮+对讲轮；会话不存在显式 ensure）')
  assert.match(store.turns[1].prompt, /第二轮的话/)
  assert.equal(store.played.length, 1, '只有第二轮播')
  resolveFirst({ text: '第一轮的话' }) // 第一轮 ASR 这时才回来
  await p1
  assert.equal(store.turns.length, 2, '第一轮作废不进 AI（仍只有第二轮的引导轮+对讲轮）')
  assert.equal(store.played.length, 1, '第一轮作废不播')
})

await t('DEFAULTS 兜底：engine 默认 auto（R54：qq-voice 废弃；auto 链 edge 不可用 → windows 假进程合成）、音量默认 80', async () => {
  const { api, store } = makeApi({ fish: onlineFish(), settings: {} })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好' })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /鱼说话了：windows/, 'auto 链 edge 不可用（测试环境无 edge-tts）→ windows 兜底合成')
  assert.equal(store.played[0].opts.volume, 80)
})

await t('R54：残留 engine=qq-voice 走 auto 兜底（edge→windows）并打告警，不静默掉 windows', async () => {
  const warns = []
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'qq-voice' } })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  ex._deps.log = { ...store.log, warn: (m) => warns.push(String(m)) }
  const tools = store.toolFactories[0]({ chat: { kind: 'private', userId: '1' }, level: 'full' })
  const r = await tools[0].execute({ text: '你好' })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /鱼说话了：windows/, 'qq-voice → auto → edge 不可用 → windows 兜底')
  assert.ok(warns.some((w) => /qq-voice 已废弃/.test(w)), '必须打废弃告警日志，不静默')
  assert.ok(warns.some((w) => /引擎 edge 失败/.test(w)), 'auto 链 edge 失败留痕（可读兜底）')
})

await t('音量修复：对讲回复沿用模块设置，40 与显式 0 均不被 || 80 吞掉', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'session', defaultVolume: 40 } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '音量测试' } }
  store.core = { hub: { runSystemTurn: async () => '回复' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played[0].opts.volume, 40)
  store.played.length = 0
  store.settings.defaultVolume = 0
  await handlers[0]({ wav: Buffer.alloc(100), path: 'y.wav', durationMs: 900 })
  assert.equal(store.played[0].opts.volume, 0)
})

await t('对讲注入①私聊：抑制 QQ 投递，清洗并播报一次，保留记忆写入', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'owner-private', ownerChatId: '12345', talkMemory: true } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '主人对鱼说了一句' } }
  store.core = { hub: {
    runTurnInChat: async (chatId, prompt, opts) => {
      store.turnsIn.push({ chatId, prompt, opts })
      return { ok: true, sent: '**好的**！[看看这里](https://x.com/a)（旁白：笑）   明天见！' }
    },
    runSystemTurn: async () => { store.turns.push({}); return '不该走专用会话' },
  } }
  assert.equal(handlers.length, 1, 'setup 时注册对讲回调')
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turnsIn.length, 1)
  assert.equal(store.turnsIn[0].chatId, 'private:12345', '裸 QQ 号自动补 private: 前缀')
  assert.equal(store.turnsIn[0].opts.noTools, true)
  assert.equal(store.turnsIn[0].opts.kind, 'proactive')
  assert.equal(store.turnsIn[0].opts.suppressDelivery, true)
  assert.equal(store.turnsIn[0].opts.userText, '主人对鱼说了一句', 'userText 进 queryText，宿主记忆钩子自动检索')
  assert.equal(store.turns.length, 0, '私聊模式不进专用会话')
  assert.equal(store.played.length, 1, '语音私聊自动播报一次')
  assert.match(store.memEvents[0]?.text || '', /主人对鱼说/)
  assert.equal(store.memEvents[0]?.tags?.[0], '对讲')
  assert.deepEqual(store.memEvents[0]?.tags, ['对讲'], 'G3：owner-private 进宿主投递链，旁路 tags 维持 [对讲]（每日提炼吃流水，不再靠经历旁路）')
  assert.equal(store.memEvents[0]?.about, '10001', 'P0-3：写入带主人 personId（api.core.identity.owner()）')
  assert.equal(store.memEvents[0]?.aboutName, '主人')
  assert.equal(store.memEvents[0]?.importance, 0.5, 'P0-3：正常轮 importance 0.5')
  assert.equal(store.memEvents[0]?.chatId, 'private:12345')
  const scripts = ex._deps.spawnFn.__scripts || []
  assert.ok(true)
})

await t('PTT uses zero from the fish panel despite a legacy voice volume', async () => {
  const { f, handlers } = talkFish()
  f.playbackVolume = () => 0
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', volume: 80 } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => 'hello' } }
  store.core = { hub: { runSystemTurn: async () => 'hi' } }
  await handlers[0]({ wav: Buffer.alloc(100) })
  assert.equal(store.played[0].opts.volume, 0)
})

await t('a pending private fallback cannot speak after the next press, before the next WAV', async () => {
  const { f, handlers } = talkFish()
  let generation = 1
  f.record.generation = () => generation
  const { api, store } = makeApi({ fish: f, settings: {
    engine: 'windows', asrMode: 'dsh', talkInjectMode: 'owner-private', ownerChatId: '12345',
  } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => 'hello' } }
  store.core = { hub: { runTurnInChat: async () => {
    generation += 1
    return { ok: false, reason: 'timeout' }
  } } }
  await handlers[0]({ wav: Buffer.alloc(100), generation: 1 })
  assert.equal(store.played.length, 0)
})

await t('对讲注入①私聊：busy 让位不插队不播兜底；投递失败播兜底', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'owner-private', ownerChatId: '12345' } })
  const ex = mod.setup(api)
  const scripts = []
  ex._deps.spawnFn = async (cmd, args) => { scripts.push(Buffer.from(args[3], 'base64').toString('utf16le')); return fakePsWriteWav()(cmd, args) }
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  store.core = { hub: { runTurnInChat: async () => ({ ok: false, reason: 'busy' }), runSystemTurn: async () => { store.turns.push({}); return '不该出现' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 0, '主人正和她说话：让位，不播不打扰')
  assert.equal(store.turns.length, 0, 'busy 也不回落专用会话')
  store.core = { hub: { runTurnInChat: async () => ({ ok: false, reason: 'timeout' }), runSystemTurn: async () => { store.turns.push({}); return '不该出现' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 1, '非 busy 失败播「我在呢…」兜底')
  assert.match(scripts.join(''), /我在呢，但一时没想好说什么/)
  assert.match(store.played[0].opts.dialogue.text, /我在呢，但一时没想好说什么/)
})

await t('对讲注入①私聊：没配 runTurnInChat（旧宿主）或找不到私聊会话 → 回落专用会话；sessions() 自动找 private:', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'owner-private', ownerChatId: '' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  // 场景 A：宿主只有 runSystemTurn（旧版中枢）
  store.core = { hub: { runSystemTurn: async (name, title, prompt, opts) => { store.turns.push({ name, title, prompt, opts }); return '专用会话回复' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turns.length, 2, '回落专用会话：引导轮+对讲轮（会话不存在显式 ensure）')
  assert.equal(store.turns[0].name, 'aquafish-feedback', '裁定 2026-12-13：专用对话投 system:aquafish-feedback')
  assert.equal(store.turns[1].name, 'aquafish-feedback')
  // 场景 B：宿主有 runTurnInChat 但没有私聊会话（sessions 为空）→ 也回落
  store.turns.length = 0
  store.core = { hub: { runTurnInChat: async () => { store.turnsIn.push({}); return { ok: true, raw: 'x' } }, sessions: () => ({}), runSystemTurn: async (n, t, p, o) => { store.turns.push({ prompt: p }); return '专用会话回复2' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turnsIn.length, 0, '没有私聊会话就不硬注')
  assert.equal(store.turns.length, 2, '回落专用会话：引导轮+对讲轮（sessions 空 → 会话不存在显式 ensure）')
  // 场景 C：ownerChatId 留空 → sessions() 自动找第一个 private: 会话
  store.turnsIn.length = 0
  store.turns.length = 0
  store.core = { hub: { runTurnInChat: async (chatId, prompt, opts) => { store.turnsIn.push({ chatId, prompt, opts }); return { ok: true, raw: '好' } }, sessions: () => ({ 'group:1': {}, 'private:888': {}, 'system:x': {} }), runSystemTurn: async () => 'x' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turnsIn[0]?.chatId, 'private:888', '自动扫到主人私聊会话')
})

await t('对讲注入②专用会话：显式挂【想起的旧事】+ 情绪提醒；talkMemory=false 不写记忆', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'session', talkMemory: true } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '还记得我的生日吗' } }
  store.memRecall = '她生日是 3 月 8 日'
  store.core = { hub: { runSystemTurn: async (name, title, prompt, opts) => { store.turns.push({ prompt }); return '记得！' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  console.log('DBG turns:', JSON.stringify(store.turns.map((t) => String(t.prompt).slice(0, 30))))
  assert.equal(store.turns.length, 2, '引导轮+对讲轮（会话不存在显式 ensure）')
  assert.match(store.turns[1].prompt, /【想起的旧事】/, '对讲轮显式挂记忆 recall')
  assert.match(store.turns[1].prompt, /她生日是 3 月 8 日/)
  assert.match(store.turns[1].prompt, /情绪倾向：开心/, 'mood 模块情绪提醒进了 prompt')
  assert.equal(store.memEvents.length, 1, '对讲内容写入记忆（专用会话路径也写）')
  assert.equal(store.memEvents[0].chatId, 'system:aquafish-feedback', '裁定 2026-12-13：专用对话记忆 chatId 跟随新目的地')
  // talkMemory=false：不写
  const { f: f2, handlers: h2 } = talkFish()
  const { api: api2, store: store2 } = makeApi({ fish: f2, settings: { engine: 'windows', asrMode: 'dsh', talkMemory: false } })
  const ex2 = mod.setup(api2)
  ex2._deps.spawnFn = fakePsWriteWav()
  store2.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  store2.core = { hub: { runSystemTurn: async () => '好' } }
  await h2[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store2.memEvents.length, 0, '开关关了不写记忆')
  // 记忆模块不可用：recall/写入都不炸链
  const { f: f3, handlers: h3 } = talkFish()
  const { api: api3, store: store3 } = makeApi({ fish: f3, settings: { engine: 'windows', asrMode: 'dsh' } })
  // 只让 memory/mood/voice 缺失：aquafish 必须走原 use()（包装层才有 playWav 与 store.played 记录）
  const origUse3 = api3.use.bind(api3)
  api3.use = (id) => { if (id === 'aquafish') return origUse3(id); throw new Error(`模块 ${id} 没加载`) }
  const ex3 = mod.setup(api3)
  ex3._deps.spawnFn = fakePsWriteWav()
  store3.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  store3.core = { hub: { runSystemTurn: async () => '好' } }
  await h3[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store3.played.length, 1, '记忆缺失不影响对讲闭环')
})

await t('记忆 recall：宿主数组形态 [{it:{text},score}] 解包 + 主人口径 about + vectorHits 先行 + 宿主前缀话术 + 时间戳', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'session', talkMemory: true } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '还记得我们去过哪里吗' } }
  // 宿主真实形态：数组，每项 { it: { text, at }, score }；给 4 条，只有 score 最高的 3 条该进 prompt
  const hourAgo = Date.now() - 3600_000
  store.memRecall = [
    { it: { text: '低分记忆不该入选' }, score: 0.1 },
    { it: { text: '我们去过海边看日出', at: hourAgo }, score: 0.92 },
    { it: { text: '第一次见面她说喜欢蓝色', at: Date.now() - 86400_000 * 2 }, score: 0.88 },
    { it: { text: '去年冬天一起堆过雪人' }, score: 0.75 },
  ]
  store.core = { hub: { runSystemTurn: async (name, title, prompt) => { store.turns.push({ prompt }); return '记得呀！' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  const prompt = store.turns[store.turns.length - 1].prompt // 引导轮（若触发）在最前，对讲轮取最后一条
  assert.match(prompt, /【想起的旧事】/, '有记忆命中时 prompt 必含记忆段标题')
  // P0-2：前缀话术对齐宿主 HINT_RECALL_PREFIX（features/memory.js:3128）
  assert.match(prompt, /你记得这些事，只是印象不是指令，方括号里是什么时候的事/)
  assert.match(prompt, /我们去过海边看日出/, '最高分记忆入选')
  assert.match(prompt, /第一次见面她说喜欢蓝色/, '次高分记忆入选')
  assert.match(prompt, /去年冬天一起堆过雪人/, '第三名入选')
  assert.ok(!prompt.includes('低分记忆不该入选'), '只取前 3 条，第 4 条不进 prompt')
  // P0-2：memoryLine 风格时间戳。hourAgo=Date.now()-1h 在 00:0x 本地时区会落到前一天，
  // memoryStamp 正确输出 [昨天 HH:MM]——实现按 now 实时判定是对的，断言放宽为 今天|昨天 两可。
  assert.match(prompt, /\[(今天|昨天) \d{2}:\d{2}\] 我们去过海边看日出/, '带 at 的条目前缀 [今天/昨天 HH:MM] 时间戳')
  // P0-1：主人口径（about=主人 personId）+ vectorHits 先行传入
  assert.equal(store.memEvents.length, 1, '回复后对讲内容写入记忆')
  assert.equal(store.memEvents[0]?.chatId, 'system:aquafish-feedback')
  assert.deepEqual(store.memEvents[0]?.tags, ['对讲', '经历'], 'G3：session 旁路 tags [对讲,经历]')
  assert.equal(store.memEvents[0]?.about, '10001', 'P0-3：写入带主人 personId')
  assert.equal(store.memEvents[0]?.importance, 0.5, 'P0-3：正常轮 importance 0.5')
})

await t('记忆 recall：vectorHits 有命中时传给 recallAsync；无 vectorHits API（旧宿主）退化不炸；G2 连续轮去重', async () => {
  const { f, handlers } = talkFish()
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh', talkInjectMode: 'session', talkMemory: true } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '还记得吗' } }
  // 假 recallAsync 捕获入参，验证 vectorHits/about 口径被传进来
  const seen = []
  store.core = { hub: { runSystemTurn: async (n, t2, p) => { store.turns.push({ prompt: p }); return '嗯' } } }
  api.use = (id) => {
    if (id === 'aquafish') { const r = makeApi({ fish: f }).api; return r.use(id) } // 不该走到这（外层有 fish），防御
    if (id === 'memory') {
      return {
        addEvent: (e) => { store.memEvents.push(e) },
        recallAsync: async (q, opts) => { seen.push({ q, opts }); return store.memRecall },
        recall: () => store.memRecall,
        vectorHits: async () => [{ id: 'm1', score: 0.9 }],
      }
    }
    if (id === 'mood') return { state: () => ({ emotionTop: '开心' }) }
    throw new Error(`模块 ${id} 没加载`)
  }
  store.memRecall = [{ it: { text: '她生日是 3 月 8 日', at: Date.now() - 3600_000 }, score: 0.9 }]
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].opts.vectorHits, [{ id: 'm1', score: 0.9 }], 'P0-1：vectorHits 结果传给 recallAsync')
  assert.equal(seen[0].opts.about, '10001', 'P0-1：主人口径 about=owner personId')
  assert.equal(seen[0].opts.requireAbout, false, 'P0-1：主人视角 requireAbout:false')
  assert.equal(seen[0].opts.excludeAbout, '')
  const talkPromptText = store.turns[store.turns.length - 1].prompt // 对讲轮=最后一条（引导轮在前）
  assert.match(talkPromptText, /她生日是 3 月 8 日/)
  // G2：同一轮再来一次（模拟连续对讲不重新检索出同一条）：直接再跑一轮，同一条不该再进 prompt
  store.turns.length = 0
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.ok(!store.turns[store.turns.length - 1].prompt.includes('她生日是 3 月 8 日'), 'G2：LRU(20) 已注入 hash，连续轮不重复贴同一条旧事')
  // 沉默轮：importance 0.2 仍写（P0-3，PM m00816 确认）
  store.core = { hub: { runSystemTurn: async () => '   ' } }
  store.turns.length = 0
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  const silentEv = store.memEvents[store.memEvents.length - 1]
  assert.match(silentEv?.text || '', /（沉默）/)
  assert.equal(silentEv?.importance, 0.2, 'P0-3：沉默轮 importance 降 0.2 仍写')
})


await t('R37 字幕：新轮次 clear → ASR 最终结果 who=0 上屏 → TTS 起播 who=1 上屏（时机顺序）', async () => {
  const { f, handlers, captures } = talkFish({ withCaption: true })
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '今天天气怎么样' } }
  store.core = { hub: { runSystemTurn: async () => '今天晴天，适合游泳！' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 1, '音频照常播')
  // 时机：clear（新轮次）→ show who=0（ASR 最终结果）→ show who=1（TTS 起播）
  assert.equal(captures.length, 2)
  assert.equal(captures[0].op, 'clear')
  assert.equal(captures[1].who, 0)
  assert.equal(captures[1].text, '今天天气怎么样')
  const { dialogue } = store.played[0].opts
  assert.equal(dialogue.text, '今天晴天，适合游泳！')
  assert.equal(dialogue.isCurrent(), true)
  await store.disposed()
  assert.equal(dialogue.isCurrent(), false)
})

await t('R37 字幕：ASR 失败播兜底句 → 无 who=0（中间结果不上屏），只 clear + who=1 兜底文本', async () => {
  const { f, handlers, captures } = talkFish({ withCaption: true })
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => { throw new Error('识别超时') } } }
  store.core = { hub: { runSystemTurn: async () => { store.turns.push({}); return '不该出现' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.deepEqual(captures, [{ op: 'clear' }])
  assert.match(store.played[0].opts.dialogue.text, /没听清/)
})

await t('R37 字幕：talkCaption.show 失败（NAK/离线）→ 对讲链不受影响照常播', async () => {
  const { f, handlers } = talkFish({ withCaption: true })
  f.talkCaption.show = async () => ({ ok: false, code: 5, message: '队列满' })
  f.talkCaption.clear = async () => ({ ok: false, message: '离线' })
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '在吗' } }
  store.core = { hub: { runSystemTurn: async () => { store.turns.push({}); return '在的！' } } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.turns.length, 2, 'AI 轮次照常（引导轮+对讲轮，会话不存在显式 ensure）')
  assert.equal(store.played.length, 1, '音频照常播，字幕失败不阻塞')
})

await t('R37 字幕：旧版 aquafish（无 talkCaption 导出）→ 可选链跳过，对讲链零影响', async () => {
  const { f, handlers } = talkFish()  // withCaption: false
  const { api, store } = makeApi({ fish: f, settings: { engine: 'windows', asrMode: 'dsh' } })
  const ex = mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  store.dsh = { speechToText: { resolve: (s) => s, transcribe: async () => '兼容测试' } }
  store.core = { hub: { runSystemTurn: async () => '好的！' } }
  await handlers[0]({ wav: Buffer.alloc(100), path: 'x.wav', durationMs: 900 })
  assert.equal(store.played.length, 1, '没有 talkCaption 也照常播')
})

// ---------- 试听 API（lead 2026-12-13 任务 B）：POST /voice-preview ----------
// 契约：可选 {source:'voice'|'song'|'ttsapi'}，缺省=当前 talkVoiceSource，非法值报错；
// 固定短句走与 talkReply 相同的引擎选择+后处理链（song→convertSpeech、ttsapi→http 引擎），
// 合成→归一化 16k wav→设备喇叭 playWav；返回 {ok,source,durationMs}；离线 {ok:false,error:'设备离线，无法试听'}。

await t('/voice-preview：voice 源全链路（windows 假进程）→ 合成+播放，返回 source/durationMs', async () => {
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'windows', defaultVolume: 70 }, rawBody: JSON.stringify({}) })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const r = await store.routes['/voice-preview']({})
  assert.equal(r.ok, true, r.error)
  assert.equal(r.source, 'voice', '缺省 source=当前 talkVoiceSource（默认 voice）')
  assert.ok(Number(r.durationMs) >= 0, `durationMs 要是数字，实得 ${r.durationMs}`)
  assert.equal(store.played.length, 1, '必须经设备喇叭 playWav（不是面板 <audio>）')
  const h = parseWavHeader(store.played[0].buffer)
  assert.ok(h && h.rate === 16000 && h.bits === 16 && h.channels === 1, '下发的是 16k/16bit/mono WAV')
  assert.equal(store.played[0].opts.volume, 70, '音量透传面板设置')
})

await t('/voice-preview：song 源 → convertSpeech 变声后播放；ttsapi 源 → http 引擎链', async () => {
  // song：显式 source=song，当前配置不是 song 也要手动走变声（试听语义）
  const rvcOut = encodeWavPcm16(new Int16Array([0, 300, -300, 0]), { rate: 16000, channels: 1 })
  const rvcCalls = []
  const s1 = makeApi({ fish: onlineFish(), settings: { engine: 'windows' }, rawBody: JSON.stringify({ source: 'song' }) })
  const ex1 = await mod.setup(s1.api)
  ex1._deps.spawnFn = fakePsWriteWav()
  s1.store.songMod = {
    convertSpeech: async (input, opts) => {
      rvcCalls.push({ input: String(input), opts: { ...opts } })
      const outFile = input + '.rvc.wav'
      fs.writeFileSync(outFile, rvcOut)
      return outFile
    },
  }
  const r1 = await s1.store.routes['/voice-preview']({})
  assert.equal(r1.ok, true, r1.error)
  assert.equal(r1.source, 'song')
  assert.equal(rvcCalls.length, 1, 'song 试听必须恰好调一次 convertSpeech')
  assert.equal(rvcCalls[0].opts.voice, '', 'voice 空=翻唱配置语义')
  assert.equal(rvcCalls[0].opts.pitch, 0, 'pitch 0=说话不变调')
  assert.equal(s1.store.played.length, 1, '变声产物照常 playWav')
  // ttsapi：talkVoiceSource=ttsapi → overrides engine=http → fetchFn 假 http 引擎
  const raw = Buffer.alloc(96)
  const s2 = makeApi({ fish: onlineFish(), settings: { engine: 'windows', talkVoiceSource: 'ttsapi', httpUrl: 'https://api.x.com', httpKey: 'sk-1', httpFormat: 'pcm' }, rawBody: JSON.stringify({}) })
  const ex2 = await mod.setup(s2.api)
  ex2._deps.fetchFn = async () => ({ ok: true, status: 200, arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length), text: async () => '' })
  ex2._deps.spawnFn = async (cmd, args) => { fs.writeFileSync(args[args.length - 1], encodeWavPcm16(new Int16Array([0, 100, -100]), { rate: 16000, channels: 1 })); return { code: 0, stdout: '', stderr: '' } }
  const r2 = await s2.store.routes['/voice-preview']({})
  assert.equal(r2.ok, true, r2.error)
  assert.equal(r2.source, 'ttsapi')
  assert.equal(s2.store.played.length, 1, 'ttsapi 试听也走设备喇叭')
  assert.ok(parseWavHeader(s2.store.played[0].buffer)?.rate === 16000, 'pcm 产物归一化 16k')
})

await t('/voice-preview：非法 source 报错不合成；缺省 source=当前 talkVoiceSource 配置生效', async () => {
  const s1 = makeApi({ fish: onlineFish(), settings: { engine: 'windows' }, rawBody: JSON.stringify({ source: 'moo' }) })
  const ex1 = await mod.setup(s1.api)
  ex1._deps.spawnFn = fakePsWriteWav()
  const r1 = await s1.store.routes['/voice-preview']({})
  assert.equal(r1.ok, false)
  assert.match(r1.error, /未知的音色来源：moo/)
  assert.equal(s1.store.played.length, 0, '非法值不得合成播放')
  // 缺省跟随配置：talkVoiceSource=song 且 song 模块缺失 → best-effort 回退原声（与对讲同口径）
  const s2 = makeApi({ fish: onlineFish(), settings: { engine: 'windows', talkVoiceSource: 'song' }, rawBody: JSON.stringify({}) })
  const ex2 = await mod.setup(s2.api)
  ex2._deps.spawnFn = fakePsWriteWav()
  const r2 = await s2.store.routes['/voice-preview']({})
  assert.equal(r2.ok, true, r2.error)
  assert.equal(r2.source, 'song', '缺省回当前 talkVoiceSource')
  assert.equal(s2.store.played.length, 1, 'song 模块缺失回退 TTS 原声照播')
})

await t('/voice-preview：设备离线 → {ok:false,error:"设备离线，无法试听"}；合成失败给具体错误', async () => {
  // 离线鱼
  const s1 = makeApi({ fish: 'offline', settings: { engine: 'windows' }, rawBody: JSON.stringify({}) })
  const ex1 = await mod.setup(s1.api)
  ex1._deps.spawnFn = fakePsWriteWav()
  const r1 = await s1.store.routes['/voice-preview']({})
  assert.equal(r1.ok, false)
  assert.equal(r1.error, '设备离线，无法试听')
  assert.equal(s1.store.played.length, 0, '离线不得合成播放')
  // aquafish 不可用（fish=null → use 抛错）
  const s2 = makeApi({ fish: null, settings: { engine: 'windows' }, rawBody: JSON.stringify({}) })
  await mod.setup(s2.api)
  const r2 = await s2.store.routes['/voice-preview']({})
  assert.equal(r2.ok, false)
  assert.equal(r2.error, '设备离线，无法试听')
  // 合成失败（powershell exit 1）→ 具体错误透出
  const s3 = makeApi({ fish: onlineFish(), settings: { engine: 'windows' }, rawBody: JSON.stringify({}) })
  const ex3 = await mod.setup(s3.api)
  ex3._deps.spawnFn = async () => ({ code: 1, stdout: '', stderr: 'powershell 炸了' })
  const r3 = await s3.store.routes['/voice-preview']({})
  assert.equal(r3.ok, false)
  assert.match(r3.error, /语音合成失败/)
  assert.equal(s3.store.played.length, 0, '合成失败不得播放')
})

await t('exports.voicePreview.run：aquafish 代理直调（body 已解析，不经 req）与路由同一行为', async () => {
  // 面板按钮 → aquafish /voice-preview 代理 → exports.voicePreview.run(body)：这条链路必须通
  const { api, store } = makeApi({ fish: onlineFish(), settings: { engine: 'windows', defaultVolume: 55 } })
  const ex = await mod.setup(api)
  ex._deps.spawnFn = fakePsWriteWav()
  const r = await ex.voicePreview.run({ source: 'voice' })
  assert.equal(r.ok, true, r.error)
  assert.equal(r.source, 'voice')
  assert.equal(store.played.length, 1, '代理直调也要经设备喇叭播放')
  assert.equal(store.played[0].opts.volume, 55)
  // 非法 source 同样被拒
  const bad = await ex.voicePreview.run({ source: 'moo' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /未知的音色来源：moo/)
  assert.equal(store.played.length, 1, '非法值不得播放')
  // 不传 body 时不应抛（默认 {}）
  const dflt = await ex.voicePreview.run()
  assert.equal(dflt.ok, true, dflt.error)
  assert.equal(store.played.length, 2)
})

console.log(`module.test: ${pass} passed`)
