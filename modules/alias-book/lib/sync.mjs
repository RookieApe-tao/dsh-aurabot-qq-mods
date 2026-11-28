// 同步层：从本机 OneBot 网关拉群成员列表，交给 store 合并。
// 只调 api.onebot()（本机 → SnowLuma），不访问任何外部网址。

import { mergeGroup } from './store.mjs'

/**
 * 拉一个群的全部成员。
 * @param {(action:string, params:object)=>Promise<any>} call api.onebot
 * @param {string|number} groupId
 */
export async function fetchGroupMembers(call, groupId) {
  const gid = Number(String(groupId ?? '').trim())
  if (!Number.isInteger(gid) || gid <= 0) {
    return { ok: false, message: '群号不对：需要一个正整数' }
  }
  try {
    const list = await call('get_group_member_list', { group_id: gid })
    if (!Array.isArray(list)) {
      return { ok: false, message: '协议端没返回成员列表（可能不在这个群，或者没权限）' }
    }
    return { ok: true, members: list }
  } catch (error) {
    return { ok: false, message: describeSyncError(error) }
  }
}

/** 拉群名（失败不影响同步，只是少了群名）。 */
export async function fetchGroupName(call, groupId) {
  try {
    const info = await call('get_group_info', { group_id: Number(groupId), no_cache: true })
    return String(info?.group_name || info?.name || '').trim()
  } catch {
    return ''
  }
}

/**
 * 同步一个群：拉成员 + 群名 → 合并进库。
 * @returns {Promise<{ok:true, count:number, groupName:string}|{ok:false, message:string}>}
 */
export async function syncGroup(call, store, groupId, now = Date.now()) {
  const members = await fetchGroupMembers(call, groupId)
  if (!members.ok) return members
  const groupName = await fetchGroupName(call, groupId)
  const merged = mergeGroup(store, groupId, groupName, members.members, now)
  if (!merged.ok) return { ok: false, message: merged.message }
  return { ok: true, count: merged.count, groupName: merged.group.name }
}

/** 把同步错误翻成人话。 */
export function describeSyncError(error) {
  const msg = String(error?.message ?? '').trim() || String(error ?? '').trim()
  if (!msg || msg === 'Error') return '同步失败：未知错误'
  if (/not\s*found|不存在|no such/i.test(msg)) return '同步失败：机器人不在这个群'
  if (/permission|权限|forbidden|403/i.test(msg)) return '同步失败：协议端没权限读这个群的成员（机器人得是群成员）'
  if (/timeout|timed?\s*out|超时/i.test(msg)) return '同步失败：协议端没响应，等会儿再试'
  return `同步失败：${msg.slice(0, 120)}`
}

/**
 * 该不该自动同步：距上次同步超过 intervalHours 就同步。
 * @returns {boolean}
 */
export function shouldSync(group, intervalHours, now = Date.now()) {
  const hours = Number(intervalHours)
  if (!Number.isFinite(hours) || hours <= 0) return false
  const last = Number(group?.updatedAt) || 0
  if (!last) return true
  return now - last > hours * 3600 * 1000
}
