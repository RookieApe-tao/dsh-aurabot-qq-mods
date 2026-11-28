// 查询层：把「一个名字」解析成「可能是谁」。
// 纯函数，不读文件不联网，方便单测。

/** 归一化用于比较的名字：去空格、全角转半角、小写。 */
export function normalizeName(input) {
  return String(input ?? '')
    .trim()
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, '')
    .toLowerCase()
}

/** 成员在库里可以用的所有叫法（昵称 / 群名片 / 头衔）。 */
export function namesOf(member) {
  const out = []
  for (const v of [member?.card, member?.nickname, member?.title]) {
    const s = String(v || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 查一个人。
 * 匹配优先级：QQ 号 > 别名 > 昵称/群名片（精确）> 昵称/群名片（包含）。
 * 命中多人时返回 candidates，让调用方别硬猜。
 *
 * @param {string} query 用户给的线索（名字、别名或 QQ 号）
 * @param {object} store 别名库
 * @param {{groupId?:string}} [opts] 限定群
 * @returns {{ok:true, hits:Array, matchedBy:string}|{ok:false, message:string}}
 */
export function resolve(query, store, opts = {}) {
  const raw = String(query ?? '').trim()
  if (!raw) return { ok: false, message: '要给个名字或 QQ 号' }

  // 1) 纯数字 → 当 QQ 号
  if (/^\d{5,12}$/.test(raw)) {
    const hits = findById(raw, store, opts.groupId)
    if (hits.length) return { ok: true, hits, matchedBy: 'QQ 号' }
    return { ok: false, message: `库里没有 ${raw} 的记录（还没同步过 TA 所在的群？）` }
  }

  const key = normalizeName(raw)

  // 2) 别名精确
  const aliasHit = Object.entries(store.aliases || {}).find(([name]) => normalizeName(name) === key)
  if (aliasHit) {
    const hits = collectByIds(aliasHit[1], store, opts.groupId)
    if (hits.length) return { ok: true, hits, matchedBy: `别名「${aliasHit[0]}」` }
    // 别名登记过，但档案里查无此人（可能退群了）
    return { ok: false, message: `「${raw}」是登记的别名，但档案里没有对应成员（可能退群了）` }
  }

  // 3) 昵称/群名片精确
  const exact = scanMembers(store, opts.groupId, (m) => namesOf(m).some((n) => normalizeName(n) === key))
  if (exact.length) return { ok: true, hits: exact, matchedBy: '昵称' }

  // 4) 包含匹配（只认 2 个字以上的线索，免得「小」命中最一堆人）
  if (key.length >= 2) {
    const fuzzy = scanMembers(store, opts.groupId, (m) => namesOf(m).some((n) => normalizeName(n).includes(key)))
    if (fuzzy.length) return { ok: true, hits: fuzzy, matchedBy: '昵称（相近）' }
  }

  return { ok: false, message: `没查到「${raw}」。可以让我先同步一下 TA 在的群，或者手动记一个别名。` }
}

/** 按 QQ 号在档案里找人。 */
function findById(qq, store, onlyGroupId) {
  return scanMembers(store, onlyGroupId, (m) => String(m.userId) === String(qq))
}

/** 一组 QQ 号 → 档案条目。 */
function collectByIds(ids, store, onlyGroupId) {
  const want = new Set((Array.isArray(ids) ? ids : []).map(String))
  return scanMembers(store, onlyGroupId, (m) => want.has(String(m.userId)))
}

/** 遍历（可选限定群的）成员，返回命中项，带上群号。 */
function scanMembers(store, onlyGroupId, test) {
  const out = []
  const groups = store.groups || {}
  for (const [gid, g] of Object.entries(groups)) {
    if (onlyGroupId && String(gid) !== String(onlyGroupId)) continue
    for (const m of g.members || []) {
      if (test(m)) {
        out.push({
          userId: String(m.userId),
          nickname: m.nickname,
          card: m.card,
          role: m.role,
          title: m.title,
          groupId: String(gid),
          groupName: g.name,
        })
      }
    }
  }
  return out
}

/** 某个 QQ 号在库里的所有叫法（用来告诉用户「她都有哪些别名」）。 */
export function aliasesOf(qq, store) {
  const id = String(qq)
  const out = []
  for (const [name, list] of Object.entries(store.aliases || {})) {
    if (list.map(String).includes(id)) out.push(name)
  }
  return out
}

/** 库里人数/群数概况，给命令和工具做简短汇报。 */
export function stats(store) {
  const groups = Object.values(store.groups || {})
  const people = new Set()
  for (const g of groups) for (const m of g.members || []) people.add(String(m.userId))
  return {
    groups: groups.length,
    members: people.size,
    aliases: Object.keys(store.aliases || {}).length,
    updatedAt: Math.max(0, ...groups.map((g) => Number(g.updatedAt) || 0)),
  }
}
