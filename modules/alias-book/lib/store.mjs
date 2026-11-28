// 别名簿的存储层：一个 JSON 文件，读写都在 api.dataDir() 里。
// 结构：
//   groups:  { "<群号>": { name, updatedAt, members: [{userId, nickname, card, role, title}] } }
//   aliases: { "<别名>": ["<QQ号>", ...] }   —— 一个别名可以对应多人，不硬猜
// 这里只做「读/写/合并」，不碰网络，方便单测。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 空库。 */
export function emptyStore() {
  return { version: 1, groups: {}, aliases: {} }
}

/** 把外部 JSON 收敛成合法结构：坏字段一律丢弃，绝不因为数据脏就抛错。 */
export function normalizeStore(raw) {
  const base = emptyStore()
  if (!raw || typeof raw !== 'object') return base

  const groups = {}
  const rawGroups = raw.groups && typeof raw.groups === 'object' ? raw.groups : {}
  for (const [gid, g] of Object.entries(rawGroups)) {
    if (!/^\d+$/.test(String(gid)) || !g || typeof g !== 'object') continue
    const members = Array.isArray(g.members) ? g.members : []
    groups[String(gid)] = {
      name: String(g.name || '').slice(0, 80),
      updatedAt: Number(g.updatedAt) || 0,
      members: members
        .filter((m) => m && m.userId)
        .slice(0, 5000)
        .map((m) => ({
          userId: String(m.userId),
          nickname: String(m.nickname || '').slice(0, 60),
          card: String(m.card || '').slice(0, 60),
          role: String(m.role || '').slice(0, 10),
          title: String(m.title || '').slice(0, 40),
        })),
    }
  }

  const aliases = {}
  const rawAliases = raw.aliases && typeof raw.aliases === 'object' ? raw.aliases : {}
  for (const [name, list] of Object.entries(rawAliases)) {
    const key = String(name).trim()
    if (!key) continue
    const ids = (Array.isArray(list) ? list : [list])
      .map((x) => String(x ?? '').trim())
      .filter((x) => /^\d+$/.test(x))
      .slice(0, 20)
    if (!ids.length) continue
    aliases[key.slice(0, 60)] = [...new Set(ids)]
  }

  return { version: 1, groups, aliases }
}

/** 读库；文件不存在或损坏都返回空库（不让模块因为一个坏文件起不来）。 */
export function loadStore(file) {
  try {
    if (!existsSync(file)) return emptyStore()
    return normalizeStore(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return emptyStore()
  }
}

/**
 * 写库：先写临时文件再 rename，避免写一半断电留下半个 JSON。
 * 目录不存在会建。返回 true/false，不抛错（调用方要能继续干活）。
 */
export function saveStore(file, store) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = join(dirname(file), `.${Date.now()}-${Math.random().toString(36).slice(2, 7)}.tmp`)
    writeFileSync(tmp, JSON.stringify(normalizeStore(store), null, 1), 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** 登记一个别名 → QQ 号（幂等；已存在的不会重复）。 */
export function addAlias(store, name, userId) {
  const key = String(name || '').trim().slice(0, 60)
  const id = String(userId ?? '').trim()
  if (!key || !/^\d+$/.test(id)) return { ok: false, message: '别名和 QQ 号都要给（QQ 号得是数字）' }
  const list = store.aliases[key] || []
  if (list.includes(id)) return { ok: true, added: false, list }
  store.aliases[key] = [...list, id].slice(0, 20)
  return { ok: true, added: true, list: store.aliases[key] }
}

/** 删掉一个别名（整条，或只解绑某个人）。 */
export function removeAlias(store, name, userId) {
  const key = String(name || '').trim()
  if (!store.aliases[key]) return { ok: false, message: `没有「${key}」这个别名` }
  if (userId === undefined || userId === null || userId === '') {
    delete store.aliases[key]
    return { ok: true, removed: 'all' }
  }
  const id = String(userId).trim()
  const next = store.aliases[key].filter((x) => x !== id)
  if (next.length === store.aliases[key].length) return { ok: false, message: `「${key}」下面没有 ${id}` }
  if (next.length) store.aliases[key] = next
  else delete store.aliases[key]
  return { ok: true, removed: id }
}

/**
 * 把一个群的成员列表合并进库。
 * 同名群信息以新拉到的为准；不在新列表里的成员会被移除（退群/改名后不残留旧档案）。
 */
export function mergeGroup(store, groupId, groupName, members, now = Date.now()) {
  const gid = String(groupId)
  if (!/^\d+$/.test(gid)) return { ok: false, message: '群号不对' }
  const list = (Array.isArray(members) ? members : [])
    .filter((m) => m && m.user_id)
    .map((m) => ({
      userId: String(m.user_id),
      nickname: String(m.nickname || '').slice(0, 60),
      card: String(m.card || '').slice(0, 60),
      role: String(m.role || '').slice(0, 10),
      title: String(m.title || '').slice(0, 40),
    }))
  store.groups[gid] = {
    name: String(groupName || store.groups[gid]?.name || '').slice(0, 80),
    updatedAt: now,
    members: list.slice(0, 5000),
  }
  return { ok: true, count: list.length, group: store.groups[gid] }
}
