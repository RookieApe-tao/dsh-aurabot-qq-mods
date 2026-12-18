import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { Wake } from '../lib/wake.mjs'

const calls = [], notes = []
const cfg = { transport: 'ws', wakeEnabled: true }
let extra = Buffer.of(0,87,75,2,0,0)
const link = { isOnline: true, transport: { kind: 'ws' },
  async request(cmd, payload, opts) {
    assert.equal(cmd, 0x28)
    assert(opts.stillValid())
    calls.push(payload)
    return { ok: true, payload: payload.length === 1 ? extra : payload.length ? Buffer.of(0) : probe }
  } }
let probe = Buffer.of(0), child
const turns = []
const wake = new Wake(link, (pcm, turn) => { notes.push(pcm); turns.push(turn) }, () => {
  child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} })
  return child
})
const ready = async () => {
  wake.sync(cfg)
  child.stdout.write('ready\n')
  await wait(5)
}
wake.sync({})
wake.sync({ ...cfg, transport: 'serial' })
wake.sync({ ...cfg, wakeWord: '1234' })
assert.equal(child, undefined)
wake.sync(cfg)
child.emit('error', new Error())
assert.equal(calls.length, 0)
wake.stop()
await ready()
assert.equal(calls.length, 1)
assert.match(wake.status, /探测/)
wake.stop()
probe = Buffer.of(0, 87, 75, 1, 0, 0)
await ready()
try {
  const sid = calls.at(-1).readUInt16LE(1)
  assert.deepEqual(calls[2], Buffer.of(2))
  const ui = () => calls.filter(p => p.length===5).map(p=>[p[0],p.readUInt16LE(1),p.readUInt16LE(3)])
  child.stdout.write('0 hit\n0 timeout\n')
  assert.deepEqual(ui(), [[2,sid,1],[4,sid,1]])
  child.stdout.write('0 hit\n')
  assert(sid > 0)
  const frame = (seq, id = sid) => Buffer.of(id, id >> 8, seq, seq >> 8, 1, 2)
  wake.frame(frame(0, sid ^ 1))
  assert.equal(child.stdin.readableLength, 0)
  wake.frame(frame(0))
  assert.equal(child.stdin.readableLength, 8)
  wake.frame(frame(2))
  assert.deepEqual(ui().at(-1),[4,sid,2])
  child.stdout.write('0 note AQI=\n')
  assert.equal(notes.length, 0)
  wake.frame(frame(3).subarray(0, 4))
  child.stdout.write('1 note AQI=\n')
  assert.equal(notes.length, 0)
  child.stdout.write('2 hit\n2 note AQI=\n')
  assert.deepEqual(ui().slice(-2), [[2,sid,3],[3,sid,3]])
  const original=wake.current.turnTimer
  const schedule=globalThis.setTimeout, timers=[]
  try {
    globalThis.setTimeout=(fn,ms)=>{timers.push({fn,ms});return schedule(fn,ms)}
    turns[0].beginVoiceModel()
    turns[0].beginVoiceModel()
    assert.deepEqual(timers.map(t=>t.ms),[65000])
    assert.notEqual(wake.current.turnTimer,original)
  } finally {globalThis.setTimeout=schedule}
  child.stdout.write('2 hit\n')
  turns[0].beginVoiceModel()
  timers[0].fn()
  assert.equal(turns[0].current(),false)
  turns[0].cancel()
  assert.deepEqual(ui().at(-1),[2,sid,4])
  wake.reset()
  assert.deepEqual(ui().at(-1),[4,sid,4])
  assert.deepEqual(notes, [Buffer.of(1,2)])
  await wait(2050)
  assert.deepEqual(calls.at(-1), calls[3])
} finally { await wake.stop() }
assert.equal(calls.at(-1)[0], 0)
child.stdout.write('2 note AQI=\n')
assert.equal(notes.length, 1)
console.log('R61 lease, worker failure, probe, sid, gap, abort, renew, late frames OK')
for (extra of [Buffer.of(0),Buffer.of(0,87,75,1,0,0),Buffer.of(0,87,75,2,0)]) {
  calls.length = 0
  await ready()
  try {
    child.stdout.write('0 hit\n0 note AQI=\n')
    assert.equal(wake.current.pages,false)
    assert.equal(calls.some(p=>p.length===5),false)
    assert.equal(wake.current.active,true)
  } finally { await wake.stop() }
}
console.log('R63 listen, thinking, timeout, PTT, stale turn and R61 fallback OK')

await ready()
try {
  const old = child
  wake.current.fail('待机采音租约失败')
  wake.sync(cfg)
  assert.equal(child, old)
  wake.current.retryAt = Date.now() - 1
  await ready()
  assert.notEqual(child, old)
  assert.equal(wake.current.active, true)
  old.emit('exit')
  assert.equal(wake.current.active, true)
  wake.current.fail('待机租约超时')
  wake.sync({...cfg, wakeEnabled:false})
  assert.equal(wake.current, null)
  await ready()
  child.stdout.write('unsupported\n')
  const disabled = child
  wake.sync(cfg)
  assert.equal(child, disabled)
  assert.equal(wake.current.retryAt, 0)
} finally { await wake.stop() }
console.log('Wake retry, disable and stale worker isolation OK')
