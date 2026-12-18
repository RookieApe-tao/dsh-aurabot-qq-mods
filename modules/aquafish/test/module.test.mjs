// 模块级自检：用 mock api 跑 index.mjs 的 setup()，验证
//   ① 工具注册的第一道（level 过滤）  ② authorise 四道全与  ③ 离线降级话术  ④ 生命周期不抛
// 不需要串口、不需要宿主。跑法：node test/module.test.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import mod from '../index.mjs'
import { encodeFrame, ERR, ERR_TEXT, EVT, u16, concat, CMD, HEADER_LEN, splitDisplayText, utf8ByteLength } from '../lib/protocol.mjs'
import { encodeWav } from '../lib/audio.mjs'
import { capabilitiesOfBoard, BOARD_ID } from '../lib/board.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aquafish-test-'))

/** 最小 defineTool，行为对齐 aurabot src/tools/tools.js（含 try/catch 与 JSON 往返、render 透传）。 */
function defineTool({ name, description, properties = {}, required = [], execute, render }) {
  const parameters = { type: 'object', properties, required, additionalProperties: false }
  return {
    name,
    description,
    parameters,
    render: render || ((_args, value) => [{ type: 'text', text: String(value?.message ?? '✓') }]),
    async execute(args) {
      try {
        const r = await execute(args || {})
        return JSON.parse(JSON.stringify(r ?? { ok: true }))
      } catch (error) {
        return { ok: false, message: String(error?.message || error) }
      }
    },
  }
}

/**
 * mock api。owners：主人 id 集合；senders：turnSendersAllOwner 的行为源；
 * settings：模块设置（默认串口为空 → 离线）。
 */
function makeApi({ settings = {}, owners = new Set(['owner-1']), sendersAllOwner = true, levelFor = null } = {}) {
  // routes：捕获 api.route 注册的面板接口；turns/hubChats：hub.runSystemTurn / hub.sessions 的替身
  const store = { tools: [], rules: [], contexts: [], disposers: [], intervals: [], sends: [], routes: {}, turns: [], hubChats: {}, settings: { ...settings }, extSettings: {}, mocks: {} }
  const api = {
    id: 'aquafish',
    apiVersion: 3,
    version: '0.1.0',
    dir: path.join(tmpRoot, 'module'),
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    config: () => ({}),
    settings: () => ({ ...store.settings }),
    saveSettings: (patch) => { store.settings = { ...store.settings, ...patch }; return { ...store.settings } },
    dataDir: (...parts) => {
      const d = path.join(tmpRoot, 'modules-data', 'aquafish', ...parts)
      return d
    },
    tool: (builder) => { store.tools.push(builder); return () => {} },
    defineTool,
    context: (fn) => { store.contexts.push(fn); return () => {} },
    rule: (fn) => { store.rules.push(fn); return () => {} },
    every: (ms, fn) => { store.intervals.push({ ms, fn }); return () => {} },
    onDispose: (fn) => { store.disposers.push(fn); return () => {} },
    route: (p, fn) => { store.routes[String(p)] = fn; return () => {} },
    use: (name) => (store.mocks && store.mocks[String(name)]) || (store.mocksUseDefault ? store.mocksUseDefault : {}),
    has: () => false,
    isOwner: (uid) => owners.has(String(uid)),
    // 消息目标切换用：宿主路由（ownerChat）、原样文本发送（sendText）与
    // 程序化系统会话（core.hub.runSystemTurn / sessions）的最小替身
    ownerChat: () => 'private:owner-1',
    sendText: (chatId, text) => { store.sends.push({ chatId, text: String(text ?? '') }); return Promise.resolve({ ok: true }) },
    // R42 摄像头：fish_photo 要把 JPEG 登记成宿主图片块（core/img.js 的 imageToolBlock）。
    // 这里给最小替身，记录调用；用例可改写 store.mocks['core/img.js'] 让登记失败（验证降级只给文字）。
    dsh: { __dsh: true },
    lib: (key) => {
      const k = String(key || '')
      if (store.mocks && Object.prototype.hasOwnProperty.call(store.mocks, k)) return store.mocks[k]
      if (k === 'core/img.js') {
        return {
          imageToolBlock: async (_dsh, buf, opts) => {
            store.imageBlocks = store.imageBlocks || []
            store.imageBlocks.push({ bytes: Buffer.isBuffer(buf) ? buf.length : 0, opts })
            return { type: 'image', attachment: `att-${store.imageBlocks.length}`, mime: 'image/jpeg' }
          },
        }
      }
      return {}
    },
    core: {
      // 模拟宿主 core.getConfig（host.js:3637）：模块用它只读其它模块设置（aquafish 反馈目标
      // 从 ext.aquavoice.talkInjectMode 派生）。extSettings 键可在用例里改写。
      getConfig: () => ({ ext: { aquavoice: { ...(store.extSettings || {}) } } }),
      hub: {
        turnSendersAllOwner: () => sendersAllOwner,
        turnSenders: () => ['owner-1'],
        sessions: () => store.hubChats,
        runSystemTurn: async (name, title, prompt, opts) => {
          store.turns.push({ name, title, prompt, opts })
          store.hubChats[`system:${name}`] = { sessionId: `dsh-${name}`, title, mode: '', createdAt: 0 }
          return '专用会话已就绪'
        },
      },
    },
    store,
  }
  return api
}

/** 按 aurabot 的 buildToolsWithOwners 口径取工具列表。 */
function buildTools(api, { level, sessionId = 's1', userId = 'owner-1', platform, kind = 'private' }) {
  const where = { chat: { chatId: 'private:'+userId, kind, userId, platform }, level, sessionId, features: {} }
  const out = []
  for (const b of api.store.tools) {
    const r = typeof b === 'function' ? b(where) : b
    for (const tool of [].concat(r || [])) if (tool?.name) out.push(tool)
  }
  return out
}

console.log('module.test')

const api = makeApi({ settings: { serialPort: '', baudRate: 921600, autoConnect: false } })
const exported = mod.setup(api)
await new Promise((r) => setTimeout(r, 50)) // 让 boot() 的离线降级跑完

// ---------- 元数据与 module.json 一致性 ----------

await t('index.mjs 与 module.json 四项字面一致（id/version/api/platforms）', async () => {
  const raw = await fs.readFile(new URL('../module.json', import.meta.url), 'utf8')
  const mj = JSON.parse(raw)
  assert.equal(mj.id, mod.id)
  assert.equal(mj.version, mod.version)
  assert.equal(mj.api, mod.api)
  assert.deepEqual(mj.platforms, mod.platforms)
  assert.equal(mj.category, 'desktop')
  assert.equal(mj.minPluginVersion, '1.5.0')
  assert.deepEqual(mj.requires, [])
  // network：WsTransport 开 WebSocket；process：ffmpeg/Python ASR/唤醒/PowerShell TTS 子进程；
  // plugin-config：读宿主全局配置（fish-vision）；与 README「会碰哪些东西」清单保持一致
  assert.deepEqual(mj.capabilities, ['filesystem', 'plugin-internals', 'network', 'process', 'plugin-config'])
  assert.deepEqual(mod.platforms, ['*'], '必须显式 *，否则默认只给 qq')
})

await t('id 符合宿主校验规则 ^[a-z][a-z0-9-]{1,39}$ 且与文件夹名一致', async () => {
  assert.match(mod.id, /^[a-z][a-z0-9-]{1,39}$/)
  assert.equal(mod.id, 'aquafish')
})

// ---------- 第一道：level 过滤 ----------

await t('第一道：level=full 注册全部 8 个工具', async () => {
  const tools = buildTools(api, { level: 'full' })
  const names = tools.map((x) => x.name).sort()
  assert.deepEqual(names, [
    'fish_gesture', 'fish_hear', 'fish_look', 'fish_ping', 'fish_record', 'fish_say', 'fish_speak', 'fish_status', 'fish_talk', 'fish_version',
  ])
})

await t('第一道：level=social 且 allowSocialReadOnly=false → 一个工具都不给', async () => {
  assert.equal(buildTools(api, { level: 'social', kind: 'group' }).length, 0)
})

await t('第一道：level=social + allowSocialReadOnly=true → 只给 3 个只读工具', async () => {
  api.store.settings.allowSocialReadOnly = true
  const names = buildTools(api, { level: 'social', kind: 'group' }).map((x) => x.name).sort()
  assert.deepEqual(names, ['fish_ping', 'fish_status', 'fish_version'])
  api.store.settings.allowSocialReadOnly = false
})

await t('第一道：level=none / 空 → 不给工具', async () => {
  assert.equal(buildTools(api, { level: 'none' }).length, 0)
  assert.equal(buildTools(api, { level: '' }).length, 0)
})

// ---------- 第二/三道：execute 内复核（防宿主行为变化） ----------

await t('第二道：turnSendersAllOwner=false（群里有客人）→ 动作被拒，且说明原因', async () => {
  const api2 = makeApi({ settings: { serialPort: '', autoConnect: false }, sendersAllOwner: false })
  mod.setup(api2)
  await new Promise((r) => setTimeout(r, 50))
  const tools = buildTools(api2, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, false)
  assert.match(out.message, /只有主人/)
})

await t('第三道：userId 不是主人 → 拒（即使 level=full）', async () => {
  const tools = buildTools(api, { level: 'full', userId: 'stranger-9' })
  const out = await tools.find((x) => x.name === 'fish_look').execute({ pan: 10 })
  assert.equal(out.ok, false)
  assert.match(out.message, /只有主人/)
})

await t('第三道：userId 为空 → 拒（认不出是谁，按拒绝处理）', async () => {
  const tools = buildTools(api, { level: 'full', userId: '' })
  const out = await tools.find((x) => x.name === 'fish_ping').execute({})
  assert.equal(out.ok, false)
  assert.match(out.message, /认不出是谁/)
})

await t('第三道：sessionId 为空 → turnSendersAllOwner 判不了，拒', async () => {
  const tools = buildTools(api, { level: 'full', sessionId: '' })
  const out = await tools.find((x) => x.name === 'fish_ping').execute({})
  assert.equal(out.ok, false)
  assert.match(out.message, /只有主人/)
})

await t('第四道：ownerIds 填了但用户不在名单里 → 拒', async () => {
  api.store.settings.ownerIds = 'someone-else,another'
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_ping').execute({})
  assert.equal(out.ok, false)
  assert.match(out.message, /白名单/)
  api.store.settings.ownerIds = ''
})

await t('第四道：ownerIds 命中 → 放行（随后走到离线提示，说明过了安全门）', async () => {
  api.store.settings.ownerIds = 'owner-1, other'
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_ping').execute({})
  assert.match(out.message, /没连上/)          // 安全门过了，卡在离线
  api.store.settings.ownerIds = ''
})

// ---------- 离线降级：每个工具都给明确提示、不抛 ----------

await t('离线：需要设备的工具全部返回 ok:false + 可读原因，零抛异常', async () => {
  api.store.settings.serialPort = ''
  const tools = buildTools(api, { level: 'full' })
  const args = {
    fish_ping: {}, fish_version: {}, fish_status: {}, fish_talk: { text: '你好' },
    fish_gesture: { gesture: 'nod' }, fish_look: { pan: 5 }, fish_say: { file: 'x.wav' },
    fish_record: { action: 'start' },   // status 是本地查询，离线也能答，单独测
  }
  for (const tool of tools) {
    const out = await tool.execute(args[tool.name] || {})
    assert.equal(out.ok, false, `${tool.name} 应返回 ok:false`)
    assert.ok(typeof out.message === 'string' && out.message.length > 0, `${tool.name} 必须有 message`)
  }
})

await t('离线：话术里带「为什么」（没配串口）而不是只报错', async () => {
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_ping').execute({})
  assert.match(out.message, /没连上/)
  assert.match(out.message, /没有配置串口|COM/)
})

await t('离线：fish_say 不带参数时列本地 WAV（不碰串口）', async () => {
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_say').execute({})
  assert.equal(out.ok, false)
  assert.match(out.message, /还没有 WAV|可用 WAV/)
})

await t('离线：fish_record status 仍然可用（本地查询，不需要设备）', async () => {
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_record').execute({ action: 'status' })
  assert.equal(out.ok, true)
  assert.match(out.message, /没在录音/)
})

await t('离线：fish_record start 被拒但提示清楚', async () => {
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_record').execute({ action: 'start' })
  assert.equal(out.ok, false)
  assert.match(out.message, /没连上/)
})

await t('参数校验：fish_gesture 未知动作给出可选清单', async () => {
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: '飞行' })
  assert.equal(out.ok, false)
  assert.match(out.message, /没有「飞行」/)
})

await t('参数校验：fish_talk 空文本被拒', async () => {
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_talk').execute({ text: '   ' })
  assert.equal(out.ok, false)
  assert.match(out.message, /要说什么/)
})

// ---------- 设置表单 schema（M11；表单已从 mod.settings 迁入 panel.js 字段表） ----------

/** 守卫同款编译 panel.js 取字段表（每个 schema 测试各自编译一次，保持用例独立）。 */
const panelFields = async () => {
  const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  const stub = () => () => null
  const ui = new Proxy({}, { get: () => stub })
  const Comp = new Function('React', 'h', 'ui', 'call', src)({ useState: (v) => [v, () => {}], useEffect: () => {} }, () => null, ui, async () => ({}))
  return Comp.__fields || []
}

await t('M11：transport 是下拉（select）且三选 ws/serial/tcp，serial 标注暂停开发（表单已迁 panel.js）', async () => {
  const field = (await panelFields()).find((s) => s.key === 'transport')
  assert.ok(field, 'panel.js 字段表必须有 transport 设置项')
  assert.equal(field.type, 'select', '面板 Select 组件按 {value,label} 渲染下拉')
  const values = (field.options || []).map((o) => (typeof o === 'string' ? o : o.value))
  // ws 放首位 + serial 标注暂停开发：STM32 串口轨暂停（2026-12-12 拍板）的视觉降权，功能保留
  assert.deepEqual(values, ['ws', 'serial', 'tcp'])
  // 选项带可读标签（宿主 Select 组件用 { value, label }）
  for (const o of field.options) assert.ok(o.label && o.value, '每个选项都要有 value + label')
  assert.match(field.options.find((o) => o.value === 'tcp').label, /未实现/)
  assert.match(field.options.find((o) => o.value === 'serial').label, /暂停开发/, '串口选项要标注 STM32 轨暂停')
  assert.equal(mod.defaults.transport, 'serial')
})

await t('M11：每个设置项都有 key/label/type，password 项不回显', async () => {
  const fields = await panelFields()
  for (const s of fields) {
    assert.ok(s.key && s.label && s.type, `设置项缺字段：${JSON.stringify(s)}`)
  }
  const token = fields.find((s) => s.key === 'deviceToken')
  assert.ok(token, 'panel.js 字段表必须有 deviceToken')
  assert.equal(token.type, 'password', 'deviceToken 必须是密码框（面板不回显、日志打码）')
})

// ---------- R15/R16：工具注册按固件上报的 caps 走 ----------

await t('R15/R16：caps 有 DISPLAY 位 → 注册 fish_display / fish_expression', async () => {
  const saved = exported.link.board
  const names = (board) => {
    exported.link.board = board
    return buildTools(api, { level: 'full' }).map((x) => x.name)
  }
  try {
    // 24B 新固件：caps 报 DISPLAY（静态表里两板都无屏，这里必须听固件的）
    const withScreen = names({ boardId: 0x01, name: 'STM32F407VET6 DevEBox', track: 'A', link: 'serial',
      caps: 0x0001 | 0x0008, hasDisplay: true, hasServo: true })
    assert.ok(withScreen.includes('fish_display'), 'caps 有 DISPLAY 就必须注册 fish_display')
    assert.ok(withScreen.includes('fish_expression'), 'caps 有 DISPLAY 就必须注册 fish_expression')

    // 同板但 caps 没报 DISPLAY（hasDisplay 也是 false）→ 不注册
    const noScreen = names({ boardId: 0x01, name: 'STM32F407VET6 DevEBox', track: 'A', link: 'serial',
      caps: 0x0008, hasDisplay: false, hasServo: true })
    assert.ok(!noScreen.includes('fish_display'))
    assert.ok(!noScreen.includes('fish_expression'))

    // 旧固件（无 caps）：回落静态判据 hasDisplay === true
    const legacyNoScreen = names({ boardId: 0x01, name: 'STM32F407VET6 DevEBox', track: 'A', link: 'serial',
      caps: null, hasDisplay: false, hasServo: true })
    assert.ok(!legacyNoScreen.includes('fish_display'))
    const legacyScreen = names({ boardId: 0x02, name: 'ESP32-S3-DevKitC-1 N16R8', track: 'B', link: 'ws',
      caps: null, hasDisplay: true, hasServo: true })
    assert.ok(legacyScreen.includes('fish_display'), '旧固件没有 caps 时回落 hasDisplay')
  } finally {
    exported.link.board = saved
  }
})

// ---------- 舵机停用（cam-dev 规格 2026-12-12）：caps 无 CAP_SERVO → servo:false ----------

await t('R15/R16：caps 无 CAP_SERVO 位 → capabilitiesOfBoard 出 servo:false，有则 true', async () => {
  // 固件关掉 CFG_SERVO_ENABLE：caps 0x00F9 → 0x00F1（只剩 SERVO 位被清）
  const noServo = capabilitiesOfBoard(BOARD_ID.ESP32S3, 0x00F1)
  assert.equal(noServo.servo, false, 'caps 没有 SERVO 位时 servo 必须 false')
  assert.equal(noServo.hasServo, false)
  const withServo = capabilitiesOfBoard(BOARD_ID.ESP32S3, 0x00F9)
  assert.equal(withServo.servo, true, 'caps 带 SERVO 位时 servo 必须 true')
  // 老固件没有 caps → 回落静态表，servo 别名也要给（两板静态表都写 hasServo:true）
  assert.equal(capabilitiesOfBoard(BOARD_ID.ESP32S3).servo, true)
  assert.equal(capabilitiesOfBoard(BOARD_ID.STM32F407).servo, true)
  // 未知板型保守 false
  assert.equal(capabilitiesOfBoard(0x7e).servo, false)
})

await t('SV1 ESP32 only exposes manual panel control, never AI motion',async()=>{
  const prev=exported.link.board
  try {
    for(const caps of [0xf1,0xf9]){
      exported.link.board={boardId:2,caps}
      assert.ok(!buildTools(api,{level:'full'}).some(t=>['fish_gesture','fish_look'].includes(t.name)))
    }
    assert.equal((await api.store.routes['/servo-debug']({method:'GET'})).ok,false)
  } finally {exported.link.board=prev}
})

await t('舵机停用：caps 无 CAP_SERVO → fish_gesture/fish_look 描述标注「当前硬件不支持舵机」', async () => {
  const saved = exported.link.board
  try {
    // 固件报告 caps 0x00F1（无 SERVO）→ 描述必须提前告知不可用
    exported.link.board = { boardId: 0x01, name: 'legacy', track: 'A', link: 'serial',
      caps: 0x00F1, hasDisplay: false, hasServo: false, servo: false }
    let tools = buildTools(api, { level: 'full' })
    const gestureDesc = tools.find((x) => x.name === 'fish_gesture').description
    const lookDesc = tools.find((x) => x.name === 'fish_look').description
    assert.match(gestureDesc, /当前硬件不支持舵机/, `fish_gesture 描述要标注，实际：${gestureDesc}`)
    assert.match(gestureDesc, /CAP_SERVO/, '标注里要说明原因（CAP_SERVO 未启用）')
    assert.match(lookDesc, /当前硬件不支持舵机/, `fish_look 描述要标注，实际：${lookDesc}`)
    // 有 SERVO 位 → 描述不许带这个标注（老行为不变）
    exported.link.board = { boardId: 0x01, name: 'legacy', track: 'A', link: 'serial',
      caps: 0x00F9, hasDisplay: false, hasServo: true, servo: true }
    tools = buildTools(api, { level: 'full' })
    assert.ok(!tools.find((x) => x.name === 'fish_gesture').description.includes('当前硬件不支持舵机'),
      '有舵机时描述不该出现「不支持」标注')
    assert.ok(!tools.find((x) => x.name === 'fish_look').description.includes('当前硬件不支持舵机'))
    // 没有板型信息（还没 GET_VERSION）→ 按可用处理，不误标
    exported.link.board = null
    tools = buildTools(api, { level: 'full' })
    assert.ok(!tools.find((x) => x.name === 'fish_gesture').description.includes('当前硬件不支持舵机'),
      '没有板型信息时不能误标不可用')
  } finally { exported.link.board = saved }
})

await t('舵机停用：fish_gesture 收 NAK 0x08 → 文案「舵机已停用（固件未启用 CAP_SERVO）」', async () => {
  const ft = displayTransport({ nak: CMD.MOTION_PLAY, code: ERR.ERR_UNSUPPORTED })
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  exported.link._injectTransport = async () => ft
  await exported.link.disconnect('换传输层')
  await exported.link.connect()
  const saved = exported.link.board
  exported.link.board = { boardId: 0x01, name: 'legacy', track: 'A', link: 'serial',
    caps: 0x00F1, hasDisplay: false, hasServo: false, servo: false }
  try {
    const out = await buildTools(api, { level: 'full' }).find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
    assert.equal(out.ok, false)
    assert.equal(out.code, ERR.ERR_UNSUPPORTED, '要把 0x08 原样带给调用方')
    assert.match(out.message, /舵机已停用（固件未启用 CAP_SERVO）/, `实际：${out.message}`)
    assert.ok(!/动作没发出去/.test(out.message), '0x08 不应再走通用「动作没发出去」文案')
  } finally {
    exported.link.board = saved
    await exported.link.disconnect('用完')
  }
})

await t('舵机停用：fish_look 收 NAK 0x08 → 同文案，且非 0x08 错误保持原文案', async () => {
  // ① 0x08 → 舵机停用文案
  const ft8 = displayTransport({ nak: CMD.SERVO_SET, code: ERR.ERR_UNSUPPORTED })
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  exported.link._injectTransport = async () => ft8
  await exported.link.disconnect('换传输层')
  await exported.link.connect()
  const saved = exported.link.board
  exported.link.board = { boardId: 0x01, name: 'legacy', track: 'A', link: 'serial',
    caps: 0x00F1, hasDisplay: false, hasServo: false, servo: false }
  try {
    const out = await buildTools(api, { level: 'full' }).find((x) => x.name === 'fish_look').execute({ pan: 10 })
    assert.equal(out.ok, false)
    assert.equal(out.code, ERR.ERR_UNSUPPORTED)
    assert.match(out.message, /舵机已停用（固件未启用 CAP_SERVO）/, `实际：${out.message}`)
  } finally {
    exported.link.board = saved
    await exported.link.disconnect('用完')
  }
  // ② 其它错误码（0x05 ERR_BUSY）→ 保持原「转头失败」文案，不能被 0x08 分支吞掉
  const ftBusy = displayTransport({ nak: CMD.SERVO_SET, code: ERR.ERR_BUSY })
  exported.link._injectTransport = async () => ftBusy
  await exported.link.connect()
  try {
    const out = await buildTools(api, { level: 'full' }).find((x) => x.name === 'fish_look').execute({ pan: 10 })
    assert.equal(out.ok, false)
    assert.match(out.message, /转头失败/, `非 0x08 要保持原文案，实际：${out.message}`)
    assert.ok(!/舵机已停用/.test(out.message))
  } finally { await exported.link.disconnect('用完') }
})

// ---------- R24：聊天页文本 fish_display / fish_say 占位 ----------

/**
 * 可按命令 NAK 的假传输层：连接期 PING/GET_VERSION 照常 ACK（identify 出错无妨，测试里手动换板）。
 * nak 指定要 NAK 的命令码，code 指定 NAK 错误码，nakAfter=先成功 ACK 几条再开始 NAK（测中途中止）。
 * frames 记录 {cmd, seq, payload}（帧布局 AA 55 VER CMD SEQ LEN(2LE) PAYLOAD CRC(2)）。
 */
function displayTransport({ nak = null, code = ERR.ERR_UNSUPPORTED, nakAfter = 0 } = {}) {
  const handlers = { data: [], error: [], close: [] }
  const frames = []
  let shown = 0
  const feed = (body) => setTimeout(() => { for (const fn of handlers.data) fn(body) }, 0)
  return {
    path: 'FAKE', baudRate: 921600, label: 'FAKE', frames,
    write(buf) {
      const cmd = buf[3]
      const seq = buf[4]
      const payload = Buffer.from(buf.subarray(7, buf.length - 2))
      frames.push({ cmd, seq, payload })
      let nakked = false
      if (nak != null && cmd === nak) {
        const n = shown++
        nakked = n >= nakAfter
      }
      if (nakked) feed(encodeFrame(0x7f, seq, Buffer.from([code])))
      else feed(encodeFrame(0x7e, seq, Buffer.from([0x00])))
      return Promise.resolve()
    },
    close() { return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError(fn) { handlers.error.push(fn) },
    onClose(fn) { handlers.close.push(fn) },
  }
}

/** 连接假传输层并给板挂 DISPLAY caps（ESP32 0x00F9 同款 bit0），返回注册了 fish_display 的工具表。 */
async function withDisplayTools({ nak = null, code = ERR.ERR_UNSUPPORTED, nakAfter = 0 } = {}) {
  const ft = displayTransport({ nak, code, nakAfter })
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  exported.link._injectTransport = async () => ft
  await exported.link.disconnect('换传输层')
  await exported.link.connect()
  const boardSaved = exported.link.board
  exported.link.board = { boardId: 0x02, name: 'ESP32-S3-DevKitC-1 N16R8', track: 'B', link: 'ws',
    caps: 0x0001 | 0x0008, hasDisplay: true, hasServo: true }
  return { ft, boardSaved, tools: buildTools(api, { level: 'full' }) }
}

const putBoardBack = async (boardSaved) => {
  exported.link.board = boardSaved
  await exported.link.disconnect('用完')
}

await t('R37：exports.talkCaption.show → TEXT_SHOW（who 透传 + UTF-8 载荷）+ NAK 不重传（retries:0 best-effort）', async () => {
  const { ft, boardSaved } = await withDisplayTools({ nak: CMD.TEXT_SHOW, code: ERR.ERR_BUSY })
  try {
    const cap = exported.talkCaption
    assert.ok(cap && typeof cap.show === 'function' && typeof cap.clear === 'function', '必须导出 talkCaption {show, clear}')
    // NAK → 立即失败返回，绝无第二次同 SEQ 重发（对讲字幕不阻塞音频）
    const r = await cap.show('主人说的话', { who: 0 })
    assert.equal(r.ok, false)
    assert.equal(r.code, ERR.ERR_BUSY)
    const show = ft.frames.filter((f) => f.cmd === CMD.TEXT_SHOW)
    assert.equal(show.length, 1, `NAK 后不重发（retries:0），实发 ${show.length} 帧`)
    assert.equal(show[0].payload[0], 0, 'who=0（主人消息）透传')
    assert.equal(show[0].payload.subarray(1).toString('utf8'), '主人说的话')
  } finally { await putBoardBack(boardSaved) }
})

await t('R37：talkCaption.show ACK 正常上屏；空文本跳过；clear 发 TEXT_CLEAR 空载荷', async () => {
  const { ft, boardSaved } = await withDisplayTools()
  try {
    const cap = exported.talkCaption
    const ok = await cap.show('你好呀', { who: 1 })
    assert.equal(ok.ok, true)
    assert.equal(ok.sent, 1)
    const skipped = await cap.show('   ')
    assert.equal(skipped.ok, true, '空文本视为跳过不发作')
    assert.equal(skipped.skipped, true)
    const cl = await cap.clear()
    assert.equal(cl.ok, true)
    const clear = ft.frames.filter((f) => f.cmd === CMD.TEXT_CLEAR)
    assert.equal(clear.length, 1, 'clear 恰好一帧')
    assert.equal(clear[0].payload.length, 0, 'TEXT_CLEAR 空载荷')
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_display 短文本 → 单条 TEXT_SHOW（who=1 + UTF-8，载荷 ≤1024）', async () => {
  const { ft, boardSaved, tools } = await withDisplayTools()
  try {
    const out = await tools.find((x) => x.name === 'fish_display').execute({ text: '你好，鱼' })
    assert.equal(out.ok, true, `应成功：${out.message}`)
    const show = ft.frames.filter((f) => f.cmd === CMD.TEXT_SHOW)
    assert.equal(show.length, 1, '短文本只发一帧')
    assert.equal(show[0].payload[0], 1, 'who=1（AI 回复）')
    assert.equal(show[0].payload.subarray(1).toString('utf8'), '你好，鱼')
    assert.ok(show[0].payload.length <= 1024, '载荷 ≤1024（LEN=1B who+≤1023B 文本）')
    assert.match(out.message, /屏幕聊天页已显示/)
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_display 超长文本 → 按句切多条串行逐条 ACK，拼接还原原文', async () => {
  const { ft, boardSaved, tools } = await withDisplayTools()
  try {
    const src = '甲乙丙丁。'.repeat(300) // 13B×300=3900B，远超单帧
    const out = await tools.find((x) => x.name === 'fish_display').execute({ text: src })
    assert.equal(out.ok, true, `应成功：${out.message}`)
    const show = ft.frames.filter((f) => f.cmd === CMD.TEXT_SHOW)
    const expect = splitDisplayText(src)
    assert.equal(show.length, expect.length, `应切 ${expect.length} 条`)
    const got = show.map((f) => f.payload.subarray(1).toString('utf8'))
    assert.equal(got.join(''), src, '逐条拼回应等于原文')
    for (const f of show) assert.ok(f.payload.length <= 1024, '每帧载荷 ≤1024')
    assert.match(out.message, new RegExp(`切成 ${expect.length} 条`))
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_display NAK 0x08 → 「固件版本过旧」透传', async () => {
  const { boardSaved, tools } = await withDisplayTools({ nak: CMD.TEXT_SHOW, code: ERR.ERR_UNSUPPORTED })
  try {
    const out = await tools.find((x) => x.name === 'fish_display').execute({ text: 'hi' })
    assert.equal(out.ok, false)
    assert.match(out.message, /固件版本过旧/)
    assert.equal(out.code, ERR.ERR_UNSUPPORTED)
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_display NAK 0x05 → 「稍后重试」（队列满）', async () => {
  const { boardSaved, tools } = await withDisplayTools({ nak: CMD.TEXT_SHOW, code: ERR.ERR_BUSY })
  try {
    const out = await tools.find((x) => x.name === 'fish_display').execute({ text: 'hi' })
    assert.equal(out.ok, false)
    assert.match(out.message, /稍后重试/)
    assert.equal(out.code, ERR.ERR_BUSY)
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_display NAK 0x04 → 「内部 bug」提示（参数被固件拒绝）', async () => {
  const { boardSaved, tools } = await withDisplayTools({ nak: CMD.TEXT_SHOW, code: ERR.ERR_PARAM })
  try {
    const out = await tools.find((x) => x.name === 'fish_display').execute({ text: 'hi' })
    assert.equal(out.ok, false)
    assert.match(out.message, /内部 bug/)
    assert.equal(out.code, ERR.ERR_PARAM)
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：多条显示中第 2 条 NAK → 停止并报已显示 1/N（串行不并发灌）', async () => {
  const { ft, boardSaved, tools } = await withDisplayTools({ nak: CMD.TEXT_SHOW, code: ERR.ERR_BUSY, nakAfter: 1 })
  try {
    const src = '第一句。'.repeat(200) // 12B×200=2400B → 至少 2 条
    const out = await tools.find((x) => x.name === 'fish_display').execute({ text: src })
    assert.equal(out.ok, false, '中途 NAK 要停下并报失败')
    const show = ft.frames.filter((f) => f.cmd === CMD.TEXT_SHOW)
    assert.equal(show.length, 2, '发到第 2 条被 NAK 就停，不许把后面的灌完')
    assert.match(out.message, /已显示 1\//)
    assert.equal(out.sent, 1)
    assert.ok(utf8ByteLength(show[0].payload.subarray(1).toString('utf8')) <= 1023)
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_talk 占位改走 TEXT_SHOW；老固件 0x08 → ok:true 占位语义不变', async () => {
  const { ft, boardSaved, tools } = await withDisplayTools({ nak: CMD.TEXT_SHOW, code: ERR.ERR_UNSUPPORTED })
  try {
    const out = await tools.find((x) => x.name === 'fish_talk').execute({ text: '你好呀' })
    assert.equal(out.ok, true, '老固件没有聊天页命令时按占位成功')
    assert.equal(out.placeholder, true)
    assert.match(out.message, /固件还没有聊天页/)
    assert.ok(ft.frames.some((f) => f.cmd === CMD.TEXT_SHOW && f.payload.subarray(1).toString('utf8') === '你好呀'),
      '下发的是 TEXT_SHOW（who=1），不再是旧 DISP_TEXT x/y/size/color 布局')
  } finally { await putBoardBack(boardSaved) }
})

await t('R24：fish_talk ACK 路径 → 提示已投到屏幕聊天页（TTS 未接入）', async () => {
  const { boardSaved, tools } = await withDisplayTools()
  try {
    const out = await tools.find((x) => x.name === 'fish_talk').execute({ text: '游个圈' })
    assert.equal(out.ok, true)
    assert.equal(out.placeholder, true)
    assert.match(out.message, /已投到屏幕聊天页/)
  } finally { await putBoardBack(boardSaved) }
})

// ---------- 返回的编程接口 ----------

await t('setup 返回 status/playWav/playPcm/link/dispose', async () => {
  assert.equal(typeof exported.status, 'function')
  assert.equal(typeof exported.playWav, 'function')
  assert.equal(typeof exported.playPcm, 'function')
  assert.equal(typeof exported.dispose, 'function')
  assert.ok(exported.link)
  const st = exported.status()
  assert.equal(st.state, 'offline')
  assert.ok(Array.isArray(st.events))
})

await t('playWav 离线时抛「没连上」（供 TTS 调用方捕获），不是静默失败', async () => {
  const wav = Buffer.alloc(44)
  wav.write('RIFF', 0, 'ascii'); wav.write('WAVE', 8, 'ascii')
  wav.write('fmt ', 12, 'ascii'); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36, 'ascii')
  await assert.rejects(() => exported.playWav(wav), /没连上/)
})

// ---------- 消息目标切换（动作反馈抄送） ----------

/** 假传输层（与 offline.test.mjs 同款）：mode='ack' 收什么回什么 ACK。 */
function fakeTransport({ mode = 'ack' } = {}) {
  const handlers = { data: [], error: [], close: [] }
  return {
    path: 'FAKE',
    baudRate: 921600,
    label: 'FAKE',
    write(buf) {
      if (mode === 'silent') return Promise.resolve()
      const cmd = buf[3]
      const seq = buf[4]
      const body = mode === 'nak'
        ? encodeFrame(0x7f, seq, Buffer.from([ERR.ERR_UNSUPPORTED]))
        : encodeFrame(0x7e, seq, Buffer.from([0x00]))
      setTimeout(() => { for (const fn of handlers.data) fn(body) }, 0)
      return Promise.resolve()
    },
    close() { return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError(fn) { handlers.error.push(fn) },
    onClose(fn) { handlers.close.push(fn) },
  }
}

await t('反馈设置：面板收敛为单一「对讲目标」（feedbackMode/feedbackChatId 下线，表单已迁 panel.js）', async () => {
  const fields = await panelFields()
  const keys = fields.map((s) => s.key)
  assert.ok(!keys.includes('feedbackMode'), 'panel.js 不应再有 feedbackMode 字段（收敛进对讲目标下拉）')
  assert.ok(!keys.includes('feedbackChatId'), 'panel.js 不应再有 feedbackChatId 字段')
  assert.equal(mod.defaults.feedbackMode, 'current')
  assert.equal(mod.defaults.feedbackChatId, '')
  const srcTalk = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  assert.match(srcTalk, /key: 'talkInjectMode'/)
  assert.match(srcTalk, /key: 'talkVoiceSource'/)
  assert.equal((srcTalk.match(/key: 'httpKey'/g) || []).length, 1)
  assert.equal((srcTalk.match(/key: 'defaultVolume'/g) || []).length, 1)
  assert.ok(!srcTalk.includes("key: 'volume'"))
  assert.match(srcTalk, /对讲音色来源/, 'panel.js 必须有音色来源卡片标题')
  assert.match(srcTalk, /配置 TTS API 音色/, '下拉必须含「配置 TTS API 音色」选项')
  assert.match(srcTalk, /httpUrl/, 'ttsapi 选中时必须露接口地址输入')
})

await t('反馈 tab 聚合：显示配置四项/音色来源/访问安全/播放语音量都在反馈 tab，连接 tab 只留连接类', async () => {
  const fields = await panelFields()
  const tabOf = (key) => (fields.find((f) => f.key === key) || {}).tab
  // ① 播放语音量 + 访问安全 从连接 tab 迁到反馈 tab（语义不变：键名、类型、默认值都不动）
  assert.equal(tabOf('defaultVolume'), 'feedback', '默认音量必须在反馈 tab')
  assert.equal(tabOf('paceRealtime'), 'feedback', '按真实时间节奏播放必须在反馈 tab')
  assert.equal(tabOf('allowSocialReadOnly'), 'feedback', '访问安全必须在反馈 tab')
  assert.equal(tabOf('ownerIds'), 'feedback', '兜底主人 ID 必须随访问安全在反馈 tab')
  // ② 连接类留在连接 tab
  for (const k of ['transport', 'wsUrl', 'deviceId', 'deviceToken', 'autoConnect']) {
    assert.equal(tabOf(k), 'conn', `${k} 应属连接类`)
  }
  // ③ 四项显示配置 + 两个自定义卡片（对讲目标 / 音色来源）由面板源码守卫（非字段表形态）
  const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  const i0 = src.indexOf("tab === 'feedback'")
  const i1 = src.indexOf(': [aboutCard]', i0)
  assert.ok(i0 > 0 && i1 > i0, 'panel.js 必须有一个 feedback tab 的 body 分支')
  const feedbackBlock = src.slice(i0, i1)
  assert.equal(tabOf('talkInjectMode'), 'talk')
  assert.equal(tabOf('talkVoiceSource'), 'talk')
  assert.ok(feedbackBlock.includes('displayCard'), '反馈 tab 必须含显示配置卡片')
  assert.ok(feedbackBlock.includes('animCard'), '反馈 tab 必须含动画素材卡片')
  // 显示配置四项的 Select 都在 displayCard 内（orientation/theme/animMode/fpsGear）
  for (const k of ['orientation', 'theme', 'animMode', 'fpsGear']) {
    assert.ok(src.includes(`dispValue('${k}'`), `显示配置缺 ${k} 下拉`)
  }
})

await t('恢复显示只发单字节 FE；保护旧板、离线和重复请求，ACK 必须严格为 00', async () => {
  const run=api.store.routes['/display-restore']
  const link=exported.link
  const saved={state:link.state,board:link.board,request:link.request}
  const req={method:'POST'}
  let calls=0,reply
  try {
    link.request=async(cmd,p,opts)=>{
      calls++
      assert.equal(cmd,0x06)
      assert.deepEqual([...p],[254])
      assert.equal(opts.retries,0)
      assert.equal(opts.timeoutMs,2000)
      return reply
    }
    link.state='offline'
    assert.equal((await run(req)).ok,false)
    link.state='online'
    link.board={caps:1}
    assert.equal((await run(req)).ok,false)
    link.board={caps:0x30f3}
    assert.equal((await run({method:'GET'})).ok,false)
    assert.equal(calls,0)
    reply={ok:true,payload:Buffer.of(0)}
    const job=run(req)
    assert.equal((await run(req)).ok,false)
    assert.equal((await job).ok,true)
    assert.equal(calls,1)
    reply={ok:false,code:ERR.ERR_LEN}
    assert.match((await run(req)).message,/不支持/)
    reply={ok:true,payload:Buffer.alloc(7)}
    assert.equal((await run(req)).ok,false)
    assert.equal(calls,3)
  } finally {Object.assign(link,saved)}
})

await t('R40 面板：显示配置 NAK 会显示成清晰错误（不假成功、不崩）', async () => {
  // 面板只负责把后端返回的 ok/message 渲染出来；这里守卫「NAK 不能假装成功，且错误要有人话提示」
  const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  // ① NAK 分支：必须 toast 错误并带 'err' 级别（不是静默、不是当成功）
  const s0 = src.indexOf('const saveDisp = async')
  const s1 = src.indexOf('// 动画：播放', s0)
  assert.ok(s0 > 0 && s1 > s0, 'panel.js 必须有 saveDisp（显示配置写设备）')
  const saveDisp = src.slice(s0, s1)
  assert.match(saveDisp, /显示配置保存失败[\s\S]{0,20}'err'\)/, 'saveDisp 的 NAK 分支必须 toast 错误（含「显示配置保存失败」+ err 级别）')
  // ② 失败时把 ok:false 落进 disp，下拉据此禁用（不给假成功状态）
  assert.match(src, /setDisp\(\(v\) => \(\{ \.\.\.\(v \|\| \{\}\), \.\.\.\(r \|\| \{\}\), ok: false \}\)\)/,
    'NAK 必须把 ok:false 写进 disp（下拉禁用，不假成功）')
  // ③ 后端返回的 message 要原样透出给用户（固件未实装时是「设备不支持该命令…」）
  assert.match(src, /r\.message \|\| r\.error/, '错误文案必须透出后端的 message')
  // ④ 异常不崩：catch 里也要有提示
  assert.match(src, /catch \(error\) \{ toast\('显示配置保存失败：'/, '异常路径必须有 toast，不许崩')
})

await t('反馈目标派生：未显式配置（默认 current+空 chatId）跟随 ext.aquavoice.talkInjectMode', async () => {
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'current'      // 默认值=用户没动过 → 派生
  delete api.store.settings.feedbackChatId
  // aquavoice 面板选了「私聊主人对话」→ 反馈也走主人私聊（ownerChat 路由）
  api.store.settings.talkInjectMode = 'owner-private'
  await exported.link.connect()
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, true)
  assert.equal(api.store.sends.length, 1)
  assert.equal(api.store.sends[0].chatId, 'private:owner-1')
  // aquavoice 面板选了「专用对话」→ 反馈改投既有「QQ 主人硬件私聊」会话（system:aquafish-feedback，沿用不新建）
  api.store.sends.length = 0
  api.store.turns.length = 0
  api.store.settings.talkInjectMode = 'session'
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  await exported.feedback.busy()
  assert.equal(api.store.sends.length, 0)
  assert.equal(api.store.turns.length, 1)
  assert.equal(api.store.turns[0].name, 'aquafish-feedback', '专用模式下反馈必须投既有的 system:aquafish-feedback')
  assert.equal(api.store.turns[0].title, 'QQ 主人硬件私聊')
  assert.match(api.store.turns[0].prompt, /【机器鱼硬件反馈】/)
  // 没有 core（旧宿主/纯测试环境）：talkTargetMode 回落 'session'，且 session 分支没有 hub 可投 →
  // 静默跳过反馈，动作结果不受影响（不炸、不报错）
  api.store.turns.length = 0
  const savedCore = api.core
  api.core = { ...api.core, getConfig: undefined }
  const out3 = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  await exported.feedback.busy()
  if (out3.ok !== true) console.log('DBG out3', JSON.stringify(out3))
  assert.equal(out3.ok, true, '无 core 时动作本身不受影响')
  assert.equal(api.store.turns.length, 1, 'getConfig 缺失时回落专用对话，反馈照投')
  assert.equal(api.store.turns[0].name, 'aquafish-feedback')
  api.core = savedCore
})

await t('反馈目标派生：用户显式设过 feedbackMode（≠current）保持旧值不崩不损', async () => {
  api.store.sends.length = 0
  api.store.turns.length = 0
  api.store.settings.feedbackMode = 'owner'        // 显式设过：即使 aquavoice 说专用也不改写
  api.store.settings.talkInjectMode = 'session'
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, true)
  assert.equal(api.store.sends.length, 1, '显式 owner 配置仍走主人私聊')
  assert.equal(api.store.turns.length, 0)
  api.store.settings.feedbackMode = 'current'      // 还原默认，别污染后续用例
})

await t('反馈：默认 current 模式，动作成功也不抄送（保持原行为）', async () => {
  api.store.sends.length = 0
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  exported.link._injectTransport = async () => fakeTransport()
  await exported.link.connect()
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, true, '假传输层下动作应成功（不然测不到抄送路径）')
  assert.equal(api.store.sends.length, 0)
})

await t('反馈：owner 模式，动作成功抄送到主人私聊（ownerChat 路由）', async () => {
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'owner'
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, true)
  assert.equal(api.store.sends.length, 1)
  assert.equal(api.store.sends[0].chatId, 'private:owner-1')
  assert.match(api.store.sends[0].text, /^\[机器鱼\] /)
  assert.match(api.store.sends[0].text, /鱼/)
})

await t('反馈：chat 模式，抄送到 feedbackChatId；没填 chatId 则静默跳过不抛', async () => {
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'chat'
  const tools = buildTools(api, { level: 'full' })
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(api.store.sends.length, 0, '没填目标 chatId 时不应发送')
  api.store.settings.feedbackChatId = 'group:8899'
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(api.store.sends.length, 1)
  assert.equal(api.store.sends[0].chatId, 'group:8899')
  delete api.store.settings.feedbackChatId
})

await t('反馈：动作失败（离线）不抄送——失败原因由模型在调用会话里解释', async () => {
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'owner'
  api.store.settings.serialPort = ''          // 回到离线
  await exported.link.disconnect('测试切离线')
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, false)
  assert.equal(api.store.sends.length, 0)
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.connect()
})

await t('反馈：只读工具（fish_ping）成功也不抄送，infoOnly 返回（列 WAV/录音状态）不抄送', async () => {
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'owner'
  const tools = buildTools(api, { level: 'full' })
  await tools.find((x) => x.name === 'fish_ping').execute({})
  assert.equal(api.store.sends.length, 0, '查询类不抄送')
  await tools.find((x) => x.name === 'fish_say').execute({})           // 列 WAV（infoOnly）
  assert.equal(api.store.sends.length, 0)
  await tools.find((x) => x.name === 'fish_record').execute({ action: 'status' }) // 状态查询（infoOnly）
  assert.equal(api.store.sends.length, 0)
})

await t('反馈：ownerChat 不可用 / sendText 抛错，动作返回不受影响', async () => {
  api.store.sends.length = 0
  const tools = buildTools(api, { level: 'full' })
  const savedOwnerChat = api.ownerChat
  const savedSendText = api.sendText
  api.ownerChat = () => { throw new Error('ownerRoute blocked') }
  const out1 = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out1.ok, true, 'ownerChat 抛错不能连累动作结果')
  api.ownerChat = savedOwnerChat
  api.sendText = () => Promise.reject(new Error('gateway down'))
  const out2 = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out2.ok, true, '发送失败不能连累动作结果')
  api.sendText = savedSendText
})

await t('反馈：被安全门拒绝的动作（非主人）不抄送', async () => {
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'owner'
  const tools = buildTools(api, { level: 'full', userId: 'stranger-9' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, false)
  assert.equal(api.store.sends.length, 0)
})

// ---------- 专用会话（session 模式：只建 DSH 会话，不造 QQ 对话） ----------

await t('专用会话：ensureSession 幂等创建（首轮引导，二轮直接复用不再开轮次）', async () => {
  api.store.turns.length = 0
  for (const k of Object.keys(api.store.hubChats)) delete api.store.hubChats[k]
  const r1 = await exported.feedback.ensureSession()
  assert.equal(r1.ok, true)
  assert.equal(r1.created, true)
  assert.equal(r1.chatId, 'system:aquafish-feedback')
  assert.equal(r1.title, 'QQ 主人硬件私聊')
  await exported.feedback.busy()
  assert.equal(api.store.turns.length, 1)
  assert.equal(api.store.turns[0].name, 'aquafish-feedback')
  assert.equal(api.store.turns[0].title, 'QQ 主人硬件私聊')
  assert.match(api.store.turns[0].prompt, /专用会话/)
  assert.equal(api.store.turns[0].opts.noTools, true)
  assert.equal(api.store.turns[0].opts.titleMode, 'full')
  assert.equal(api.store.hubChats['system:aquafish-feedback'].title, 'QQ 主人硬件私聊')
  const r2 = await exported.feedback.ensureSession()
  assert.equal(r2.ok, true)
  assert.equal(r2.created, false)
  assert.equal(api.store.turns.length, 1, '已存在时不应再开轮次')
})

await t('专用会话：session 模式，动作成功逐条记入专用会话（不进 QQ）', async () => {
  api.store.turns.length = 0
  api.store.sends.length = 0
  // 显式 ensure（裁定 2026-12-13 用户明示授权）：清空 hubChats 模拟会话不存在 →
  // 首次反馈先开引导轮创建（turns[0]），再投反馈（turns[1]），创建后 log 回显。
  for (const k of Object.keys(api.store.hubChats)) delete api.store.hubChats[k]
  api.store.settings.feedbackMode = 'session'
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out.ok, true)
  assert.equal(api.store.sends.length, 0, '专用会话模式不发 QQ')
  await exported.feedback.busy()
  assert.equal(api.store.turns.length, 2, '会话不存在 → 引导轮（显式 ensure）+ 反馈轮恰好两轮')
  assert.match(api.store.turns[0].prompt, /专用会话已就绪/, '引导轮 prompt（显式 ensure）')
  assert.equal(api.store.turns[1].name, 'aquafish-feedback')
  assert.match(api.store.turns[1].prompt, /【机器鱼硬件反馈】/)
  assert.match(api.store.turns[1].prompt, /点头|成功|鱼/, '反馈内容要进提示词')
  assert.equal(api.store.turns[1].opts.noTools, true)
  // 二次反馈：会话已存在（上面 ensure 建过）→ 只投反馈不开引导轮（幂等）
  api.store.turns.length = 0
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  await exported.feedback.busy()
  assert.equal(api.store.turns.length, 1, '会话已存在 → 恰好一条反馈轮，无引导轮')
  assert.match(api.store.turns[0].prompt, /【机器鱼硬件反馈】/)
})

await t('专用会话：infoOnly 与失败动作不开轮次', async () => {
  api.store.turns.length = 0
  const tools = buildTools(api, { level: 'full' })
  await tools.find((x) => x.name === 'fish_say').execute({})                       // 列 WAV（infoOnly）
  await tools.find((x) => x.name === 'fish_record').execute({ action: 'status' })  // 状态查询（infoOnly）
  await exported.feedback.busy()
  assert.equal(api.store.turns.length, 0)
  api.store.settings.serialPort = ''
  await exported.link.disconnect('测试切离线')
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })   // 失败
  await exported.feedback.busy()
  assert.equal(api.store.turns.length, 0)
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.connect()
})

await t('专用会话：busy（上一轮还没结束）自动重试一次后成功', async () => {
  api.store.turns.length = 0
  const saved = api.core.hub.runSystemTurn
  let calls = 0
  api.core.hub.runSystemTurn = async (...a) => {
    calls++
    if (calls === 1) throw new Error('这个后台会话的上一轮还没结束')
    return saved(...a)
  }
  const savedRetry = exported.feedback.retryMs
  exported.feedback.retryMs = 10
  try {
    const tools = buildTools(api, { level: 'full' })
    const out = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
    assert.equal(out.ok, true, '重试路径不能连累动作结果')
    await exported.feedback.busy()
    assert.equal(api.store.turns.length, 1, '重试成功后仍只落一条记录')
    assert.equal(calls, 2)
  } finally {
    exported.feedback.retryMs = savedRetry
    api.core.hub.runSystemTurn = saved
  }
})

await t('专用会话：连续两条反馈串行落会话（queue 保序）', async () => {
  api.store.turns.length = 0
  const tools = buildTools(api, { level: 'full' })
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  await tools.find((x) => x.name === 'fish_talk').execute({ text: '你好' })
  await exported.feedback.busy()
  assert.equal(api.store.turns.length, 2)
  assert.ok(api.store.turns[0].prompt.includes('点头') || api.store.turns[0].prompt.length > 0)
  assert.ok(api.store.turns[1].prompt.length > 0)
})

await t('专用会话：runSystemTurn 抛错 / 不可用都不连累动作结果', async () => {
  api.store.turns.length = 0
  const saved = api.core.hub.runSystemTurn
  api.core.hub.runSystemTurn = () => Promise.reject(new Error('中枢炸了'))
  const tools = buildTools(api, { level: 'full' })
  const out1 = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out1.ok, true)
  await exported.feedback.busy()
  api.core.hub.runSystemTurn = undefined
  const out2 = await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  assert.equal(out2.ok, true)
  api.core.hub.runSystemTurn = saved
})

await t('专用会话：chat 模式填 system:* chatId 不发也不开轮次（不是 QQ 目标）', async () => {
  api.store.turns.length = 0
  api.store.sends.length = 0
  api.store.settings.feedbackMode = 'chat'
  api.store.settings.feedbackChatId = 'system:aquafish-feedback'
  const tools = buildTools(api, { level: 'full' })
  await tools.find((x) => x.name === 'fish_gesture').execute({ gesture: 'nod' })
  await exported.feedback.busy()
  assert.equal(api.store.sends.length, 0)
  assert.equal(api.store.turns.length, 0)
  delete api.store.settings.feedbackChatId
  api.store.settings.feedbackMode = 'session'
})

await t('面板路由：/feedback/ensure-session 幂等；/sessions 与 /info 带 feedbackSession', async () => {
  api.store.turns.length = 0
  for (const k of Object.keys(api.store.hubChats)) delete api.store.hubChats[k]
  const ensure = api.store.routes['/feedback/ensure-session']
  assert.equal(typeof ensure, 'function', '必须注册 /feedback/ensure-session 面板路由')
  const r1 = await ensure({})
  assert.equal(r1.ok, true)
  assert.equal(r1.created, true)
  const r2 = await ensure({})
  assert.equal(r2.ok, true)
  assert.equal(r2.created, false)
  const sessions = await api.store.routes['/sessions']()
  assert.equal(sessions.ok, true)
  // 显式 feedbackMode='session'（上一用例还原值）→ feedbackSession 报告既有「QQ 主人硬件私聊」会话
  // （专用对话已改为 system:aquafish-feedback，沿用不新建；旧 system:aquavoice-talk 已退役）
  assert.deepEqual(sessions.feedbackSession, { chatId: 'system:aquafish-feedback', sessionId: 'dsh-aquafish-feedback', title: 'QQ 主人硬件私聊' })
  const info = await api.store.routes['/info']()
  assert.equal(info.ok, true)
  assert.deepEqual(info.feedbackSession, sessions.feedbackSession)
})

await t('对讲目标使用本模块设置，非法模式不会落盘', async () => {
  const route = api.store.routes['/talk-target']
  assert.equal(typeof route, 'function')
  const before = api.store.settings.talkInjectMode
  assert.equal((await route({ body: { mode: 'owner-private' } })).mode, 'owner-private')
  assert.equal(api.store.settings.talkInjectMode, 'owner-private')
  assert.equal((await route({ body: { mode: 'invalid' } })).ok, false)
  assert.equal((await route({})).mode, 'owner-private')
  api.store.settings.talkInjectMode = before
})

await t('对讲音色保存到唯一设置，不回显密钥', async () => {
  const route = api.store.routes['/voice-source']
  assert.equal((await route({body:{source:'song'}})).source, 'song')
  assert.equal((await route({body:{source:'invalid'}})).ok, false)
  assert.equal((await route({})).source, 'song')
  assert.ok(!('httpKey' in await route({})))
})

await t('鱼端试听、浏览器试听、识别与合成能力已集成', async () => {
  for (const p of ['/voice-preview','/preview','/asr/test','/windows-voices','/status']) assert.equal(typeof api.store.routes[p], 'function')
  assert.equal(typeof exported.speak, 'function')
  assert.equal(typeof exported.toWav, 'function')
  assert.equal(typeof exported.voice.voicePreview.run, 'function')
})

// ---------- panel.js 宿主编译守卫 ----------
await t('panel.js 用宿主同款 new Function(React,h,ui,call) 编译并返回函数组件（含 tab 结构守卫）', async () => {
  const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  const stub = () => () => null
  const ui = new Proxy({ Card: stub, Btn: stub, Switch: stub, Row: stub, Empty: stub, Select: stub, Seg: stub, Range: stub }, {
    get: (o, k) => (k in o ? o[k] : stub),   // 缺的 ui 控件一律给无害 stub，保证编译期不因控件名单漂移而挂
  })
  const React = { useState: (v) => [v, () => {}], useEffect: () => {} }
  const Comp = new Function('React', 'h', 'ui', 'call', src)(React, () => null, ui, async () => ({}))
  assert.equal(typeof Comp, 'function', 'panel.js 必须 return 一个函数组件（宿主 ExtPanel 依赖）')

  // tab 结构守卫：面板 settings 已置空、字段表单迁入 panel.js —— 这里把住两道关。
  // ① tab 表：至少 连接/反馈/关于，id 不重复
  const tabs = Comp.__tabs
  assert.equal(tabs.find(x=>x.value==='servo')?.label,'舵机')
  const panelSource = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  assert.equal(panelSource.split('h(ServoPanel)').length,2)
  assert.ok(panelSource.includes("tab === 'servo' ? h(ServoPanel)"))
  assert.ok(Array.isArray(tabs) && tabs.length >= 3, 'panel.js 必须导出 __tabs（至少 3 个 tab）')
  assert.equal(new Set(tabs.map((x) => x.value)).size, tabs.length, 'tab value 不得重复')
  // ② 字段表：类型合法、select 必带 options、tab 归属有效
  const fields = Comp.__fields
  assert.ok(Array.isArray(fields) && fields.length >= 12, 'panel.js 必须导出 __fields（原宿主表单全量迁入）')
  const seen = new Map()
  for (const f of fields) {
    assert.ok(tabs.some((x) => x.value === f.tab), `字段 ${f.key} 的 tab=${f.tab} 不在 tab 表里`)
    assert.ok(['text', 'password', 'number', 'switch', 'select'].includes(f.type), `字段 ${f.key} 类型非法：${f.type}`)
    if (f.type === 'select') assert.ok(Array.isArray(f.options) && f.options.length > 0, `select 字段 ${f.key} 必须带 options`)
    seen.set(f.key, (seen.get(f.key) || 0) + 1)
  }
  // ③ DEFAULTS 的每个键恰好被一个字段接管（index.mjs 加了字段忘了搬进 panel.js，这里立刻红）。
  //    例外：feedbackMode/feedbackChatId 已下线（收敛进单一「对讲目标」下拉，ext.aquavoice.talkInjectMode
  //    为单一设置源）——DEFAULTS 保留两键只为旧配置合并兼容，面板不再展示。
  const retiredKeys = new Set(['feedbackMode', 'feedbackChatId'])
  for (const key of Object.keys(mod.defaults)) {
    if (retiredKeys.has(key)) {
      assert.ok(!seen.has(key), `DEFAULTS.${key} 已下线，panel.js 不应再有对应字段`)
      continue
    }
    assert.equal(seen.get(key), 1, `DEFAULTS.${key} 必须在 panel.js 字段表里恰好出现一次（现在 ${seen.get(key) || 0} 次）`)
  }
  // ④ 除「关于」（纯展示）外每个 tab 至少有一个字段。
  //    例外：「反馈」tab 的表单字段已收敛为 talkTargetCard 自定义卡片（对讲目标下拉，非字段表形态），
  //    其存在性由「面板收敛」守卫的 talkTargetApi/createSession 断言兜底。
  for (const x of tabs.filter((x) => !['about','feedback','servo'].includes(x.value))) {
    assert.ok(fields.some((f) => f.tab === x.value), `tab「${x.label}」没有任何字段`)
  }
})

await t('R62 面板：待机策略文案去歧义 / 回填勾选 / 失败保留草稿 / 上机标识', async () => {
  const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
  assert.match(src, /'设备全部轮播（自动）'/)
  assert.doesNotMatch(src, /固件默认（内置循环）|默认=设备内置循环/)
  assert.match(src, /Number\(idleMode\) === 0 \? \[\] : idleSelected/)
  assert.match(src, /idleConfig\.mode === 0 \? animDeviceIds :/)
  assert.match(src, /'顺序轮播（所选段）'/)
  assert.match(src, /'随机轮播（所选段）'/)
  assert.doesNotMatch(src, /默认随机\/固件策略/, '旧歧义文案必须移除')
  // 初始化与保存成功都用设备回执 r.ids 回填勾选（'anim-'+id）
  assert.match(src, /setIdleSelected\(\(r\.ids \|\| \[\]\)\.map\(\(id\) => `anim-\$\{String\(id\)\.padStart\(3, '0'\)\}`\)\)/, '必须用 r.ids 回填勾选')
  // 写入失败不得用回执覆盖面板状态（mode 草稿保留）
  assert.match(src, /if \(r && r\.ok\) \{\s*\n\s*\/\/ R62[\s\S]*?setIdleConfig\(r\)/, '只有 r.ok 才更新 idleConfig')
  assert.match(src, /else \{\s*\n\s*\/\/ 写入失败[\s\S]*?setAnimMsg\(\{ ok: false, text: \(r && \(r\.message \|\| r\.error\)\)/, '失败时只显示错误、保留用户草稿')
  // 候选段上机状态：拉 /anim/query 并显示已上机/未上机
  assert.match(src, /call\('\/anim\/query'\)/, '面板初始化必须拉 /anim/query')
  assert.match(src, /已上机/, '候选必须显示「已上机」标识')
  assert.match(src, /未上机/, '候选必须显示「未上机」标识')
  // 状态行仍读设备回读值 idleConfig.mode/n，不读草稿 idleMode
  assert.match(src, /\[idleConfig\.mode\]/, '状态行必须反映设备真实回读值')
})

// ---------- exports.record 录音桥（给 aquavoice ASR 对讲用；只读封装，协议层零改动） ----------

await t('录音桥：start→再 start 并发防护（busy:true）→喂 0xA5→stop 返回 WAV buffer+时长', async () => {
  api.store.settings.serialPort = 'COM5'
  // 前面的测试把链路留在 ONLINE——connect() 会早退「已经连上了」，必须先断开再换注入传输层
  await exported.link.disconnect('录音桥测试换传输层')
  const ft = fakeTransport()
  const feeders = []
  const origOnData = ft.onData.bind(ft)
  ft.onData = (fn) => { feeders.push(fn); return origOnData(fn) }
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const s1 = await exported.record.start(500)
  assert.equal(s1.ok, true, `首次 start 应成功：${s1.message}`)
  assert.match(s1.message, /开始录音，最多 500 ms/)

  const s2 = await exported.record.start(500)
  assert.equal(s2.ok, false, '并发再调 start 必须失败（busy），不能悄悄开第二条录音')
  assert.equal(s2.busy, true, 'busy 语义：调用方按 busy 标记分支')
  assert.match(s2.message, /正在录音中/)

  // 喂 8×400 字节 PCM16@16k = 100 ms 音频，seq 连续。0xA5 载荷 = u16 seq + u16 len + PCM，
  // len 必须 ∈ [1,512] 且等于帧载荷 LEN-4（audio.mjs §5.4 / §5.1 分片 ≤512B），不符整帧丢弃。
  const chunk = Buffer.alloc(400, 0x11)
  assert.equal(feeders.length, 1, '注入传输层必须被 connect 订阅（否则喂不进帧）')
  for (let i = 1; i <= 8; i++) for (const fn of feeders) fn(encodeFrame(EVT.AUDIO_REC_DATA, i, concat(u16(i), u16(chunk.length), chunk)))

  const st = exported.record.state()
  assert.equal(st.recording, true, '喂帧后仍在录音')
  assert.equal(st.bytes, 3200, `喂入 3200 B 必须进录音缓冲，实得 ${st.bytes}`)

  const sp = await exported.record.stop()
  assert.equal(sp.ok, true, `stop 应成功：${sp.message}`)
  assert.ok(sp.record, '有数据时 stop 必须带 record')
  assert.ok(Buffer.isBuffer(sp.record.wav), 'record.wav 必须是 WAV Buffer（ASR 侧直接用，不用再读盘）')
  assert.equal(sp.record.wav.slice(0, 4).toString('ascii'), 'RIFF', 'wav 以 RIFF 开头')
  assert.equal(sp.record.durationMs, 100, `3200B@16k/16bit/mono = 100ms，实得 ${sp.record.durationMs}`)
  assert.match(sp.record.path, /rec/, 'record.path 指向录音目录里的文件')
})

await t('录音桥：刚 stop 完再 stop（在线、没在录）返回 ok（record:null），工具侧话术不变', async () => {
  const sp = await exported.record.stop()
  assert.equal(sp.ok, true, `在线空 stop 应 ok：${sp.message}`)
  assert.equal(sp.record, null)
  assert.match(sp.message, /停止录音（没收到数据）/)
  const tools = buildTools(api, { level: 'full' })
  const out = await tools.find((x) => x.name === 'fish_record').execute({ action: 'stop' })
  assert.equal(out.ok, true, '工具侧 stop 空录音也返回 ok（话术保持「停止录音（没收到数据）」）')
  assert.match(out.message, /停止录音（没收到数据）/)
})

// ---------- 按键对讲（0xA5 自动起录 → voiceNote）：对讲闭环第一步 ----------
// 口径：EVT.BUTTON press 只是标记（宽松忽略未知 action），真正起录点是 0xA5 首片（rec 不存在时）；
// 工具录音 source='tool' 只回给 AI，按键录音 source='button' 空闲收尾后经 onVoiceNote 通知 aquavoice。

const idleWait = () => new Promise((r) => setTimeout(r, 1800)) // Recorder idleMs=1500，留 300ms 余量
// 轮询等待（正向断言专用）：收尾 = 空闲 1500ms 触发 finish() → 落盘 → onSaved → onVoiceNote，
// 这几步都排在事件循环上，机器负载高时可能超过固定 1800ms（实测 flaky）。正向断言改成等条件成立，
// 上限 5000ms；反向断言（「不该发生」）仍用 idleWait 固定等，避免过早判通过。
const waitFor = async (cond, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return cond()
}

await t('按键对讲：EVT.BUTTON press/long_press 不报错，0xA5 分片自动起录 → 空闲 1.5s 收尾 → onVoiceNote 通知', async () => {
  const notes = []
  const off = exported.record.onVoiceNote((n) => notes.push(n))
  const ft = fakeTransport()
  const feeders = []
  const origOnData = ft.onData.bind(ft)
  ft.onData = (fn) => { feeders.push(fn); return origOnData(fn) }
  const origInject = exported.link._injectTransport
  exported.link._injectTransport = async () => ft
  try {
    await exported.link.disconnect('按键对讲测试换传输层')
    await exported.link.connect()
    // 未知 action（2=long_press，P1 不发）宽松忽略：只记录不报错
    for (const fn of feeders) fn(encodeFrame(EVT.BUTTON, 1, Buffer.from([0x02, 0x02])))
    const chunk = Buffer.alloc(400, 0x11) // 400B = 12.5ms，32 片 = 400ms ≥ 最短门槛 300ms
    for (let i = 1; i <= 32; i++) for (const fn of feeders) fn(encodeFrame(EVT.AUDIO_REC_DATA, i, concat(u16(i), u16(chunk.length), chunk)))
    assert.equal(exported.record.state().recording, true, '按键首片 0xA5 自动起录')
    await waitFor(() => notes.length === 1)   // 正向断言：等条件成立（上限 5s），不再是固定 1800ms
    assert.equal(notes.length, 1, `空闲收尾后恰好一条 voiceNote，实得 ${notes.length}`)
    assert.equal(notes[0].durationMs, 400, `12800B@16k/16bit/mono = 400ms，实得 ${notes[0].durationMs}`)
    assert.equal(notes[0].wav.slice(0, 4).toString('ascii'), 'RIFF', 'voiceNote.wav 必须是 WAV Buffer')
    assert.match(notes[0].path, /rec/, 'voiceNote.path 指向录音目录里的文件')
    assert.equal(exported.record.state().recording, false, '收尾后 rec 清空（下次按键能重新起录）')
  } finally {
    off()
    await exported.link.disconnect('按键对讲测试收尾')
    exported.link._injectTransport = origInject
  }
})

await t('PTT press separates fast turns, keeps the release tail, and ignores an identical press event', async () => {
  const firstApi = makeApi({ settings: { serialPort: 'VIRTUAL-AQUAFISH', autoConnect: false } })
  const fish = mod.setup(firstApi)
  const fake = fakeTransport()
  fish.link._injectTransport = async () => fake
  await fish.link.connect()
  const notes = []
  fish.record.onVoiceNote((note) => notes.push(note))
  const button = (seq, action) => fish.link._onData(encodeFrame(EVT.BUTTON, seq, Buffer.from([2, action])))
  const audio = (seq) => fish.link._onData(encodeFrame(EVT.AUDIO_REC_DATA, seq,
    concat(u16(seq), u16(400), Buffer.alloc(400, 0x11))))
  try {
    button(1, 0)
    button(1, 0)
    for (let i = 0; i < 24; i++) audio(i)
    button(2, 1)
    audio(24)
    assert.equal(notes.length, 0, 'release is before the final audio packet')
    button(3, 0)
    for (let i = 0; i < 32; i++) audio(i)
    button(4, 1)
    assert.ok(await waitFor(() => notes.length === 2))
    assert.equal(notes[0].bytes, 25 * 400)
    assert.equal(notes[1].bytes, 32 * 400)
    assert.equal(notes[0].generation + 1, notes[1].generation)
  } finally { await fish.dispose() }
})

await t('two fast A5 captures with lost button events split on the confirmed seq restart', async () => {
  const fixture = makeApi({ settings: { serialPort: 'VIRTUAL-AQUAFISH', autoConnect: false } })
  const fish = mod.setup(fixture)
  const fake = fakeTransport()
  fish.link._injectTransport = async () => fake
  await fish.link.connect()
  const notes = []
  fish.record.onVoiceNote((note) => notes.push(note))
  try {
    for (const fill of [2, 3]) {
      for (let i = 0; i < 32; i++) fish.link._onData(encodeFrame(EVT.AUDIO_REC_DATA, i,
        concat(u16(i), u16(400), Buffer.alloc(400, fill))))
    }
    assert.ok(await waitFor(() => notes.length === 2))
    assert.deepEqual(notes.map((note) => [note.bytes, note.wav[44], note.wav.at(-1)]), [[12800, 2, 2], [12800, 3, 3]])
  } finally { await fish.dispose() }
})

await t('tool recorder idle timeout cannot absorb the next button capture', async () => {
  const firstApi = makeApi({ settings: { serialPort: 'VIRTUAL-AQUAFISH', autoConnect: false } })
  const fish = mod.setup(firstApi)
  const fake = fakeTransport()
  fish.link._injectTransport = async () => fake
  await fish.link.connect()
  try {
    assert.equal((await fish.record.start(500)).ok, true)
    const audio = (seq) => fish.link._onData(encodeFrame(EVT.AUDIO_REC_DATA, seq,
      concat(u16(seq), u16(400), Buffer.alloc(400, 0x11))))
    audio(0)
    assert.ok(await waitFor(() => !fish.record.state().recording))
    const notes = []
    fish.record.onVoiceNote((note) => notes.push(note))
    fish.link._onData(encodeFrame(EVT.BUTTON, 1, Buffer.from([2, 0])))
    for (let i = 0; i < 32; i++) audio(i)
    fish.link._onData(encodeFrame(EVT.BUTTON, 2, Buffer.from([2, 1])))
    const prior = await fish.record.stop()
    assert.equal(prior.record.bytes, 400)
    assert.equal(fish.record.state().recording, true)
    assert.ok(await waitFor(() => notes.length === 1))
    assert.equal(notes[0].bytes, 32 * 400)
  } finally { await fish.dispose() }
})

await t('按键对讲：解绑后不再通知；工具录音（source=tool）收尾不触发 voiceNote', async () => {
  const notes = []
  const off = exported.record.onVoiceNote((n) => notes.push(n))
  off() // 立刻解绑
  const ft = fakeTransport()
  const feeders = []
  const origOnData = ft.onData.bind(ft)
  ft.onData = (fn) => { feeders.push(fn); return origOnData(fn) }
  const origInject = exported.link._injectTransport
  exported.link._injectTransport = async () => ft
  try {
    await exported.link.disconnect('按键对讲测试2换传输层')
    await exported.link.connect()
    const chunk = Buffer.alloc(400, 0x11)
    for (let i = 1; i <= 32; i++) for (const fn of feeders) fn(encodeFrame(EVT.AUDIO_REC_DATA, i, concat(u16(i), u16(chunk.length), chunk)))
    await idleWait()
    assert.equal(notes.length, 0, '解绑后不再通知')
    const s1 = await exported.record.start(2000)
    assert.equal(s1.ok, true, `工具路径 start 应成功：${s1.message}`)
    for (let i = 1; i <= 16; i++) for (const fn of feeders) fn(encodeFrame(EVT.AUDIO_REC_DATA, i, concat(u16(i), u16(chunk.length), chunk)))
    const sp = await exported.record.stop()
    assert.equal(sp.ok, true, `工具路径 stop 应成功：${sp.message}`)
    await idleWait()
    assert.equal(notes.length, 0, 'source=tool 的收尾不触发对讲通知')
  } finally {
    await exported.link.disconnect('按键对讲测试2收尾')
    exported.link._injectTransport = origInject
  }
})

await t('录音桥：设备 seq 归零重启（relay 掐断后固件自愈实测）→ 重新对齐，不计巨量丢失', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('seq 重启测试换传输层')
  const ft = fakeTransport()
  const feeders = []
  const origOnData = ft.onData.bind(ft)
  ft.onData = (fn) => { feeders.push(fn); return origOnData(fn) }
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const r1 = await exported.record.start(2000)
  assert.equal(r1.ok, true, r1.message)
  const chunk = Buffer.alloc(400, 0x21)
  // 第一场：seq 1–8 连续
  for (let i = 1; i <= 8; i++) for (const fn of feeders) fn(encodeFrame(EVT.AUDIO_REC_DATA, i, concat(u16(i), u16(chunk.length), chunk)))
  // 设备重启：seq 归零重来。修复前这里被记成「丢 65528 帧」。
  for (let i = 1; i <= 8; i++) for (const fn of feeders) fn(encodeFrame(EVT.AUDIO_REC_DATA, i, concat(u16(i), u16(chunk.length), chunk)))
  const st = exported.record.state()
  assert.equal(st.bytes, 6400, '重启前后的 16 片都要进缓冲')
  const sp = await exported.record.stop()
  assert.equal(sp.ok, true, sp.message)
  assert.equal(sp.record.dropped, 0, `seq 重启应重新对齐清零（修复前 = 65528），实得 ${sp.record.dropped}`)
  assert.equal(sp.record.durationMs, 200, '6400B@16k/16bit/mono = 200ms')
  await exported.link.disconnect('seq 重启测试收尾')
  exported.link._injectTransport = null
})

await t('playWav：数据片中途 NAK →「播放中断」message 用 NAK 的 error 文案（不出现 undefined）', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('NAK 中断测试换传输层')
  const handlers = { data: [] }
  const ft = {
    path: 'FAKE-NAK', baudRate: 921600, label: 'FAKE-NAK',
    write(buf) {
      const cmd = buf[3]
      const seq = buf[4]
      const body = cmd === CMD.AUDIO_STREAM_DATA
        ? encodeFrame(0x7f, seq, Buffer.from([ERR.ERR_UNSUPPORTED]))
        : encodeFrame(0x7e, seq, Buffer.from([0x00]))
      setTimeout(() => { for (const fn of handlers.data) fn(body) }, 0)
      return Promise.resolve()
    },
    close() { return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError() {},
    onClose() {},
  }
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const pcm = Buffer.alloc(16000, 0x33) // 1 秒 @16k/16bit/mono
  const r = await exported.playWav(encodeWav(pcm))
  assert.equal(r.ok, false, '数据片全 NAK 必须失败')
  assert.doesNotMatch(r.message, /undefined/, `中断文案不能出现 undefined：${r.message}`)
  assert.match(r.message, /播放中断：/)
  assert.match(r.message, new RegExp(ERR_TEXT[ERR.ERR_UNSUPPORTED]), '要带 NAK 错误码的可读文案')
  assert.match(r.message, /已发 0\//, '第一片就被 NAK')
  await exported.link.disconnect('NAK 中断测试收尾')
  exported.link._injectTransport = null
})

/**
 * 记录型假传输层：把每条下行的帧（cmd/seq/载荷长度）记下来，并按 decide(cmd, nth) 决定
 * 回 ACK、回 NAK 还是不回（模拟 ACK 超时）。用于音频流节奏/容错用例。
 */
function recordingTransport({ decide = () => 'ack', delayMs = 0, onWrite = null, clipDoneOnStop = true } = {}) {
  const handlers = { data: [] }
  const sent = []
  const counters = new Map()
  const emit = (frameBuf) => { for (const fn of handlers.data) fn(frameBuf) }
  return {
    path: 'FAKE-REC', baudRate: 921600, label: 'FAKE-REC', sent,
    write(buf) {
      const cmd = buf[3]
      const seq = buf[4]
      const n = (counters.get(cmd) || 0) + 1
      counters.set(cmd, n)
      sent.push({ cmd, seq, len: buf.length - 5, at: Date.now() })
      if (onWrite) onWrite(cmd, n, emit, buf)
      // 尾裁修复（2026-12-14）：模拟设备自然播完 → 0xA1 CLIP_DONE 事件。时序上 CLIP_DONE
      // 必须发生在 STOP **之前**（EOS 等待在 finally 发 STOP 之前轮询）：末片 DATA ACK 后
      // ~120ms 设备播完环内余量并上报。clipDoneOnStop=false 用于显式测「超时兜底」路径。
      if (clipDoneOnStop && cmd === CMD.AUDIO_STREAM_DATA) {
        const evt = encodeFrame(EVT.CLIP_DONE, 0, Buffer.from([0x00, 0x01]))
        setTimeout(() => emit(evt), Math.max(delayMs, 0) + 120)
      }
      const verdict = decide(cmd, n)
      if (verdict === 'silent') return Promise.resolve()
      const code = verdict === 'nak' ? ERR.ERR_UNSUPPORTED : 0x00
      const body = encodeFrame(verdict === 'nak' ? 0x7f : 0x7e, seq, Buffer.from([code]))
      setTimeout(() => { for (const fn of handlers.data) fn(body) }, delayMs)
      return Promise.resolve()
    },
    close() { return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError() {},
    onClose() {},
  }
}

const audioSizes = (sent) => sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA).map((f) => f.len)

await t('0x27 uses panel default and explicit mute before PCM, and its NAK prevents playing', async () => {
  const fixture = makeApi({ settings: { serialPort: 'VIRTUAL-AQUAFISH', autoConnect: false, defaultVolume: 40 } })
  const fish = mod.setup(fixture)
  const volumes = []
  const ft = recordingTransport({
    decide: (cmd) => cmd === CMD.AUDIO_SET_VOL && volumes.at(-1) === 65 ? 'nak' : 'ack',
    onWrite: (cmd, n, emit, frame) => {
      if (cmd === CMD.AUDIO_SET_VOL) volumes.push(frame[HEADER_LEN])
    },
  })
  fish.link._injectTransport = async () => ft
  await fish.link.connect()
  try {
    const wav = encodeWav(Buffer.alloc(512, 0x11))
    assert.equal((await fish.playWav(wav)).ok, true)
    assert.equal((await fish.playWav(wav, { volume: 0 })).ok, true)
    assert.equal((await fish.playWav(wav, { volume: 65 })).ok, false)
    assert.deepEqual(volumes, [40, 0, 65])
    assert.equal(ft.sent.filter((frame) => frame.cmd === CMD.AUDIO_STREAM_DATA).length, 2)
  } finally { await fish.dispose() }
})

await t('PTT reply caption belongs to its queued WAV and precedes its first DATA', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('reply queue test')
  const subtitles = []
  let current = true
  let currentWhileStarting = true
  const ft = recordingTransport({
    decide: (cmd) => cmd === CMD.TEXT_SHOW ? 'nak' : 'ack',
    onWrite: (cmd, n, emit, frame) => {
      if (cmd === CMD.AUDIO_STREAM_DATA && n === 1) current = false
      if (cmd === CMD.TEXT_SHOW) {
        subtitles.push(frame.subarray(HEADER_LEN, frame.length - 2))
        if (n === 1) currentWhileStarting = false
      }
    },
  })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const wav = encodeWav(Buffer.alloc(512, 0x11))
  const plain = exported.playWav(wav)
  const stale = exported.playWav(wav, { dialogue: { text: 'stale', isCurrent: () => current } })
  const interrupted = exported.playWav(wav, { dialogue: { text: 'interrupted', isCurrent: () => currentWhileStarting } })
  const reply = exported.playWav(wav, { dialogue: { text: '\u9c7c\u56de\u590d', source: 'fish_speak' } })
  const [first, cancelled, stopped, last] = await Promise.all([plain, stale, interrupted, reply])
  assert.equal(first.ok, true)
  assert.deepEqual(cancelled, { ok: false, cancelled: true })
  assert.deepEqual(stopped, { ok: false, cancelled: true })
  assert.equal(last.ok, true, 'caption NAK must not stop audio')
  assert.deepEqual(subtitles, [Buffer.from('\x01interrupted'), Buffer.from('\x01\u9c7c\u56de\u590d')])
  const audio = new Set([CMD.AUDIO_STREAM_START, CMD.AUDIO_STREAM_DATA, CMD.AUDIO_STREAM_STOP, CMD.TEXT_SHOW])
  assert.deepEqual(ft.sent.map(({ cmd }) => cmd).filter((cmd) => audio.has(cmd)), [
    CMD.AUDIO_STREAM_START, CMD.AUDIO_STREAM_DATA, CMD.AUDIO_STREAM_STOP,
    CMD.AUDIO_STREAM_START, CMD.TEXT_SHOW, CMD.AUDIO_STREAM_STOP,
    CMD.AUDIO_STREAM_START, CMD.TEXT_SHOW, CMD.AUDIO_STREAM_DATA, CMD.AUDIO_STREAM_STOP,
  ])
  await exported.link.disconnect('reply queue test done')
  exported.link._injectTransport = null
})

await t('playWav：单片 ACK 超时 → 跳过该片续传（不中断、不重发整条流），结尾照发 STOP', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('ACK 超时容错用例换传输层')
  // 第 2 个 DATA 片不回 ACK（模拟链路抖动/设备忙），其余正常
  const ft = recordingTransport({ decide: (cmd, n) => (cmd === CMD.AUDIO_STREAM_DATA && n === 2 ? 'silent' : 'ack') })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const pcm = Buffer.alloc(2048, 0x11) // 4 片 @512B
  const r = await exported.playWav(encodeWav(pcm))
  assert.equal(r.ok, true, `单片超时不该中断整条流：${r.message || ''}`)
  assert.equal(r.sent, 3, '超时那片不计入已发')
  assert.equal(r.skipped, 1, '应记下跳过的片数')
  assert.equal(r.chunks, 4)
  const cmds = ft.sent.map((f) => f.cmd)
  assert.equal(cmds.filter((c) => c === CMD.AUDIO_STREAM_START).length, 1, 'START 只发一次（绝不重发整条流）')
  assert.equal(cmds.filter((c) => c === CMD.AUDIO_STREAM_DATA).length, 4, '每片只发一次（超时不重发）')
  assert.equal(cmds[cmds.length - 1], CMD.AUDIO_STREAM_STOP, '结尾必须发 STOP')
  assert.equal(exported.link.failures, 0, '单片超时不能累积链路失败计数（否则会被判链路断开）')
  await exported.link.disconnect('ACK 超时容错用例收尾')
  exported.link._injectTransport = null
})

await t('playWav：硬 NAK 立即中止（不继续灌后续片），且退出路径必发 STOP', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('硬 NAK 用例换传输层')
  const ft = recordingTransport({ decide: (cmd, n) => (cmd === CMD.AUDIO_STREAM_DATA && n === 2 ? 'nak' : 'ack') })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  // R41：预灌深度改为 min(总片数, 44)，预灌期仍是「真爆发」（每片只让出一拍 setImmediate），
  // 而 Windows 的 timer 粒度是 15.6 ms，NAK 不可能在预灌爆发途中立刻回来。所以语义是：
  // 「NAK 到达后不再继续滴灌」，预灌已发出的那些片（≤44 片）无法收回，也无害。
  const TOTAL = 200
  const pcm = Buffer.alloc(512 * TOTAL, 0x22)
  const r = await exported.playWav(encodeWav(pcm))
  assert.equal(r.ok, false)
  assert.match(r.message, /播放中断：/)
  const dataFrames = ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA).length
  // 上限 = 预灌 52 + 窗口 16 = 68 片（NAK 到达前已在飞的最坏情况），必须远小于总片数
  assert.ok(dataFrames <= 68, `硬失败后必须立即收手：预灌 52 + 窗口 16，实发 ${dataFrames}/${TOTAL} 片`)
  assert.ok(dataFrames < TOTAL, `硬失败后不得继续灌完剩余片：实发 ${dataFrames}/${TOTAL} 片`)
  assert.ok(r.sent <= dataFrames, `已发计数只含 ACK 成功的片：sent=${r.sent} frames=${dataFrames}`)
  assert.match(r.message, new RegExp(`已发 \\d+/${TOTAL} 片`))
  assert.equal(ft.sent[ft.sent.length - 1].cmd, CMD.AUDIO_STREAM_STOP, '中断路径必须补发 STOP')
  await exported.link.disconnect('硬 NAK 用例收尾')
  exported.link._injectTransport = null
})

await t('尾裁修复：设备不报 CLIP_DONE → EOS 等待走满 ~2s 兜底再 STOP（残余清掉但不裁句尾）', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('EOS 超时兜底用例换传输层')
  // 先等 300ms 清掉上一用例可能残留的 CLIP_DONE 定时器（跨用例异步污染）
  await new Promise((r2) => setTimeout(r2, 300))
  // clipDoneOnStop=false：设备从不报 0xA1（旧固件/异常场景），PC 侧最多等 2s
  const ft = recordingTransport({ clipDoneOnStop: false })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const pcm = Buffer.alloc(2048, 0x11) // 4 片小音频
  const t0 = Date.now()
  const r = await exported.playWav(encodeWav(pcm))
  const elapsed = Date.now() - t0
  assert.equal(r.ok, true, r.message || '')
  assert.ok(elapsed >= 1900, `EOS 等待应走满兜底（≈2s），实得 ${elapsed}ms`)
  assert.ok(elapsed < 5000, `兜底不应无限等：实得 ${elapsed}ms`)
  assert.equal(ft.sent[ft.sent.length - 1].cmd, CMD.AUDIO_STREAM_STOP, '兜底后仍必须 STOP')
  await exported.link.disconnect('EOS 超时兜底用例收尾')
  exported.link._injectTransport = null
})

await t('尾裁修复：设备报 CLIP_DONE → EOS 等待提前放行，总耗时不加 2s', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('EOS 自然播完用例换传输层')
  const ft = recordingTransport()  // 默认 clipDoneOnStop=true：末片后 ~120ms 报 CLIP_DONE
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const pcm = Buffer.alloc(2048, 0x11) // 4 片小音频，正常路径 <1s
  const t0 = Date.now()
  const r = await exported.playWav(encodeWav(pcm))
  const elapsed = Date.now() - t0
  assert.equal(r.ok, true, r.message || '')
  assert.ok(elapsed < 1900, `CLIP_DONE 到达应立即放行（不走满 2s 兜底），实得 ${elapsed}ms`)
  assert.equal(ft.sent[ft.sent.length - 1].cmd, CMD.AUDIO_STREAM_STOP, '放行后仍必须 STOP')
  await exported.link.disconnect('EOS 自然播完用例收尾')
  exported.link._injectTransport = null
})

await t('R55：预灌深度 52 —— 160 片音频 START lead=52（832 ms），约束 52+16=68 ≤ 环容量', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('R55 预灌深度用例换传输层')
  const logs = []
  const ft = recordingTransport({ onWrite: (cmd, n, emit) => { /* noop */ } })
  exported.link._injectTransport = async () => ft
  // 抓模块日志里的 START 行验证 lead=52
  api.store.logs = logs
  await exported.link.connect()

  const pcm = Buffer.alloc(512 * 160, 0x77)
  const r = await exported.playWav(encodeWav(pcm))
  assert.equal(r.ok, true, r.message || '')
  // 由 DATA 帧时间轴反推：前 52 片应在极短时间发出（爆发），第 53 片起进入 16ms 节拍
  const at = ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA).map((f) => f.at)
  const leadSpan = at[51] - at[0]        // 前 52 片（预灌）总跨度
  const dripSpan = at[100] - at[52]      // 第 53-101 片（48 片滴灌）跨度 ≈ 48×16=768ms
  assert.ok(leadSpan < 400, `前 52 片预灌应爆发发出（<400ms），实得 ${leadSpan}ms`)
  assert.ok(dripSpan >= 600, `第 53 片起应进入 16ms 滴灌（48 片 ≈768ms），实得 ${dripSpan}ms`)
  assert.ok(dripSpan < 1300, `滴灌不应被 setTimeout 粒度翻倍（<1.3s），实得 ${dripSpan}ms`)
  await exported.link.disconnect('R55 预灌深度用例收尾')
  exported.link._injectTransport = null
})

await t('playWav：START 就被拒流（fs≠16k 的 ERR_PARAM）也必须补发 STOP', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('START 拒流用例换传输层')
  const ft = recordingTransport({ decide: (cmd) => (cmd === CMD.AUDIO_STREAM_START ? 'nak' : 'ack') })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const pcm = Buffer.alloc(1024, 0x44) // 2 片，但 START 就被拒
  const r = await exported.playWav(encodeWav(pcm, { rate: 22050 }))
  assert.equal(r.ok, false)
  assert.match(r.message, /开始播放失败：/)
  assert.equal(ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA).length, 0, 'START 失败不得灌数据片')
  assert.equal(ft.sent[ft.sent.length - 1].cmd, CMD.AUDIO_STREAM_STOP, 'START 拒流路径同样必须补发 STOP')
  await exported.link.disconnect('START 拒流用例收尾')
  exported.link._injectTransport = null
})

await t('playWav：节奏按 16 kHz 实时（512B = 16ms/片），与 WAV 头里的采样率无关', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('节奏用例换传输层')
  const ft = recordingTransport()
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  // 故意用 22050 Hz 的头（旧产物的形态）：节奏仍必须是 16k 的 16ms/片。
  // R41 预灌 = min(总片数, 44)，所以必须给 >44 片才能观察到滴灌段：
  // 120 片里后 76 片按 16ms 计时 ≈ 1216ms（若按 22050 算只有 ~880ms）。
  const TOTAL = 120
  const pcm = Buffer.alloc(512 * TOTAL, 0x33)
  const t0 = Date.now()
  const r = await exported.playWav(encodeWav(pcm, { rate: 22050 }))
  const elapsed = Date.now() - t0
  assert.equal(r.ok, true)
  assert.equal(r.sent, TOTAL)
  assert.ok(elapsed >= 1100, `${TOTAL} 片里后 ${TOTAL - 44} 片按 16ms 计时 ≈ 1216ms，实得 ${elapsed}ms —— 若按 22050 算只有 ~880ms`)
  assert.equal(audioSizes(ft.sent).length, TOTAL)
  await exported.link.disconnect('节奏用例收尾')
  exported.link._injectTransport = null
})

await t('playWav：滴灌不被 ACK 往返门控 —— 慢 ACK 下总耗时应接近实时而非 N×RTT（R26 核心）', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('滴灌窗口用例换传输层')
  // 每片 ACK 延迟 120 ms（真机 WS RTT ≈ 100 ms 的量级）。串行等待下 120 片要 ≥ 14.4 s；
  // 滴灌+窗口下应仍是 ≈ 实时（R41 预灌 44 片不计节拍，76 片 × 16 ms ≈ 1.22 s）。
  const ft = recordingTransport({ delayMs: 120 })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const TOTAL = 120
  const pcm = Buffer.alloc(512 * TOTAL, 0x33) // 120 片 = 1.92 s 音频
  const t0 = Date.now()
  const r = await exported.playWav(encodeWav(pcm))
  const elapsed = Date.now() - t0
  assert.equal(r.ok, true, r.message)
  assert.equal(r.sent, TOTAL, '慢 ACK 不应导致丢片')
  // 收紧判据（2026-12-12 复测回归）：节拍必须锁在实时量级。
  // 用「首片→末片」跨度衡量（不含 START/STOP 固定开销）。
  // 注意 R41 深预灌(44) > 窗口(16)：预灌段本身会被窗口+120ms RTT 门控，所以跨度略高于
  // 纯节拍理论值 1216ms 是正常的（实测 ≈1.24x）；仍必须远低于「串行等 ACK」的 120×120ms=14.4s
  // 和「setTimeout 粒度翻倍」的 ≈2356ms(1.9x)。
  const at = ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA).map((f) => f.at)
  const span = at[at.length - 1] - at[0]
  const realtime = span / 1216
  assert.ok(span < 1700, `滴灌跨度应 ≈1216 ms（实时比≈1.0x，窗口门控下至多 1.4x），实得 ${span} ms（${realtime.toFixed(2)}x）—— ≈2356 ms 即 setTimeout 粒度把节拍翻倍的老 bug`)
  assert.ok(span > 900, `不能猛灌：跨度 ${span} ms 明显快于实时`)
  assert.ok(elapsed < 4000, `整条流（含 120 ms RTT 的开销）不该被串行门控：实得 ${elapsed} ms`)
  const dataFrames = ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA)
  assert.equal(dataFrames.length, TOTAL, '每片只发一次')
  await exported.link.disconnect('滴灌窗口用例收尾')
  exported.link._injectTransport = null
})

await t('playWav：节拍不受 Windows setTimeout 粒度影响 —— 片间隔中位应≈16ms 而非 31ms', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('节拍粒度用例换传输层')
  const ft = recordingTransport({ delayMs: 5 })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const pcm = Buffer.alloc(512 * 160, 0x77) // 160 片 = 2.56 s 音频（前 52 片是预灌）
  const r = await exported.playWav(encodeWav(pcm))
  assert.equal(r.ok, true, r.message)
  const at = ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_DATA).map((f) => f.at)
  const gaps = []
  for (let i = 53; i < at.length; i++) gaps.push(at[i] - at[i - 1])   // 跳过预灌期（R55: 52 片）
  gaps.sort((a, b) => a - b)
  const median = gaps[Math.floor(gaps.length / 2)]
  assert.ok(median >= 12 && median <= 22, `片间隔中位应≈16ms（±6ms），实得 ${median}ms —— ≈31ms 即 setTimeout 粒度把节拍翻倍的老 bug`)
  await exported.link.disconnect('节拍粒度用例收尾')
  exported.link._injectTransport = null
})

await t('playWav：设备报 EVT_ERROR(0x07 缓冲溢出) → 暂停加发再恢复，不中断不重发', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('溢出背压用例换传输层')
  let overflowed = false
  // 第 58 个 DATA 片写下时（预灌 52 片 + 6 片），模拟设备自发 EVT_ERROR(0x07)。
  const ft = recordingTransport({
    delayMs: 30,
    onWrite: (cmd, n, emit) => {
      if (cmd === CMD.AUDIO_STREAM_DATA && n === 58 && !overflowed) {
        overflowed = true
        emit(encodeFrame(EVT.ERROR, 0, Buffer.from([0x07, 0x0a])))
      }
    },
  })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()

  const TOTAL = 80
  const pcm = Buffer.alloc(512 * TOTAL, 0x55)
  const r = await exported.playWav(encodeWav(pcm))
  assert.equal(r.ok, true, `溢出背压不该中断流：${r.message || ''}`)
  assert.equal(r.sent + r.skipped, TOTAL, '片数必须守恒（不丢片、不重发）')
  const starts = ft.sent.filter((f) => f.cmd === CMD.AUDIO_STREAM_START).length
  assert.equal(starts, 1, '绝不重发整条流')
  assert.equal(ft.sent[ft.sent.length - 1].cmd, CMD.AUDIO_STREAM_STOP, '结尾照发 STOP')
  await exported.link.disconnect('溢出背压用例收尾')
  exported.link._injectTransport = null
})

// Camera integration. No live serial port, camera, network, or model.
const photoTool = (opts={}) => buildTools(api,{level:'full',platform:'qq',...opts}).find(t=>t.name==='fish_photo')
const testJpeg=Buffer.concat([Buffer.from('ffd8ffc0000b0801e0028001011100ffda0008010100003f00','hex'),Buffer.alloc(1273,0x5a),Buffer.from('ffd9','hex')])
const camRoute=(name,args={})=>api.store.routes['/camera/'+name]({method:'POST',body:args})
const camSettings={...api.store.settings}
const camDsh=api.dsh
let visionCalls=0
await t('camera: only opted-in owner QQ private sees the camera tool; no flash or legacy capability',async()=>{
  const old=exported.link.board
  exported.link.board={caps:2}
  try {
    assert.equal(photoTool(),undefined)
    Object.assign(api.store.settings,{cameraQqEnabled:true,visionMode:'host',cameraQuality:20,ownerIds:''})
    assert.ok(photoTool())
    assert.equal(photoTool({platform:'other'}),undefined)
    assert.equal(photoTool({kind:'group'}),undefined)
    assert.equal(photoTool({level:'social'}),undefined)
    assert.equal((await photoTool({userId:'not-owner'}).execute({})).ok,false)
    const senders=api.core.hub.turnSenders
    api.core.hub.turnSenders=()=>[]
    assert.equal((await photoTool().execute({})).ok,false)
    api.core.hub.turnSenders=senders
    assert.ok(!buildTools(api,{level:'full',platform:'qq'}).some(t=>t.name==='fish_flash'))
    exported.link.board={hasCamera:true,caps:null}
    assert.equal(photoTool(),undefined)
  } finally {exported.link.board=old}
})
api.dsh={llm:{stream(){}},attachments:{admitPromptContent(){}}}
api.store.mocks['core/llm.js']={
  canUnderstandImages:async()=>true,
  askModel:async(_,o)=>{visionCalls++;return o.images[0].mediaType==='image/png'?'红色、蓝色':'一只玩具鱼'}
}

function cameraTransport({ jpeg = testJpeg, ok = true, err = 0, captureNak = null, width = 640, height = 480, quality = 12, sameChunk = false } = {}) {
  const handlers = { data: [] }
  const sent = []
  let captureCount = 0
  const emit = (buf) => { for (const fn of handlers.data) fn(buf) }
  const frag = (session, seq, chunk) => {
    const head = Buffer.alloc(6)
    head.writeUInt16LE(session, 0)
    head.writeUInt16LE(seq, 2)
    head.writeUInt16LE(chunk.length, 4)
    return encodeFrame(EVT.CAM_FRAG, seq & 0xff, Buffer.concat([head, chunk]))
  }
  return {
    path: 'FAKE-CAM', baudRate: 921600, label: 'FAKE-CAM', sent,
    write(buf) {
      const cmd = buf[3]
      const seq = buf[4]
      sent.push({ cmd, seq, payload: buf.subarray(7, buf.length - 2) })
      if (cmd === CMD.CAM_CAPTURE) {
        if (!sent.at(-1).payload.length) {
          setTimeout(()=>emit(encodeFrame(0x7e,seq,Buffer.from([0,0,0,12,1]))),0)
          return Promise.resolve()
        }
        captureCount += 1
        if (captureNak != null) {
          const body = encodeFrame(0x7f, seq, Buffer.from([captureNak]))
          setTimeout(() => emit(body), 0)
          return Promise.resolve()
        }
        const session = 0x1234
        const ack = Buffer.alloc(5)
        ack[0] = 0x00
        ack.writeUInt16LE(session, 1)
        ack[3] = quality
        const reply = encodeFrame(0x7e, seq, ack)
        if (!sameChunk) setTimeout(() => emit(reply), 0)
        // ACK 之后 40 ms 才吐数据（模拟固件抓拍耗时），期间 fish_photo 已登记会话与 waiter
        setTimeout(() => {
          if (!ok) {
            const term = Buffer.alloc(12)
            term.writeUInt16LE(session, 0)
            term[2] = err
            emit(encodeFrame(EVT.CAM_RESULT, 0, term))
            return
          }
          const half = Math.min(1018, jpeg.length)
          const parts = [jpeg.subarray(0, half), jpeg.subarray(half)].filter((b) => b.length > 0)
          const fragments = parts.map((chunk, i) => frag(session, i, chunk))
          const term = Buffer.alloc(12)
          term.writeUInt16LE(session, 0)
          term[2] = 0
          term.writeUInt16LE(jpeg.length, 3)
          term.writeUInt16LE(width, 5)
          term.writeUInt16LE(height, 7)
          term.writeUInt16LE(parts.length, 9)
          term[11] = quality
          const result = encodeFrame(EVT.CAM_RESULT, 0, term)
          if (sameChunk) emit(Buffer.concat([reply, ...fragments, result]))
          else for (const frame of [...fragments, result]) emit(frame)
        }, sameChunk ? 0 : 40)
        return Promise.resolve()
      }
      // 其余命令（CAM_ABORT / CAM_FLASH / 握手）一律 ACK
      setTimeout(() => emit(encodeFrame(0x7e, seq, Buffer.from([0x00]))), 0)
      return Promise.resolve()
    },
    close() { return Promise.resolve() },
    onData(fn) { handlers.data.push(fn) },
    onError() {},
    onClose() {},
  }
}

await t('camera: same packet ACK + JPEG, QQ text only, panel isolation, opt-in retention',async()=>{
  const model={provider:'local',model:'vision::v'}
  const llm=api.store.mocks['core/llm.js'],ask=llm.askModel,oldList=api.core.listModels
  api.core.listModels=async()=>[{...model,vision:true}]
  api.store.settings.visionHostModel=JSON.stringify([model.provider,model.model])
  const used=[]
  llm.askModel=(d,o)=>{used.push(o.model);return ask(d,o)}
  api.store.settings.serialPort='VIRTUAL-AQUAFISH'
  await exported.link.disconnect('换相机夹具')
  const ft=cameraTransport({sameChunk:true})
  exported.link._injectTransport=async()=>ft
  await exported.link.connect()
  const old=exported.link.board
  exported.link.board={caps:2}
  try {
    const sends=api.store.sends.length
    const tool=photoTool()
    const result=await tool.execute({question:'画面里有什么',flash:'on'})
    assert.equal(result.ok,true,result.message)
    assert.equal(result.observation,'一只玩具鱼')
    const rendered=tool.render({},result)
    assert.equal(rendered.length,1)
    assert.equal(rendered[0].type,'text')
    assert.deepEqual(JSON.parse(rendered[0].text.split('\n').at(-1)),{observation:'一只玩具鱼'})
    assert.ok(!rendered[0].text.includes('data:image'))
    assert.ok(!tool.render({},{ok:false,message:'未授权',observation:'不应显示'})[0].text.includes('不应显示'))
    assert.equal(result.image,undefined)
    assert.equal(result.file,undefined)
    assert.equal(visionCalls,1)
    assert.equal(api.store.sends.length,sends)
    const reqs=ft.sent.filter(f=>f.cmd===CMD.CAM_CAPTURE)
    assert.equal(reqs[0].payload.length,0)
    assert.deepEqual([...reqs[1].payload],[0,20,1,0])
    assert.equal(exported.camera.last.file,null)
    assert.ok(!exported.status().events.some(e=>e.cmd===EVT.CAM_FRAG))
    api.store.settings.cameraSave=true
    const panel=await camRoute('capture')
    assert.equal(panel.ok,true,panel.message)
    assert.equal(visionCalls,1)
    assert.equal(panel.photo.saved,true)
    assert.deepEqual(await fs.readFile(panel.photo.file),testJpeg)
    assert.equal(panel.photo.dataUrl,'data:image/jpeg;base64,'+testJpeg.toString('base64'))
    assert.equal((await camRoute('analyze',{id:'other'})).ok,false)
    assert.equal((await camRoute('analyze',{id:panel.photo.id})).answer,'一只玩具鱼')
    assert.equal((await camRoute('test')).ok,true)
    assert.equal(visionCalls,3)
    assert.deepEqual(used,[model,model,model])
    const count=ft.sent.length
    api.core.listModels=async()=>[]
    assert.equal((await tool.execute({})).ok,false)
    assert.equal(ft.sent.length,count)
    assert.equal(visionCalls,3)
    assert.equal((await api.store.routes['/camera/capture']({method:'GET'})).ok,false)
    assert.equal((await camRoute('status')).flashSupported,false)
    const preview=await camRoute('preview-once')
    assert.deepEqual([...ft.sent.filter(p=>p.cmd===CMD.CAM_CAPTURE).at(-1).payload],[0,12,1,3])
    assert.equal(preview.photo.previewOnly,true)
    assert.equal(preview.photo.saved,false)
    assert.equal(preview.photo.file,null)
    assert.equal((await camRoute('analyze',{id:preview.photo.id})).ok,false)
    assert.equal(visionCalls,3)
    api.store.settings.cameraQqEnabled=false
    assert.equal((await tool.execute({})).ok,false)
    api.store.settings.cameraQqEnabled=true
    await exported.link.disconnect('测试断开')
    assert.equal((await camRoute('analyze',{id:panel.photo.id})).ok,false)
  } finally {
    api.core.listModels=oldList
    llm.askModel=ask
    api.store.settings.visionHostModel=''
    api.store.settings.cameraSave=false
    exported.link.board=old
    await exported.link.disconnect('摄像头用例收尾')
    exported.link._injectTransport=null
  }
})

await t('R42 摄像头：0x60 被拒（ERR_BUSY / ERR_UNSUPPORTED）→ 给可读话术，不灌分片', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('摄像头拒绝用例换传输层')
  const saved = exported.link.board
  exported.link.board = { boardId: 0x02, name: 'ESP32-S3-DevKitC-1 N16R8', track: 'B', link: 'ws',
    caps: 0x0002, hasCamera: true }
  try {
    for (const [code, re] of [[ERR.ERR_BUSY, /正在拍另一张/], [ERR.ERR_UNSUPPORTED, /摄像头没启用/]]) {
      const ft = cameraTransport({ captureNak: code })
      exported.link._injectTransport = async () => ft
      await exported.link.disconnect('换假传输层')
      await exported.link.connect()
      // 重连会把 link.board 清掉（GET_VERSION 之前没有板型），这里重新挂上摄像头 caps
      exported.link.board = { boardId: 0x02, name: 'ESP32-S3-DevKitC-1 N16R8', track: 'B', link: 'ws',
        caps: 0x0002, hasCamera: true }
      const value = await photoTool().execute({})
      assert.equal(value.ok, false, `NAK 0x${code.toString(16)} 应判失败`)
      assert.equal(value.code, code)
      assert.match(value.message, re, `话术要能看懂（code 0x${code.toString(16)}）：${value.message}`)
      assert.ok(!ft.sent.some((f) => f.cmd === CMD.CAM_ABORT), '没进入等图阶段就不该发 0x61')
    }
  } finally {
    exported.link.board = saved
    await exported.link.disconnect('摄像头拒绝用例收尾')
    exported.link._injectTransport = null
  }
})

await t('R42 摄像头：0xA9 err≠0（超时/溢出）→ fish_photo 返回失败并补发 0x61 释放会话', async () => {
  api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
  await exported.link.disconnect('摄像头失败用例换传输层')
  const ft = cameraTransport({ ok: false, err: ERR.ERR_TIMEOUT })
  exported.link._injectTransport = async () => ft
  await exported.link.connect()
  const saved = exported.link.board
  exported.link.board = { boardId: 0x02, name: 'ESP32-S3-DevKitC-1 N16R8', track: 'B', link: 'ws',
    caps: 0x0002, hasCamera: true }
  try {
    const value = await photoTool().execute({})
    assert.equal(value.ok, false)
    assert.match(value.message, /没有吐出画面/, `应把 ERR_TIMEOUT 翻成人话：${value.message}`)
    assert.ok(ft.sent.some((f) => f.cmd === CMD.CAM_ABORT), '失败后要发 0x61 释放设备侧会话')
  } finally {
    exported.link.board = saved
    await exported.link.disconnect('摄像头失败用例收尾')
    exported.link._injectTransport = null
  }
})

api.store.settings=camSettings
api.dsh=camDsh
delete api.store.mocks['core/llm.js']

// ---------- R56 自动对账预传（DEFAULTS 三键 / prefillExpected / reconcileOnce / schedulePrefill / 三条路由） ----------
// 夹具：api.dataDir('anim') 下造 manifest.json + 最小合法 AFP1（64×80@8fps 单帧）；
//       api.dataDir('..','pet','packs','default-animation') 下造 webm 源。
// 竞态对策：connect() 的 ONLINE 边沿会真实触发 schedulePrefill（装 5s 定时器），故除退避用例外
//       全程 settings.animAutoPrefill=false，退避用例用「假 setTimeout 捕获定时器 + 手动执行回调」零等待驱动。
{
  const { buildAfp1Header, frameBytesFor } = await import('../lib/anim-transcode.mjs')
  const { u8, u32 } = await import('../lib/protocol.mjs')
  const { STATE } = await import('../lib/serial.mjs')

  // ① R56 DEFAULTS 三键守卫 + panel.js 字段表三键同步 + anim 卡三块静态守卫（R64：段数/兆数默认 0=不设限）
  await t('R64：DEFAULTS 三键默认值（上限 0=不设限）+ panel.js 字段表同步（无 max=4）+ anim 卡三块', async () => {
    assert.equal(mod.defaults.animAutoPrefill, true, 'animAutoPrefill 默认开（连上自动补传）')
    assert.equal(mod.defaults.animPrefillMaxSegs, 0, '段数上限默认 0=不设限（R64 用户裁定）')
    assert.equal(mod.defaults.animPrefillMaxMB, 0, '兆数上限默认 0=不设限（R64 用户裁定）')
    const fields = await panelFields()
    const auto = fields.find((x) => x.key === 'animAutoPrefill')
    const segs = fields.find((x) => x.key === 'animPrefillMaxSegs')
    const mb = fields.find((x) => x.key === 'animPrefillMaxMB')
    assert.ok(auto && segs && mb, 'panel.js 字段表必须有 R56 三键')
    assert.equal(auto.type, 'switch', '自动对账开关必须是 switch')
    assert.equal(segs.type, 'number')
    assert.equal(segs.max, undefined, '段数上限 UI 不得再有 max（不设限）')
    assert.equal(segs.min, 0, '段数上限允许 0=不设限')
    assert.equal(mb.type, 'number')
    assert.equal(mb.max, undefined, '兆数上限 UI 不得再有 max（不设限）')
    assert.equal(mb.min, 0, '兆数上限允许 0=不设限')
    for (const f of [auto, segs, mb]) assert.equal(f.tab, 'feedback', 'R56 三键都在反馈 tab')
    // anim 卡三块：立即对账按钮 / 上限双输入（无 4 段 clamp）/ 待预传清单网格（含退避秒数与 webm 预览）
    const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
    assert.match(src, /'\/anim\/reconcile-now'/, 'anim 卡必须有立即对账按钮（/anim/reconcile-now）')
    assert.doesNotMatch(src, /animPrefillMaxSegs: Math\.max\(1, Math\.min\(Number/, '段数输入不得再有 ≤4 clamp（R64）')
    assert.match(src, /待预传清单/, 'anim 卡必须有待预传清单网格')
    assert.match(src, /reconcile\.backoffSec/, '待预传清单必须显示退避秒数')
    assert.match(src, /anim\/webm\?id=/, '清单网格必须带 webm 播放预览')
  })

  // ② manifest 缺失走 missing 分支不炸（独立模块实例 + 独立临时 dataDir，manifest 缓存互不污染）
  await t('R56：离线且无设备记录时对账不伪报成功', async () => {
    const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), 'aquafish-r56-missing-'))
    const api2 = makeApi()
    api2.dataDir = (...parts) => path.join(tmp2, 'modules-data', 'aquafish', ...parts) // 必须在 setup 前换（setup 会捕获 dataDir()）
    const exported2 = mod.setup(api2)
    await new Promise((r) => setTimeout(r, 30))
    try {
      const now = await api2.store.routes['/anim/reconcile-now']()
      assert.equal(now.ok, false)
      assert.equal(typeof now.message, 'string')
      const pv = await api2.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.ok, false, '离线 + 无素材：preview 优雅失败不炸')
      assert.equal(typeof pv.message, 'string')
    } finally {
      await api2.store.disposers[0]()
      await fs.rm(tmp2, { recursive: true, force: true })
    }
  })

  // 夹具：manifest（idle 池 6 段，size=600000/段：默认 4 段=2.29MB < 4MB 预算）+ AFP1 包 + webm 源
  const { verifyAfp1 } = await import('../lib/anim-transcode.mjs')
  const r56AnimDir = path.join(tmpRoot, 'modules-data', 'aquafish', 'anim')
  const r56WebmDir = path.join(tmpRoot, 'modules-data', 'pet', 'packs', 'default-animation')
  const r56Packs = {}
  await fs.mkdir(r56AnimDir, { recursive: true })
  for (const n of [58, 59, 60, 61, 62, 63]) {
    const frames = Buffer.alloc(frameBytesFor(64, 80, true), 0x33)
    const pack = Buffer.concat([buildAfp1Header({ fps: 8, width: 64, height: 80, frameCount: 1, framesBuf: frames }), frames])
    r56Packs[n] = pack
    await fs.writeFile(path.join(r56AnimDir, `anim-${String(n).padStart(3, '0')}.afp1`), pack)
  }
  const r56Meta = (n) => ({ version: 3, crc32: verifyAfp1(r56Packs[n]).header.packCrc32 >>> 0, size: 600000 })
  const r56Manifest = {
    items: Object.fromEntries([58, 59, 60, 61, 62, 63].map((n) => [`anim-${String(n).padStart(3, '0')}`, r56Meta(n)])),
    pools: { idle: ['anim-058', 'anim-059', 'anim-060', 'anim-061', 'anim-062', 'anim-063'], speak: ['anim-070'], click: ['anim-080'] },
  }
  await fs.writeFile(path.join(r56AnimDir, 'manifest.json'), JSON.stringify(r56Manifest))
  const r56Webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8])
  await fs.mkdir(r56WebmDir, { recursive: true })
  await fs.writeFile(path.join(r56WebmDir, 'anim-058.webm'), r56Webm)
  // 三键写进 store.settings（宿主运行时会从 defaults 回填，mock api 不做合并）；
  // animAutoPrefill 置 false 防竞态：connect() 的 ONLINE 边沿会真实装 5s 自动对账定时器，
  // 污染后续用例的帧计数断言——只在退避用例里临时置 true。
  Object.assign(api.store.settings, { deviceId: 'fixture-A', animAutoPrefill: false, animPrefillMaxSegs: 4, animPrefillMaxMB: 4 })

  // 假设备：0x3F(ANIM_QUERY) 按实时 items 清单应答；nakCmd 指定命令 NAK；其余全 ACK。
  const r56FishTransport = ({ items = [], nakCmd = null, nakCode = ERR.ERR_BUSY } = {}) => {
    const handlers = { data: [], error: [], close: [] }
    const frames = []
    const feed = (body) => setTimeout(() => { for (const fn of handlers.data) fn(body) }, 0)
    return {
      path: 'FAKE', baudRate: 921600, label: 'FAKE-FISH', frames, items, nakCmd, nakCode,
      write(buf) {
        const cmd = buf[3]
        const seq = buf[4]
        frames.push({ cmd, seq, payload: Buffer.from(buf.subarray(7, buf.length - 2)) })
        if (cmd === CMD.ANIM_QUERY) { // n + n×13B（u16 id + u16 ver + u32 total + u32 crc + u8 pool），首字节 0x00 前缀
          const head = Buffer.from([0x00, this.items.length])
          const rows = this.items.map((it) => concat(u16(it.animId), u16(it.version), u32(it.totalBytes), u32(it.crc32), u8(it.pool)))
          feed(encodeFrame(0x7e, seq, Buffer.concat([head, ...rows])))
        } else if (this.nakCmd != null && cmd === this.nakCmd) {
          feed(encodeFrame(0x7f, seq, Buffer.from([this.nakCode])))
        } else {
          const p = frames.at(-1).payload
          if (cmd === CMD.ANIM_UPLOAD_BEGIN) this.pending = { animId: p.readUInt16LE(), version: p.readUInt16LE(2), totalBytes: p.readUInt32LE(4), crc32: p.readUInt32LE(8), pool: p[12] }
          if (cmd === CMD.ANIM_UPLOAD_END && p[2] && !this.ignoreCommit) this.items.push(this.pending)
          feed(encodeFrame(0x7e, seq, Buffer.from([0x00])))
        }
        return Promise.resolve()
      },
      close() { return Promise.resolve() },
      onData(fn) { handlers.data.push(fn) },
      onError(fn) { handlers.error.push(fn) },
      onClose(fn) { handlers.close.push(fn) },
    }
  }
  let r56BoardSaved = null
  const r56WithFish = async (opts = {}) => {
    const ft = r56FishTransport(opts)
    api.store.settings.serialPort = 'VIRTUAL-AQUAFISH'
    exported.link._injectTransport = async () => ft
    await exported.link.disconnect('R56 用例换传输层')
    await exported.link.connect()
    // 假传输层的 GET_VERSION 应答会被解析成旧固件 STM32 静态表（无 anim caps）→ anim.upload 全被拒；
    // 照摄像头用例同款：connect 后显式挂 ANIM+DISP_CONFIG 板型（ESP32-S3）。
    r56BoardSaved = exported.link.board
    exported.link.board = { boardId: 0x02, name: 'ESP32-S3-DevKitC-1 N16R8', track: 'B', link: 'ws',
      caps: 0x1000 | 0x2000, hasAnim: true, hasDispConfig: true }
    return ft
  }
  const r56PutFishBack = async () => {
    exported.link.board = r56BoardSaved
    await exported.link.disconnect('R56 用例收尾')
  }
  const r56HaveItem = (n) => ({ animId: n, version: 3, totalBytes: r56Packs[n].length, crc32: r56Manifest.items[`anim-${String(n).padStart(3, '0')}`].crc32, pool: 1 })

  await t('空设备不从 manifest 自动选段，ACK 后未入库不能报告成功', async () => {
    const ft = await r56WithFish()
    try {
      ft.ignoreCommit = true
      assert.deepEqual((await api.store.routes['/anim/reconcile-preview']()).expected, [])
      const result = await api.store.routes['/anim/upload']({ body: { id: 'anim-059' } })
      assert.equal(result.ok, false)
      assert.match(result.message, /回读/)
      assert.deepEqual((await api.store.routes['/anim/reconcile-preview']()).expected, [])
    } finally { await r56PutFishBack() }
  })

  await t('待机自动轮播数量取当前连接全部池，掉线清空，空重连不显示恢复目标', async () => {
    const ft = await r56WithFish({ items: [{ ...r56HaveItem(58), pool: 0 }, { ...r56HaveItem(59), pool: 3 }] })
    const state = api.store.routes['/anim/inventory-state']
    try {
      await api.store.routes['/anim/query']()
      assert.deepEqual((await state()).ids, [58, 59])
      ft.items = [r56HaveItem(58)]
      await api.store.routes['/anim/query']()
      assert.deepEqual((await state()).ids, [58])
      assert.equal(ft.frames.filter((x) => x.cmd === CMD.ANIM_IDLE_CONFIG || x.cmd === CMD.ANIM_PLAY).length, 0)
    } finally { await r56PutFishBack() }
    assert.equal((await state()).ids, null)
    await r56WithFish()
    try {
      await api.store.routes['/anim/query']()
      assert.deepEqual((await state()).ids, [])
    } finally { await r56PutFishBack() }
  })

  // ③ /anim/reconcile-now：设备已全装（version+crc 一致）→ ok、待补 0 段、零上传帧
  await t('R56：/anim/reconcile-now 设备已全装 → ok、待补 0 段、只清点不上传', async () => {
    const ft = await r56WithFish({ items: [58, 59, 60, 61].map(r56HaveItem) })
    try {
      const r = await api.store.routes['/anim/reconcile-now']()
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.match(r.summary, /设备 4 段 \/ 期望 4 段，待补 0 段/)
      assert.deepEqual(r.missing, [])
      assert.deepEqual(r.stale, [])
      assert.deepEqual(r.todo, [])
      assert.equal(r.have.length, 4)
      assert.equal(ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_BEGIN).length, 0, '全 have 不应发任何上传帧')
      assert.equal(ft.frames.filter((f) => f.cmd === CMD.ANIM_QUERY).length, 1, '只做一次 0x3F 清点')
    } finally { await r56PutFishBack() }
  })

  // ④ /anim/reconcile-now：缺 3 段 → 逐段 0x3C/0x3D/0x3E 补传完整，BEGIN 载荷协议正确
  await t('R56：/anim/reconcile-now 缺 3 段 → 0x3C/0x3D/0x3E 逐段补传，BEGIN 载荷（id/ver/size/crc/pool）协议正确', async () => {
    const ft = await r56WithFish({ items: [r56HaveItem(58)] })
    try {
      const r = await api.store.routes['/anim/reconcile-now']()
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.match(r.summary, /设备 1 段 \/ 期望 4 段，待补 3 段/)
      assert.deepEqual(r.todo.map((x) => x.animId), [59, 60, 61])
      const begins = ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_BEGIN)
      const datas = ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_DATA)
      const ends = ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_END)
      assert.equal(begins.length, 3, '每缺段一次 BEGIN')
      assert.equal(datas.length, 33, '每段 10912B → ceil(10912/1020)=11 片 ×3 段')
      assert.equal(ends.length, 3)
      assert.ok(ends.every((f) => f.payload[2] === 1), 'END action=1（提交）')
      const ids = begins.map((f) => f.payload.readUInt16LE(0)).sort((a, b) => a - b)
      assert.deepEqual(ids, [59, 60, 61])
      const b59 = begins.find((f) => f.payload.readUInt16LE(0) === 59)
      assert.equal(b59.payload.readUInt16LE(2), 3, 'version=3 来自设备记录')
      assert.equal(b59.payload.readUInt32LE(4), r56Packs[59].length, 'size=实际包长')
      assert.equal(b59.payload.readUInt32LE(8) >>> 0, verifyAfp1(r56Packs[59]).header.packCrc32 >>> 0, 'crc=包内 pack_crc32')
      assert.equal(b59.payload[12], 1, 'pool=1（idle）')
      assert.equal(datas[0].payload.readUInt32LE(0), 0, 'DATA 首片 offset=0（u32 幂等写）')
    } finally { await r56PutFishBack() }
  })

  // ⑤ uploading 让路：手动上传进行中 → reconcile-now 中止（busy、零上传帧）；schedulePrefill 不装弹
  await t('R56：anim.uploading 进行中 → reconcile-now 让路（busy 不发 0x3C）；schedulePrefill 直接返回不装防抖弹', async () => {
    const ft = await r56WithFish({ items: [] })
    try {
      exported.anim.session.uploading = true
      api.store.settings.animAutoPrefill = true
      const r = await api.store.routes['/anim/reconcile-now']()
      assert.equal(r.ok, false)
      assert.equal(r.busy, true, '让路必须带 busy 标记（自动路径据此进退避）')
      assert.match(r.message, /手动上传进行中/)
      assert.equal(ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_BEGIN).length, 0, '让路时绝不发 0x3C')
      // schedulePrefill 在 uploading 中直接 return：装不上 5s 防抖定时器
      const realST = globalThis.setTimeout
      const realCT = globalThis.clearTimeout
      const armed = []
      globalThis.setTimeout = (fn, ms) => { armed.push({ fn, ms }); return armed.length }
      globalThis.clearTimeout = () => {}
      try {
        exported.link.onStateChange(STATE.ONLINE)
        assert.equal(armed.filter((x) => x.ms === 5000).length, 0, 'uploading 中 schedulePrefill 不应装防抖弹')
      } finally { globalThis.setTimeout = realST; globalThis.clearTimeout = realCT }
      // 恢复后正常装弹：恰好一枚 5s 防抖定时器（重复触发只保留最后一枚）
      exported.anim.session.uploading = false
      globalThis.setTimeout = (fn, ms) => { armed.push({ fn, ms }); return armed.length }
      globalThis.clearTimeout = () => {}
      try {
        exported.link.onStateChange(STATE.ONLINE)
        exported.link.onStateChange(STATE.ONLINE)
        assert.equal(armed.filter((x) => x.ms === 5000).length, 2, '重复触发 = 先 clearTimeout 再装新弹（防抖）')
        assert.equal(armed[armed.length - 1].ms, 5000, 'online 边沿防抖 = 5s')
      } finally { globalThis.setTimeout = realST; globalThis.clearTimeout = realCT }
      api.store.settings.animAutoPrefill = false
    } finally {
      exported.anim.session.uploading = false
      api.store.settings.animAutoPrefill = false
      await r56PutFishBack()
    }
  })

  // ⑥ /anim/reconcile-preview：{missing, stale, have} 三态 + expected 标记 + 配额字段
  await t('R56：/anim/reconcile-preview 最新设备版本优先+ expected 标记 + 占用/配额字段', async () => {
    const ft = await r56WithFish({ items: [r56HaveItem(58), { ...r56HaveItem(60), version: 2 }] }) // 58 已装 / 60 版本旧
    try {
      const pv = await api.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.ok, true, JSON.stringify(pv))
      assert.deepEqual(pv.missing, [59, 61], '59/61 设备没有 → missing')
      assert.deepEqual(pv.stale, [], '60 以设备确认记录为准')
      assert.deepEqual(pv.have.map((x) => x.animId).sort((a, b) => a - b), [58, 60])
      const e58 = pv.expected.find((x) => x.animId === 58)
      const e59 = pv.expected.find((x) => x.animId === 59)
      const e60 = pv.expected.find((x) => x.animId === 60)
      assert.ok(e58.have && !e58.stale, 'expected 条目带 have 标记')
      assert.ok(!e59.have && !e59.stale, 'missing 条目两个标记都为假')
      assert.ok(e60.have && !e60.stale && e60.version === 2)
      assert.equal(pv.expected.length, 4, '本组夹具显式设段数上限 4（058..061）')
      assert.equal(pv.usedBytes, 2 * r56Packs[58].length, '占用 = 设备回报 totalBytes 求和')
      assert.equal(pv.quotaBytes, 4 * 1024 * 1024)
      assert.equal(pv.overQuotaSegs, 0, '默认 4×600KB=2.29MB 未超 4MB')
      assert.equal(pv.expectedBytes, 4 * r56Packs[58].length)
      assert.equal(pv.backoffSec, 0, '无退避时 backoffSec=0')
      assert.equal(pv.reconciling, false)
    } finally { await r56PutFishBack() }
  })

  // ⑦ prefillExpected 段数上限：显式设置 2 取池前 2 段；99 不再 clamp（R64：不设 4 段上限）；0/非法=不设限
  await t('设备 A 的记录不泄露给设备 B，B 独立采集六段', async () => {
    api.store.settings.deviceId = 'fixture-B'
    const ft = await r56WithFish()
    try {
      assert.deepEqual((await api.store.routes['/anim/reconcile-preview']()).expected, [])
      ft.items = [58, 59, 60, 61, 62, 63].map((id) => ({ ...r56HaveItem(id), totalBytes: 600000 }))
      await api.store.routes['/anim/query']()
    } finally { await r56PutFishBack() }
  })

  await t('R64：prefillExpected 段数不再 clamp≤4：99 取全部设备记录，2 取前 2 段，0=不设限', async () => {
    const ft = await r56WithFish({ items: [] })
    try {
      api.store.settings.animPrefillMaxSegs = 99
      let pv = await api.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.expected.length, 6, '段数上限不再 clamp ≤4，99 应取全部设备记录 6 段')
      assert.deepEqual(pv.expected.map((x) => x.id), ['anim-058', 'anim-059', 'anim-060', 'anim-061', 'anim-062', 'anim-063'], '取设备记录全部（按登记顺序）')
      api.store.settings.animPrefillMaxSegs = 0
      pv = await api.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.expected.length, 6, '0=不设限 → 取全部设备记录')
      api.store.settings.animPrefillMaxSegs = -3
      pv = await api.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.expected.length, 6, '负数视为不设限（UI 已拒非法输入，兜底按 0=不设限处理）')
      api.store.settings.animPrefillMaxSegs = 'abc'
      pv = await api.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.expected.length, 6, '非数字视为不设限（NaN 兜底）')
      api.store.settings.animPrefillMaxSegs = 2
      pv = await api.store.routes['/anim/reconcile-preview']()
      assert.deepEqual(pv.expected.map((x) => x.id), ['anim-058', 'anim-059'])
      assert.deepEqual(pv.missing, [58, 59], '设备空清单 → 全 missing')
    } finally {
      api.store.settings.animPrefillMaxSegs = 4
      await r56PutFishBack()
    }
  })

  // ⑧ prefillExpected 兆数上限裁剪：Σsize 超预算丢后续段并计 overQuotaSegs；0=不设限
  await t('R64：prefillExpected 兆数上限裁剪：Σsize 超预算丢后续段并计 overQuotaSegs，0=不设限', async () => {
    const ft = await r56WithFish({ items: [] })
    try {
      api.store.settings.animPrefillMaxMB = 0
      api.store.settings.animPrefillMaxSegs = 0 // 上一用例 finally 复位成 4，这里需同时放开段数
      let pv = await api.store.routes['/anim/reconcile-preview']()
      assert.equal(pv.expected.length, 6, '0=不设限 → 全部 6 段（6×600000=3.6MB，若仍按默认 4MB 也应全收）')
      assert.equal(pv.overQuotaSegs, 0)
      // 段数保持 0=不设限，聚焦兆数维度裁剪
      api.store.settings.animPrefillMaxMB = 2 // 2MB=2097152：600000×3=1.8MB 可装，第 4 段 2.4MB 超限丢弃
      pv = await api.store.routes['/anim/reconcile-preview']()
      assert.deepEqual(pv.expected.map((x) => x.id), ['anim-058', 'anim-059', 'anim-060'])
      assert.equal(pv.overQuotaSegs, 3, '3 段超 2MB 预算（6 段池中余 3 段）')
      assert.equal(pv.expectedBytes, 1800000)
      api.store.settings.animPrefillMaxMB = 1 // 1MB=1048576：首段 600000 可装，后 5 段逐段超限全丢
      pv = await api.store.routes['/anim/reconcile-preview']()
      assert.deepEqual(pv.expected.map((x) => x.id), ['anim-058'])
      assert.equal(pv.overQuotaSegs, 5)
      assert.equal(pv.expectedBytes, 600000)
    } finally {
      api.store.settings.animPrefillMaxMB = 4
      api.store.settings.animPrefillMaxSegs = 4
      await r56PutFishBack()
    }
  })

  await t('R56 retries BUSY at each bounded deadline and stops on disconnect', async () => {
    api.store.settings.deviceId = 'fixture-A'
    const ft = await r56WithFish({ items: [r56HaveItem(58)], nakCmd: CMD.ANIM_UPLOAD_BEGIN })
    const realST = globalThis.setTimeout
    const realCT = globalThis.clearTimeout
    const timers = new Map()
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms < 5000) return realST(fn, ms, ...args)
      const id = {}
      timers.set(id, { fn, ms })
      return id
    }
    globalThis.clearTimeout = (id) => { if (!timers.delete(id)) realCT(id) }
    function scheduled() { return [...timers.entries()] }
    try {
      api.store.settings.animAutoPrefill = true
      exported.link.onStateChange(STATE.ONLINE)
      for (const expected of [5000, 30_000, 120_000, 600_000]) {
        assert.equal(timers.size, 1)
        const [id, { fn, ms }] = scheduled()[0]
        timers.delete(id)
        assert.ok(Math.abs(expected - ms) < 100, String(ms))
        await fn()
      }
      assert.equal(ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_BEGIN).length, 4)
      assert.equal(timers.size, 0)
      exported.link.onStateChange(STATE.ONLINE)
      assert.equal(timers.size, 1)
      await exported.link.disconnect()
      assert.equal(timers.size, 0)
    } finally {
      globalThis.setTimeout = realST
      globalThis.clearTimeout = realCT
      api.store.settings.animAutoPrefill = false
      await r56PutFishBack()
    }
  })

  await t('R56：/anim/webm 成功回 video/webm 二进制；非法 id / 越权 ../.. / 文件缺失全拒', async () => {
    const route = api.store.routes['/anim/webm']
    const headers = {}
    let body = null
    let ended = false
    const res = {
      setHeader: (k, v) => { headers[String(k).toLowerCase()] = v },
      end: (b) => { body = b; ended = true },
    }
    const out = await route({ url: '/anim/webm?id=anim-058' }, res)
    assert.equal(out, undefined, '二进制响应已手写完，返回 undefined（宿主不再重复 send）')
    assert.equal(headers['content-type'], 'video/webm')
    assert.equal(headers['content-length'], String(r56Webm.length))
    assert.equal(headers['cache-control'], 'no-store')
    assert.ok(Buffer.isBuffer(body) && body.equals(r56Webm), '返回原始 webm 字节')
    const expectReject = async (url, re) => {
      body = null; ended = false
      const r = await route({ url }, res)
      assert.equal(r?.ok, false, `${url} 必须被拒：${JSON.stringify(r)}`)
      assert.match(r.message, re)
      assert.equal(ended, false, '拒绝路径不得写二进制体')
      assert.equal(body, null)
    }
    await expectReject('/anim/webm?id=abc', /非法/, '非 anim-NNN 形式')
    await expectReject('/anim/webm?id=../../secret', /非法|越权/, '路径越权（原始）')
    await expectReject('/anim/webm?id=%2E%2E%2F%2E%2E%2Fsecret', /非法|越权/, '路径越权（URL 编码）')
    await expectReject('/anim/webm?id=anim-999', /本地没有 anim-999\.webm/, '文件缺失')
  })

  await t('R56：面板认证预览 JSON 入口回 base64，未构建源也不依赖直链 URL', async () => {
    const route = api.store.routes['/anim/preview']
    const out = await route({ body: { id: 'anim-058' } })
    assert.equal(out.ok, true)
    assert.equal(out.id, 'anim-058')
    assert.equal(out.mime, 'video/webm')
    assert.equal(out.bytes, r56Webm.length)
    assert.ok(Buffer.from(out.data, 'base64').equals(r56Webm), 'base64 预览字节必须与源素材一致')
    const bad = await route({ body: { id: 'anim-999' } })
    assert.equal(bad.ok, false)
    assert.match(bad.message, /本地没有 anim-999\.webm/)
  })

  // 回归：上方素材列表「预览」点了没反应（ui.Btn 不传事件参数，旧回调 e.preventDefault() 抛 TypeError）。
  // 修复为与下方「待预传清单」共用同一套 webm 直链预览（openAnimPreview），并清掉旧 base64 内联预览。
  await t('R56 回归：上方素材列表与待预传清单共用 openAnimPreview（webm 直链，不依赖按钮事件参数）', async () => {
    const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
    assert.match(src, /const openAnimPreview = \(id\) => \{[\s\S]*?anim\/webm\?id=\$\{aid\}/, 'openAnimPreview 必须走 /anim/webm 直链')
    assert.match(src, /onClick: \(\) => openAnimPreview\(item\.id\)/, '上方素材列表按钮必须复用共享 openAnimPreview')
    assert.match(src, /onClick: \(\) => openAnimPreview\(id\)/, '设备已有列表按钮必须复用共享 openAnimPreview')
    assert.match(src, /onClick: \(\) => openAnimPreview\(e\.animId\)/, '待预传清单按钮必须复用共享 openAnimPreview')
    assert.doesNotMatch(src, /onClick: \(e\) => \{ e\.preventDefault\(\); e\.stopPropagation\(\); openAnimPreview/, 'ui.Btn 不传事件参数，禁止再依赖 e')
    assert.doesNotMatch(src, /call\('\/anim\/preview'/, '面板不再调用 base64 预览入口')
    assert.doesNotMatch(src, /setAnimPreview\(/, '旧预览内联状态已清理')
  })

  // 互斥：手动上传/删除/对账共享会话锁，任一进行中时其余路由必须立即拒绝（busy），且零设备帧。
  await t('动画互斥：uploading 或 deleting 进行中 → /anim/upload、/anim/delete、/anim/reconcile-now 均拒绝（busy、零帧）', async () => {
    const ft = await r56WithFish({ items: [] })
    try {
      const beginCount = () => ft.frames.filter((f) => f.cmd === CMD.ANIM_UPLOAD_BEGIN).length
      const delCount = () => ft.frames.filter((f) => f.cmd === CMD.ANIM_DELETE).length
      const b0 = beginCount()
      const d0 = delCount()
      // ① uploading 中
      exported.anim.session.uploading = true
      const up1 = await api.store.routes['/anim/upload']({ body: { id: 'anim-059' } })
      assert.equal(up1.ok, false); assert.equal(up1.busy, true); assert.match(up1.message, /手动上传进行中/)
      const del1 = await api.store.routes['/anim/delete']({ body: { ids: ['anim-058'] } })
      assert.equal(del1.ok, false); assert.equal(del1.busy, true); assert.match(del1.message, /手动上传进行中/)
      const rec1 = await api.store.routes['/anim/reconcile-now']()
      assert.equal(rec1.ok, false); assert.equal(rec1.busy, true); assert.match(rec1.message, /手动上传进行中/)
      assert.equal(beginCount(), b0, '被拒时不得发 0x3C')
      assert.equal(delCount(), d0, '被拒时不得发 0x19 删除')
      exported.anim.session.uploading = false
      // ② deleting 中
      exported.anim.session.deleting = true
      const up2 = await api.store.routes['/anim/upload']({ body: { id: 'anim-059' } })
      assert.equal(up2.ok, false); assert.equal(up2.busy, true); assert.match(up2.message, /删除操作进行中/)
      const del2 = await api.store.routes['/anim/delete']({ body: { ids: ['anim-058'] } })
      assert.equal(del2.ok, false); assert.equal(del2.busy, true); assert.match(del2.message, /删除操作进行中/)
      const rec2 = await api.store.routes['/anim/reconcile-now']()
      assert.equal(rec2.ok, false); assert.equal(rec2.busy, true); assert.match(rec2.message, /删除操作进行中/)
      assert.equal(beginCount(), b0, 'deleting 被拒时不得发 0x3C')
      assert.equal(delCount(), d0, 'deleting 被拒时不得发 0x19')
      exported.anim.session.deleting = false
      // ③ deleting 中 schedulePrefill 也不装防抖弹
      api.store.settings.animAutoPrefill = true
      exported.anim.session.deleting = true
      const realST = globalThis.setTimeout
      const realCT = globalThis.clearTimeout
      const armed = []
      globalThis.setTimeout = (fn, ms) => { armed.push({ fn, ms }); return armed.length }
      globalThis.clearTimeout = () => {}
      try {
        exported.link.onStateChange(STATE.ONLINE)
        assert.equal(armed.filter((x) => x.ms === 5000).length, 0, 'deleting 中 schedulePrefill 不应装防抖弹')
      } finally { globalThis.setTimeout = realST; globalThis.clearTimeout = realCT; exported.anim.session.deleting = false; api.store.settings.animAutoPrefill = false }
    } finally {
      exported.anim.session.uploading = false
      exported.anim.session.deleting = false
      api.store.settings.animAutoPrefill = false
      await r56PutFishBack()
    }
  })

  // 错误提示：批量上传/删除结果必须展示每项失败原因（含设备原始错误/错误码/链路断开/超时），不能只报数量。
  await t('动画错误提示：批量上传失败逐项给出原因与设备原文；动画操作结果含错误码/链路断开标注', async () => {
    const src = await fs.readFile(new URL('../panel.js', import.meta.url), 'utf8')
    assert.match(src, /const animResultReason = \(x\) => \{[\s\S]*?x\.message \|\| raw \|\| '失败'/, '失败原因必须优先取 message、再取设备原文')
    assert.match(src, /if \(x\.offline\) tags\.push\('链路断开'\)/, '必须区分链路断开')
    assert.match(src, /else if \(x\.timeout\) tags\.push\('超时'\)/, '必须区分超时')
    assert.match(src, /tags\.push\('设备原文：' \+ raw\)/, '必须带设备原始错误文本')
    assert.match(src, /批量上传失败 \$\{failed\.length\}\/\$\{results\.length\}：\$\{failText\}/, '批量上传失败必须逐项列出原因而不是只报数量')
    assert.match(src, /animResultReason\(x\)/, '每一项结果渲染也必须走同一失败原因格式')
  })
}

// 清理：还原设置与链路状态
api.store.settings.feedbackMode = 'current'
api.store.settings.serialPort = ''
exported.link._injectTransport = null
await exported.link.disconnect('反馈测试结束')

// ---------- rule / context / 生命周期 ----------

await t('rule 只对 private 生效，且提到 fish_* 与"不谎称"', async () => {
  const fn = api.store.rules[0]
  assert.equal(fn('group'), '')
  const text = fn('private')
  assert.match(text, /fish_ping/)
  assert.match(text, /不要谎称/)
})

await t('context 离线时返回空串（不污染上下文）', async () => {
  assert.equal(api.store.contexts[0](), '')
})

await t('dispose 不抛，且串口资源已释放', async () => {
  await api.store.disposers[0]()
  await api.store.disposers[0]()   // 幂等
  assert.equal(exported.link.state, 'offline')
})

console.log(`\nmodule.test: ${pass} passed`)
await fs.rm(tmpRoot, { recursive: true, force: true })
