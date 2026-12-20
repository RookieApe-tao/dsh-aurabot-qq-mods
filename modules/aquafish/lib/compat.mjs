// 双版本兼容层 v2 —— 让同一份模块代码在 AuraBot v1 / v2 都能跑
//（与 family-tasks / mg 同款，aquafish 额外补了 ownerChat 透传）
//
// v1：export default { id, setup(api) }  —— 插件直接给 api
// v2：export function apply(ctx, config) —— cordis 给 ctx
//
// 这个文件把 v2 的 ctx 翻成 v1 的 api 面。模块内部只认这个面。

import { join } from 'node:path'

export function detect(input) {
  if (!input || typeof input !== 'object') return 'unknown'
  if (['harness', 'instanceId', 'apiVersion'].filter((k) => k in input).length >= 2) return 'v2'
  if (['settings', 'saveSettings', 'dataDir'].filter((k) => typeof input[k] === 'function').length >= 2) return 'v1'
  return 'unknown'
}

function fromCtx(ctx, options = {}) {
  const log = ctx.logger || console
  const id = options.id || 'module'
  const dataRoot = options.dataDir || ctx.baseDir || join(process.cwd(), 'data', id)

  let cache = null
  const settings = () => {
    if (cache) return cache
    let own = {}
    try { own = ctx.config || {} } catch { own = {} }
    cache = { ...(options.defaults || {}), ...own }
    return cache
  }
  const saveSettings = (patch) => {
    cache = { ...settings(), ...patch }
    try { if (typeof ctx.updateConfig === 'function') ctx.updateConfig(patch) }
    catch (e) { log.warn?.(`[${id}] 设置写入失败: ` + e.message) }
  }

  const cleanups = []
  const pendingRoutes = []
  const track = (fn) => { if (typeof fn === 'function') cleanups.push(fn); return fn }
  const svc = (name) => { try { return ctx.get(name) } catch { return undefined } }

  const api = {
    __version: 2,
    log: {
      info: (...a) => log.info?.(...a),
      warn: (...a) => log.warn?.(...a),
      error: (...a) => log.error?.(...a),
      debug: (...a) => log.debug?.(...a),
    },
    settings,
    saveSettings,
    dataDir: (...p) => join(dataRoot, ...p),
    dir: dataRoot,
    defaults: options.defaults || {},

    // 配置：v1 里 setConfig(整份) / config 是只读快照
    config: () => { try { return ctx.config || {} } catch { return {} } },
    setConfig: (patch) => {
      cache = { ...settings(), ...patch }
      try { if (typeof ctx.updateConfig === 'function') ctx.updateConfig(patch) }
      catch (e) { log.warn?.(`[${id}] setConfig 失败: ` + e.message) }
    },

    // v1 的 lazy 返回 lazyProxy（属性访问时才取服务，方法自动绑定），不是函数。
    // 模块里写 const memory = api.lazy('memory') 然后 memory.add(...)，所以这里必须
    // 返回一个属性转发的代理。避坑清单：api.use 拿原始引用，api.lazy 拿延迟代理，不能混。
    use: (name) => svc(name),
    lazy: (name) => new Proxy({}, {
      get: (_t, prop) => {
        const target = svc(name)
        if (!target) return undefined
        const v = target[prop]
        return typeof v === 'function' ? v.bind(target) : v
      },
      has: (_t, prop) => {
        const target = svc(name)
        return !!target && prop in target
      },
    }),
    has: (name) => { try { return ctx.has(name) } catch { return false } },

    on: (event, handler) => {
      try { return track(ctx.on(event, handler)) }
      catch (e) { log.warn?.(`[${id}] 事件挂不上 ${event}: ` + e.message) }
    },

    onDispose: (fn) => {
      // v1 是注册收尾；v2 靠返回值，这里先记下，dispose 时统一跑
      if (typeof fn === 'function') cleanups.push(fn)
    },

    rule: (fn) => {
      try { if (typeof ctx.rule === 'function') return ctx.rule(fn) }
      catch (e) { log.warn?.(`[${id}] 规则挂不上: ` + e.message) }
    },

    page: (def) => {
      try { if (typeof ctx.page === 'function') return ctx.page(def) }
      catch (e) { log.warn?.(`[${id}] 面板挂不上: ` + e.message) }
    },

    tool: (def) => {
      try { if (typeof ctx.tool === 'function') return ctx.tool(def) }
      catch (e) { log.warn?.(`[${id}] 工具挂不上: ` + e.message) }
    },

    defineTool: (def) => {
      try { if (typeof ctx.defineTool === 'function') return ctx.defineTool(def) }
      catch (e) { log.warn?.(`[${id}] defineTool 失败: ` + e.message) }
      return def
    },

    command: (n, def) => {
      try {
        if (typeof ctx.command !== 'function') return
        const c = ctx.command(n)
        if (def?.description) c.description(def.description)
        if (def?.action) c.action(def.action)
        return c
      } catch (e) { log.warn?.(`[${id}] 指令挂不上 ${n}: ` + e.message) }
    },

    // v1 的 api.route 不区分 GET/POST（单一 handler，内部读 body）
    // v2 的 server 要按方法注册，所以同一个路径同时注册 get/post/put/patch
    route: (path, handler, opts) => { pendingRoutes.push([path, handler, opts]) },

    // ── 发消息 ────────────────────────────────────────────
    send: (room, text, options) => {
      const r = String(room || '')
      try {
        if (typeof ctx.deliver === 'function') return ctx.deliver(r, String(text ?? ''), options)
        if (typeof ctx.sendText === 'function') return ctx.sendText(r, String(text ?? ''))
        return Promise.reject(new Error('v2 没有发送接口'))
      } catch (e) { return Promise.reject(e) }
    },
    sendText: (room, text, ...rest) => {
      try {
        if (typeof ctx.sendText === 'function') return ctx.sendText(String(room || ''), String(text ?? ''), ...rest)
        return api.send(room, text)
      } catch (e) { return Promise.reject(e) }
    },
    sendSegments: (room, elements, ...rest) => {
      try {
        if (typeof ctx.sendSegments === 'function') return ctx.sendSegments(String(room || ''), elements, ...rest)
        return Promise.reject(new Error('v2 没有 sendSegments'))
      } catch (e) { return Promise.reject(e) }
    },
    sendImage: (room, file, ...rest) => {
      try {
        if (typeof ctx.sendImage === 'function') return ctx.sendImage(String(room || ''), file, ...rest)
        return Promise.reject(new Error('v2 没有 sendImage'))
      } catch (e) { return Promise.reject(e) }
    },
    sendFile: (room, file, name) => {
      try {
        if (typeof ctx.sendFile === 'function') return ctx.sendFile(String(room || ''), file, name)
        return Promise.reject(new Error('v2 没有 sendFile'))
      } catch (e) { return Promise.reject(e) }
    },
    // 语音：v2 没单独口子，降级成发文件
    sendVoiceFile: (room, file, name) => {
      try {
        if (typeof ctx.sendFile === 'function') return ctx.sendFile(String(room || ''), file, name)
        return Promise.reject(new Error('v2 没有语音发送接口'))
      } catch (e) { return Promise.reject(e) }
    },

    // v1 的 reply：回当前消息
    reply: (target, content, options) => api.send(target?.chatId || target?.room || target, content, options),

    // ask = 发出去（v2 没有等待回答的语义）
    ask: (room, text) => api.send(room, text),

    // 主动说话
    proactive: (() => {
      const p = ctx.proactive || {}
      return {
        available: !!p.available,
        submit: (input) => { try { return p.submit?.(input) } catch { return undefined } },
        statusOf: (x) => { try { return p.statusOf?.(x) } catch { return undefined } },
      }
    })(),

    // 想事情
    think: (prompt, opts) => {
      try {
        if (ctx.background?.think) return ctx.background.think(prompt, opts)
        return Promise.reject(new Error('v2 没有 think'))
      } catch (e) { return Promise.reject(e) }
    },

    // 主人判断：v1 是 ctx.owner()；v2 没有这个口子，等价的是 chat 门面的
    // ctx.chat.owner()（chat-facade.ts:72）。authorise 第③道靠它兜底，
    // 缺了 v2 下所有主人操作都会被拒。
    isOwner: (userId) => {
      try {
        const o = typeof ctx.owner === 'function' ? ctx.owner()
          : (typeof ctx.chat?.owner === 'function' ? String(ctx.chat.owner() || '') : '')
        return !!o && String(o) === String(userId)
      } catch { return false }
    },
    owner: () => {
      try {
        if (typeof ctx.owner === 'function') return ctx.owner()
        if (typeof ctx.chat?.owner === 'function') return String(ctx.chat.owner() || '')
        return ''
      } catch { return '' }
    },

    // v1 的 ownerChat()：主人私聊路由（模块反馈通道用）。v2 没有同名口子时给空串，
    // 模块侧对空串已有「直接跳过不报错」的降级。
    ownerChat: () => {
      try {
        if (typeof ctx.ownerChat === 'function') return String(ctx.ownerChat() || '')
        return ''
      } catch { return '' }
    },

    // onebot：v1 的底层网关句柄，v2 没暴露
    onebot: null,

    // 定时
    every: (ms, fn, label) => {
      try { if (typeof ctx.every === 'function') return track(ctx.every(ms, fn, label)) }
      catch (e) { log.warn?.(`[${id}] 定时挂不上: ` + e.message) }
    },
    later: (ms, fn) => {
      try { if (typeof ctx.later === 'function') return track(ctx.later(ms, fn)) }
      catch (e) { log.warn?.(`[${id}] 延时挂不上: ` + e.message) }
    },

    // ── 人格注入 ──────────────────────────────────────────
    // v1 的 api.context(entry)：往系统提示词里补一段，entry 收 ({chat, sessionId}) 返回字符串
    // v2 的对应面是 ctx.prompt(fn)：注册一个提示词补充函数
    context: (entry) => {
      try {
        if (typeof ctx.prompt === 'function') {
          const wrapped = typeof entry === 'function'
            ? (args) => {
                try { return entry({ chat: args?.chat, sessionId: args?.sessionId || args?.room }) }
                catch (e) { log.warn?.(`[${id}] context 回调出错: ` + e.message); return '' }
              }
            : () => String(entry ?? '')
          return track(ctx.prompt(wrapped))
        }
        log.warn?.(`[${id}] v2 没有 prompt 注入口`)
      } catch (e) { log.warn?.(`[${id}] context 挂不上: ` + e.message) }
    },

    // v2 的人格：ctx.persona.current()
    persona: {
      current: () => { try { return ctx.persona?.current?.() || '' } catch { return '' } },
      look: (sessionId) => { try { return ctx.persona?.look?.(sessionId) } catch { return null } },
    },

    // v1 的 api.core.hub：宿主中枢。v2 的等价口是 ctx.turnFromOwner
    // （kernel/api.ts:494-495）与 chat 门面（chat-facade.ts HUB_METHODS：
    // turnSenders/sessions/runSystemTurn 都透传 hub）。authorise 第②道和
    // /feedback/ensure-session 都依赖它；缺了 v2 下主人会话会被判非主人。
    core: {
      http: {
        query: (req) => { try { return ctx.server?.query?.(req) || {} } catch { return {} } },
        body: async (req) => { try { return (await ctx.server?.body?.(req)) || {} } catch { return {} } },
        raw: (req) => { try { return ctx.server?.raw?.(req) } catch { return undefined } },
      },
      dsh: () => { try { return ctx.harness } catch { return undefined } },
      hub: {
        turnSendersAllOwner: (sessionId) => {
          try { return ctx.turnFromOwner?.(sessionId) === true } catch { return false }
        },
        turnSenders: (sessionId) => {
          try { return ctx.chat?.turnSenders?.(sessionId) || [] } catch { return [] }
        },
        sessions: () => {
          try { return ctx.chat?.sessions?.() || {} } catch { return {} }
        },
        runSystemTurn: (name, title, prompt, opts) => {
          try { return ctx.chat?.runSystemTurn?.(name, title, prompt, opts) }
          catch (e) { return Promise.reject(e) }
        },
      },
      // v1 的 api.core.personas.current()
      personas: {
        current: () => { try { return ctx.persona?.current?.() || '' } catch { return '' } },
      },
      // v1 的 api.core.modules.builtinOff()/rules()
      modules: {
        builtinOff: () => new Set(),
        rules: () => [],
      },
    },

    // v1 的 api.lib(path) 读插件内部源码 —— v2 没有这条路，返回空对象让模块降级
    lib: (path) => {
      log.warn?.(`[${id}] v2 拿不到插件内部源码 ${path}，返回空`)
      return new Proxy({}, {
        get: (_t, k) => {
          // 常见的几个函数给个安全占位，避免模块 head 就炸
          if (k === 'rulesText') return () => ''
          if (k === 'defineTool') return (x) => x
          if (k === 'str') return () => ({})
          if (k === 'int') return () => ({})
          if (k === 'profileToolVisible') return () => false
          if (k === 'profilePermits') return () => false
          if (k === 'registerSecretField') return () => {}
          return undefined
        },
      })
    },
    dsh: () => { try { return ctx.harness } catch { return undefined } },
    version: () => { try { return ctx.version || '' } catch { return '' } },

    // 注册收尾
    __flush() {
      let ok = 0
      let bad = 0
      for (const [path, handler, opts] of pendingRoutes.splice(0)) {
        try {
          const server = ctx.server
          if (!server || typeof server.get !== 'function') throw new Error('ctx.server 不可用')
          // v1 的 handler 收 (req) 返回对象；v2 收 (req, res)
          const wrap = async (req, res) => {
            const out = await handler(req, res)
            if (out !== undefined && res && typeof res.send === 'function') res.send(out)
            return out
          }
          // v1 路由不分方法，v2 要给每个方法都注册一遍
          const methods = ['get', 'post', 'put', 'patch']
          let registered = 0
          for (const m of methods) {
            const fn = server[m]
            if (typeof fn !== 'function') continue
            try { fn.call(server, path, wrap, opts || {}); registered++ } catch {}
          }
          if (registered) ok++
          else throw new Error('没有可用的注册方法')
        } catch (e) {
          bad++
          log.warn?.(`[${id}] 路由挂不上 ${path}: ` + e.message)
        }
      }
      return { ok, bad }
    },
    __dispose() {
      for (const off of cleanups.splice(0)) { try { off() } catch {} }
    },
  }

  return api
}

export function compat(input, options) {
  if (detect(input) === 'v2') return fromCtx(input, options)
  input.__version = input.__version || 1
  input.__flush = () => ({ ok: 0, bad: 0 })
  input.__dispose = () => {}
  return input
}

// v2 的标准 apply 包装
export async function runCompat(ctx, config, def) {
  const api = compat(ctx, { id: def.id, defaults: def.defaults })

  // 3.0 的写接口靠 globalThis.aurabot.version 判宿主版本（怕 1.2.x 无来源校验）。
  // v2 没有这个全局，会被判成"未知"、写全挡。补上真版本，让写接口按
  // v2 自己的 access:'panel' 机制放行（routes.ts 有 routeAccess 来源校验）。
  if (detect(ctx) === 'v2') {
    const g = globalThis
    const ver = typeof ctx.version === 'string' ? ctx.version : ''
    if (!g.aurabot || typeof g.aurabot !== 'object') g.aurabot = {}
    if (!g.aurabot.version) g.aurabot.version = ver || '2.0.0'
  }

  let out
  try {
    out = await def.setup(api, config)
  } catch (e) {
    api.log?.error?.(`[${def.id}] setup 失败: ` + e.message + ' | ' + String(e.stack || '').split('\n')[1])
    throw e
  }
  const { ok, bad } = api.__flush()
  api.log?.info?.(`[${def.id}] 已挂到 v2｜路由 ${ok} 成功 / ${bad} 失败`)
  // v2 的 dispose 契约：create.ts 只调 exports?.dispose?.()，裸返回函数
  // 永远不会被调，串口/ws 句柄会泄漏。必须返回 { dispose } 形态。
  const dispose = () => {
    try { out?.dispose?.() } catch {}
    api.__dispose()
  }
  return { dispose }
}
