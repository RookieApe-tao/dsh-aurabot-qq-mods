// 输出层：把查询结果拼成给她看的文字。纯函数。

import { aliasesOf } from './lookup.mjs'

const ROLE_TEXT = { owner: '群主', admin: '管理员', member: '成员' }

function roleText(role) {
  const r = String(role || '').trim()
  return ROLE_TEXT[r] || ''
}

function timeText(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 一个人的一行简介：昵称（群名片）+ 身份 + 所在群。 */
export function formatHit(hit, store) {
  const name = String(hit.card || hit.nickname || '').trim() || hit.userId
  const role = roleText(hit.role)
  const extra = []
  if (role) extra.push(role)
  if (hit.title) extra.push(`头衔「${hit.title}」`)
  const aliasNames = store ? aliasesOf(hit.userId, store) : []
  if (aliasNames.length) extra.push(`别名：${aliasNames.join('、')}`)
  const where = hit.groupName ? `（在「${hit.groupName}」）` : ''
  const tail = extra.length ? ` — ${extra.join(' · ')}` : ''
  return `${name}（${hit.userId}）${where}${tail}`
}

/**
 * 把 resolve() 的结果拼成一段话。
 * 命中多人时不硬猜，列出来让用户挑。
 */
export function formatResolve(result, store, opts = {}) {
  const max = Math.max(1, Number(opts.max) || 5)
  if (!result?.ok) return result?.message || '没查到'
  const hits = Array.isArray(result.hits) ? result.hits : []
  if (!hits.length) return '没查到'

  // 同一个人可能在多个群：按 QQ 号去重，群名合并显示
  const byId = new Map()
  for (const h of hits) {
    if (!byId.has(h.userId)) byId.set(h.userId, { ...h, groups: [] })
    const item = byId.get(h.userId)
    if (h.groupName && !item.groups.includes(h.groupName)) item.groups.push(h.groupName)
  }
  const uniq = [...byId.values()]

  if (uniq.length === 1) {
    const h = uniq[0]
    const name = String(h.card || h.nickname || '').trim() || h.userId
    const lines = [`是「${name}」——QQ ${h.userId}`]
    const role = roleText(h.role)
    if (role) lines.push(`身份：${role}${h.title ? `（头衔「${h.title}」）` : ''}`)
    if (h.groups.length) lines.push(`在：${h.groups.map((g) => `「${g}」`).join('、')}`)
    const aliasNames = store ? aliasesOf(h.userId, store) : []
    if (aliasNames.length) lines.push(`别名：${aliasNames.join('、')}`)
    if (result.matchedBy) lines.push(`（按${result.matchedBy}匹配到的）`)
    return lines.join('\n')
  }

  const shown = uniq.slice(0, max)
  const lines = [`查到 ${uniq.length} 个可能的人，别猜，问清楚是哪个：`]
  shown.forEach((h, i) => lines.push(`${i + 1}. ${formatHit(h, store)}`))
  if (uniq.length > shown.length) lines.push(`……还有 ${uniq.length - shown.length} 个`)
  return lines.join('\n')
}

/** 同步/概况这类一句话汇报。 */
export function formatStock(store, stats) {
  const s = stats || { groups: 0, members: 0, aliases: 0, updatedAt: 0 }
  const parts = [`档案里现在有 ${s.members} 个人、${s.groups} 个群、${s.aliases} 个别名`]
  const at = timeText(s.updatedAt)
  if (at) parts.push(`最近同步：${at}`)
  if (s.groups) {
    const names = Object.values(store?.groups || {}).map((g) => g.name).filter(Boolean).slice(0, 5)
    if (names.length) parts.push(`群：${names.map((n) => `「${n}」`).join('、')}`)
  }
  return parts.join('\n')
}
