// 群友别名簿：记住群友是谁，私聊里也能答上「梓晨是谁」。
// 这里只放定义和接线；存储/查询/同步/输出都在 lib/ 里。
import { join } from 'node:path'
import { loadStore, saveStore, addAlias, removeAlias } from './lib/store.mjs'
import { resolve, stats } from './lib/lookup.mjs'
import { syncGroup, shouldSync } from './lib/sync.mjs'
import { formatResolve, formatStock } from './lib/format.mjs'

export default {
  id: 'alias-book',
  name: '群友别名簿',
  version: '1.0.0',
  api: 1,
  description: '把群成员列表和昵称/群名片/自定义别名存在本地，能回答「梓晨是谁」「糖水是哪个」。只读本机 OneBot 的群成员列表，不联网。',

  defaults: {
    autoSyncHours: 24,
    maxCandidates: 5,
  },
  settings: [
    { key: 'autoSyncHours', label: '自动同步间隔（小时）', type: 'number', min: 0, max: 720, step: 1, hint: '当前群里有人说话时，距上次同步超过这个时长就自动刷新一次成员列表。填 0 就只在手动 /同步群 时更新。默认 24。' },
    { key: 'maxCandidates', label: '同名时最多列几个人', type: 'number', min: 1, max: 20, step: 1, hint: '一个名字对上好几个人时，列前几个让人挑。默认 5。' },
  ],

  setup(api) {
    // 数据文件放 api.dataDir()（模块自己的数据目录），不写进模块文件夹
    const file = () => join(api.dataDir(), 'aliases.json')
    const settings = () => api.settings() || {}

    /** 读库 → 改 → 写库，统一入口，避免各处重复。 */
    const withStore = (fn) => {
      const store = loadStore(file())
      const out = fn(store)
      saveStore(file(), store)
      return out
    }

    /** 查一次并格式化。 */
    const look = (query, groupId) => {
      const store = loadStore(file())
      const r = resolve(query, store, { groupId })
      return { ok: r.ok, text: formatResolve(r, store, { max: settings().maxCandidates }) }
    }

    /** 同步一个群，顺便汇报。 */
    const syncOne = async (groupId) => {
      const store = loadStore(file())
      const r = await syncGroup(api.onebot, store, groupId)
      if (!r.ok) return { ok: false, text: r.message }
      saveStore(file(), store)
      const s = stats(store)
      return { ok: true, text: `同步好了：群「${r.groupName || r.count}」在册 ${r.count} 人。\n${formatStock(store, s)}` }
    }

    // ---- 工具：她什么时候用自己判断 ----
    api.tool(({ chat, sessionId }) => {
      if (chat.kind === 'system') return []
      const tools = [
        api.defineTool({
          name: 'who_is',
          description:
            '查一个人是谁：支持 QQ 号、昵称、群名片、自定义别名（比如「梓晨」「糖水」）。' +
            '有人问「你知道 XX 是谁吗」「XX 是哪个」「这个人是谁」时用。私聊也能用（档案存在本地）。',
          properties: {
            query: { type: 'string', description: '名字、别名或 QQ 号' },
          },
          required: ['query'],
          execute: async ({ query }) => {
            const r = look(query)
            return r.ok ? { ok: true, message: r.text } : { ok: false, message: r.text }
          },
        }),
        api.defineTool({
          name: 'remember_alias',
          description:
            '给某个人记一个别名（比如把「糖水」记到 QQ 3842577096 上），以后用这个别名就能查到 TA。' +
            '别人自我介绍「我叫 XX」、或者群里习惯叫某人某个外号时用。',
          properties: {
            userId: { type: 'string', description: 'QQ 号（纯数字）' },
            alias: { type: 'string', description: '要记的别名 / 外号' },
          },
          required: ['userId', 'alias'],
          execute: async ({ userId, alias }) => {
            const r = withStore((store) => addAlias(store, alias, userId))
            if (!r.ok) return { ok: false, message: r.message }
            return {
              ok: true,
              message: r.added
                ? `记住了：以后「${alias}」就是 ${userId}`
                : `「${alias}」本来就在 ${userId} 名下`,
            }
          },
        }),
      ]

      // 群里：多给一个「把这个群的成员同步一下」的工具，她自己判断要不要刷
      if (chat.kind === 'group' && chat.groupId) {
        tools.push(api.defineTool({
          name: 'sync_group_members',
          description: '把这个群的成员列表同步进别名簿（拉最新昵称/群名片/身份）。群里人很多、档案太旧时用。',
          properties: {},
          execute: async () => {
            const r = await syncOne(chat.groupId)
            return r.ok ? { ok: true, message: r.text } : { ok: false, message: r.text }
          },
        }))
      }
      return tools
    })

    // ---- 命令：主人手动管 ----
    api.command({
      name: '别名',
      aliases: ['查别名', 'who'],
      desc: '查谁是谁：/别名 糖水；记别名：/别名 加 糖水 3842577096；删别名：/别名 删 糖水',
      run: async (arg, msg) => {
        const text = String(arg || '').trim()
        if (!text) return '用法：/别名 名字 ｜ /别名 加 名字 QQ号 ｜ /别名 删 名字 [QQ号] ｜ /别名 概况'
        const parts = text.split(/\s+/).filter(Boolean)
        const head = parts[0]

        if (head === '概况' || head === '统计') {
          const store = loadStore(file())
          return formatStock(store, stats(store))
        }

        if (head === '加' || head === 'add') {
          if (parts.length < 3) return '用法：/别名 加 名字 QQ号'
          const r = withStore((store) => addAlias(store, parts[1], parts[2]))
          return r.ok ? (r.added ? `记住了：以后「${parts[1]}」就是 ${parts[2]}` : `「${parts[1]}」本来就在 ${parts[2]} 名下`) : r.message
        }

        if (head === '删' || head === 'remove') {
          if (parts.length < 2) return '用法：/别名 删 名字 [QQ号]'
          const r = withStore((store) => removeAlias(store, parts[1], parts[2]))
          return r.ok ? (r.removed === 'all' ? `删掉了别名「${parts[1]}」` : `把 ${r.removed} 从「${parts[1]}」解绑了`) : r.message
        }

        const r = look(text, msg?.groupId)
        return r.text
      },
    })

    api.command({
      name: '同步群',
      aliases: ['同步成员'],
      desc: '把这个群的成员列表同步进别名簿：/同步群 [群号]（不填就是当前群）',
      run: async (arg, msg) => {
        const gid = String(arg || '').trim() || String(msg?.groupId || '')
        if (!/^\d+$/.test(gid)) return '用法：/同步群 [群号]，在群里用可以不带群号'
        const r = await syncOne(gid)
        return r.text
      },
    })

    // ---- 自动同步：群里有人说话、且档案超过设定时长时，顺手刷一次 ----
    api.on('activity', async (ev) => {
      try {
        if (!ev || ev.kind !== 'in' || !String(ev.chatId || '').startsWith('group:')) return
        const hours = Number(settings().autoSyncHours)
        if (!Number.isFinite(hours) || hours <= 0) return
        const gid = String(ev.chatId).slice('group:'.length)
        if (!/^\d+$/.test(gid)) return
        const store = loadStore(file())
        if (!shouldSync(store.groups[gid], hours)) return
        await syncGroup(api.onebot, store, gid)
        saveStore(file(), store)
        api.log.info(`别名簿：自动同步群 ${gid}（${hours} 小时间隔）`)
      } catch (error) {
        api.log.warn?.('别名簿自动同步出错：' + String(error?.message || error))
      }
    })

    // ---- 规则：让她知道有这个本事 ----
    api.rule(() => '你会认人：有人问「XX 是谁」「你知道 XX 吗」「XX 是哪个」时，用 who_is 查（支持 QQ 号、昵称、群名片、别名）。别人自我介绍或者群里叫某人外号时，可以用 remember_alias 记下来。查不到就老实说查不到，别编一个身份糊弄人。')
  },
}
