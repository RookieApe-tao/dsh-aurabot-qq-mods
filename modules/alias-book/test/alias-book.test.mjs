// 别名簿单测：不联网、不需要 Aurabot，`node --test test/` 直接跑。
// 涉及文件的用例都在 os.tmpdir() 里建临时目录，跑完删掉。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  emptyStore, normalizeStore, loadStore, saveStore, addAlias, removeAlias, mergeGroup,
} from '../lib/store.mjs'
import { normalizeName, namesOf, resolve, aliasesOf, stats } from '../lib/lookup.mjs'
import { shouldSync, describeSyncError } from '../lib/sync.mjs'
import { formatResolve, formatHit, formatStock } from '../lib/format.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'alias-book-'))

// ---------- store ----------

test('emptyStore：初始结构齐全', () => {
  const s = emptyStore()
  assert.deepEqual(s.groups, {})
  assert.deepEqual(s.aliases, {})
})

test('normalizeStore：脏数据一律丢弃，不抛错', () => {
  const dirty = {
    groups: {
      123: { name: '群A', updatedAt: 5, members: [{ user_id: 1, userId: '1', nickname: '甲' }, {}, null] },
      abc: { name: '坏群号' },
    },
    aliases: { 糖水: ['3842577096', 'abc'], '  ': ['1'], 空: [] },
  }
  const s = normalizeStore(dirty)
  assert.deepEqual(Object.keys(s.groups), ['123'])
  assert.equal(s.groups['123'].members.length, 1)
  assert.deepEqual(s.aliases['糖水'], ['3842577096'])
  assert.equal(s.aliases['空'], undefined)
  assert.deepEqual(Object.keys(normalizeStore(null).groups), [])
})

test('addAlias：幂等，不重复登记；参数不合法时给原因', () => {
  const s = emptyStore()
  assert.equal(addAlias(s, '糖水', '3842577096').added, true)
  assert.equal(addAlias(s, '糖水', '3842577096').added, false)
  assert.deepEqual(s.aliases['糖水'], ['3842577096'])
  assert.equal(addAlias(s, '', '1').ok, false)
  assert.equal(addAlias(s, '甲', 'abc').ok, false)
})

test('removeAlias：能整条删，也能只解绑一个人', () => {
  const s = emptyStore()
  addAlias(s, '小明', '1')
  addAlias(s, '小明', '2')
  assert.equal(removeAlias(s, '小明', '1').ok, true)
  assert.deepEqual(s.aliases['小明'], ['2'])
  assert.equal(removeAlias(s, '小明').ok, true)
  assert.equal(s.aliases['小明'], undefined)
  assert.equal(removeAlias(s, '没这个').ok, false)
})

test('mergeGroup：以新列表为准，退群的人不残留', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '旧群名', [
    { user_id: 1, nickname: '甲' },
    { user_id: 2, nickname: '乙' },
  ], 1000)
  assert.equal(s.groups['100'].members.length, 2)

  // 第二次少了 2 号（退群），群名也改了
  mergeGroup(s, '100', '新群名', [{ user_id: 1, nickname: '甲改名' }], 2000)
  assert.equal(s.groups['100'].members.length, 1)
  assert.equal(s.groups['100'].members[0].nickname, '甲改名')
  assert.equal(s.groups['100'].name, '新群名')
  assert.equal(s.groups['100'].updatedAt, 2000)
})

test('saveStore / loadStore：往返一致；坏文件返回空库', () => {
  const dir = tmp()
  try {
    const file = join(dir, 'aliases.json')
    const s = emptyStore()
    mergeGroup(s, '100', '群A', [{ user_id: 7, nickname: '丙', card: '三年二班丙' }], 123)
    addAlias(s, '小丙', '7')
    assert.equal(saveStore(file, s), true)
    assert.equal(existsSync(file), true)

    const back = loadStore(file)
    assert.equal(back.groups['100'].members[0].card, '三年二班丙')
    assert.deepEqual(back.aliases['小丙'], ['7'])

    // 坏 JSON
    writeFileSync(file, '{ 不是 json', 'utf8')
    assert.deepEqual(loadStore(file).groups, {})
    // 不存在的文件
    assert.deepEqual(loadStore(join(dir, 'nope.json')).aliases, {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- lookup ----------

test('normalizeName：去空格、全角转半角、小写', () => {
  assert.equal(normalizeName('  梓 晨 '), '梓晨')
  assert.equal(normalizeName('ABC'), 'abc')
  assert.equal(normalizeName('ＡＢＣ'), 'abc')
})

test('namesOf：昵称/群名片/头衔都算叫法，去重', () => {
  assert.deepEqual(namesOf({ nickname: '甲', card: '甲', title: '大佬' }), ['甲', '大佬'])
  assert.deepEqual(namesOf({}), [])
})

test('resolve：QQ 号 / 别名 / 昵称 / 模糊 / 查不到', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [
    { user_id: 1591261865, nickname: '梓晨', card: '', role: 'admin' },
    { user_id: 3842577096, nickname: '糖水', card: '糖水不是水', role: 'member' },
  ], 1)
  addAlias(s, '小糖', '3842577096')

  const byQq = resolve('1591261865', s)
  assert.equal(byQq.ok, true)
  assert.equal(byQq.hits[0].userId, '1591261865')

  const byAlias = resolve('小糖', s)
  assert.equal(byAlias.ok, true)
  assert.equal(byAlias.matchedBy, '别名「小糖」')

  const byCard = resolve('糖水不是水', s)
  assert.equal(byCard.ok, true)
  assert.equal(byCard.hits[0].userId, '3842577096')

  const fuzzy = resolve('糖', s)          // 1 个字不触发模糊 → 查不到
  assert.equal(fuzzy.ok, false)

  const none = resolve('查无此人', s)
  assert.equal(none.ok, false)
  assert.match(none.message, /没查到/)
})

test('resolve：一个名字对上多人时全部返回，交给调用方别猜', () => {
  const s = emptyStore()
  // 都带「小明」但没有一个人就叫「小明」→ 走包含匹配，应该命中两个
  mergeGroup(s, '100', '群A', [
    { user_id: 11111, nickname: '小明A', card: '' },
    { user_id: 22222, nickname: '小明B', card: '' },
  ], 1)
  const r = resolve('小明', s)
  assert.equal(r.ok, true)
  assert.equal(r.hits.length, 2)
})

test('resolve：限定群号只查那个群', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [{ user_id: 11111, nickname: '甲' }], 1)
  mergeGroup(s, '200', '群B', [{ user_id: 22222, nickname: '甲' }], 1)
  const r = resolve('甲', s, { groupId: '200' })
  assert.equal(r.hits.length, 1)
  assert.equal(r.hits[0].userId, '22222')
})

test('aliasesOf / stats：能数出别名和人数', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [{ user_id: 11111, nickname: '甲' }, { user_id: 22222, nickname: '乙' }], 10)
  addAlias(s, '小甲', '11111')
  addAlias(s, '阿甲', '11111')
  assert.deepEqual(aliasesOf('11111', s).sort(), ['小甲', '阿甲'].sort())
  const st = stats(s)
  assert.equal(st.groups, 1)
  assert.equal(st.members, 2)
  assert.equal(st.aliases, 2)
  assert.equal(st.updatedAt, 10)
})

// ---------- sync ----------

test('shouldSync：按间隔判断，0 表示不自动同步', () => {
  const now = 10_000_000_000
  assert.equal(shouldSync({ updatedAt: 0 }, 24, now), true)
  assert.equal(shouldSync({ updatedAt: now - 3600 * 1000 }, 24, now), false)
  assert.equal(shouldSync({ updatedAt: now - 25 * 3600 * 1000 }, 24, now), true)
  assert.equal(shouldSync({ updatedAt: 0 }, 0, now), false)
})

test('describeSyncError：常见错误翻成人话', () => {
  assert.match(describeSyncError(new Error('not found')), /不在这个群/)
  assert.match(describeSyncError(new Error('forbidden 403')), /没权限/)
  assert.match(describeSyncError(new Error('timeout')), /没响应/)
  assert.equal(describeSyncError(new Error('')), '同步失败：未知错误')
})

// ---------- format ----------

test('formatResolve：只命中一个人时说清是谁、在哪、别名', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [{ user_id: '11111', nickname: '甲', role: 'admin', title: '老大' }], 1)
  addAlias(s, '小甲', '11111')
  const r = resolve('小甲', s)
  const text = formatResolve(r, s)
  assert.match(text, /是「甲」——QQ 11111/)
  assert.match(text, /身份：管理员（头衔「老大」）/)
  assert.match(text, /在：「群A」/)
  assert.match(text, /别名：小甲/)
})

test('formatResolve：多人时编号列出，不硬猜', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [
    { user_id: '11111', nickname: '小明A', role: 'member' },
    { user_id: '22222', nickname: '小明B', role: 'member' },
    { user_id: '33333', nickname: '小明C', role: 'member' },
  ], 1)
  const r = resolve('小明', s)
  const text = formatResolve(r, s, { max: 2 })
  assert.match(text, /查到 3 个可能的人/)
  assert.match(text, /1\. /)
  assert.match(text, /还有 1 个/)
})

test('formatResolve：同一个人跨两个群只算一个人', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [{ user_id: '11111', nickname: '甲', role: 'member' }], 1)
  mergeGroup(s, '200', '群B', [{ user_id: '11111', nickname: '甲', role: 'owner' }], 1)
  const r = resolve('11111', s)
  const text = formatResolve(r, s)
  assert.match(text, /是「甲」——QQ 11111/)
  assert.match(text, /群A/)
  assert.match(text, /群B/)
})

test('formatResolve：查不到时把原因带出来', () => {
  const s = emptyStore()
  const r = resolve('查无此人', s)
  assert.match(formatResolve(r, s), /没查到/)
})

test('formatHit / formatStock：简介和概况不崩', () => {
  const s = emptyStore()
  mergeGroup(s, '100', '群A', [{ user_id: '11111', nickname: '壬', role: 'owner' }], 7)
  const hit = resolve('11111', s).hits[0]
  assert.match(formatHit(hit, s), /壬（11111）/)
  const stock = formatStock(s, stats(s))
  assert.match(stock, /1 个人/)
  assert.match(stock, /最近同步/)
})
