import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

function localWorker(word) {
  const dir = join(homedir(), '.dsh', 'aquafish-kws')
  return spawn(join(dir, 'env/Scripts/python.exe'), ['-I', '-B', '-u', join(dir, 'worker.py'), word],
    { cwd: dir, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
}

const control = (enable, sid) => Buffer.from([enable, sid & 255, sid >> 8])
const noModel = '本机唤醒模型或运行环境不可用，未采音'

// A fresh session owns the worker, probe and timer. No pending callback may
// re-enable an old session. Epoch also invalidates buffered worker replies.
export class Wake {
  constructor(link, onQuestion, start = localWorker, log) {
    Object.assign(this, { link, onQuestion, start, log, status: '已关闭' })
  }

  stop(status = '已关闭') {
    const s = this.current
    this.current = null
    this.status = status
    if (!s) return
    clearTimeout(s.deadline)
    clearTimeout(s.turnTimer)
    clearTimeout(s.retryProbe)
    clearInterval(s.timer)
    s.child?.kill()
    if (s.sid && this.link.isOnline && this.link.transport === s.transport) {
      return this.link.request(0x28, control(0, s.sid), { retries: 0,
        stillValid: () => this.link.transport === s.transport }).catch(() => {})
    }
  }

  sync(settings) {
    const word = settings.wakeWord ?? '你好小鱼'
    if (settings.wakeEnabled !== true) return this.stop()
    if (settings.transport !== 'ws') return this.stop('待机采音仅支持 WS')
    if (!this.link.isOnline) return this.stop('等待 WS 连接')
    if (this.link.transport?.kind !== 'ws') return this.stop('等待 WS 连接')
    if (typeof word !== 'string' || !/^\p{Unified_Ideograph}{4}$/u.test(word)) return this.stop('唤醒词须为四个汉字')
    const transport = this.link.transport
    const same = this.current?.word === word && this.current.transport === transport
    if (same && (!this.current.retryAt || Date.now() < this.current.retryAt)) return
    const failures = same ? this.current.failures : 0
    this.stop()
    const s = this.current = { word, transport, failures, epoch: 0, seq: 0 }
    this.status = '正在加载本机唤醒模型'
    const fail = (reason, retry = true) => {
      if (this.current !== s) return
      this.stop(reason)
      // Do not continuously retry an unsupported firmware or missing model.
      const delay = retry ? Math.min(30000, 2000 * 2 ** Math.min(s.failures, 4)) : 0
      this.current = { word, transport, failures: s.failures + 1, retryAt: delay && Date.now() + delay }
      if (delay) this.status += '，' + delay / 1000 + ' 秒后重试'
      this.log?.warn?.('[aquafish/wake] ' + this.status)
    }
    s.fail = fail
    try {
      const child = s.child = this.start(word)
      child.on('error', () => fail(noModel, false))
      child.stdin.on('error', () => fail('本机唤醒进程已停止'))
      child.on('exit', () => fail(s.ready ? '本机唤醒进程已停止' : noModel, s.ready === true))
      s.deadline = setTimeout(() => fail(noModel, false), 15000)
      createInterface({ input: child.stdout }).on('line', line => {
        if (this.current !== s) return
        if (line === 'unsupported') return fail('唤醒词含模型不支持的读音', false)
        if (line === 'ready' && !s.ready) {
          clearTimeout(s.deadline)
          s.ready = true
          void this.open(s).catch(() => fail('设备探测失败'))
          return
        }
        if (!s.active || !line.startsWith(s.epoch + ' ')) return
        const [, event, data] = line.split(' ')
        if (event === 'hit') {
          s.turn?.cancel()
          s.number = ((s.number || 0) % 65535) + 1
          const turn = s.turn = {
            number: s.number, word, listening: true,
            // Align this turn's local deadline once, only after the question
            // is complete. Never renew the mic lease or revive an old turn.
            beginVoiceModel: () => {
              if (!turn.current() || turn.listening || turn.modelStarted) return
              turn.modelStarted = true
              clearTimeout(s.turnTimer)
              s.turnTimer = setTimeout(turn.cancel, 65000)
            },
            current: () => this.current === s && s.turn === turn && this.link.transport === s.transport && this.link.isOnline,
            cancel: () => {
              if (!turn.current()) return
              clearTimeout(s.turnTimer)
              s.turn = null
              this.status = '等待唤醒'
              void this.page(s, turn, 4)
            },
          }
          this.status = '已唤醒，正在听问题'
          s.turnTimer = setTimeout(() => { if (turn.current()) this.reset() }, 17000)
          void this.page(s, turn, 2)
        } else if (event === 'timeout') s.turn?.cancel()
        else if (event === 'note' && data && s.turn?.listening) {
          const turn = s.turn
          turn.listening = false
          clearTimeout(s.turnTimer)
          s.turnTimer = setTimeout(turn.cancel, 30000)
          this.status = '正在思考'
          void this.page(s, turn, 3)
          try { Promise.resolve(this.onQuestion(Buffer.from(data, 'base64'), turn)).catch(turn.cancel) }
          catch { turn.cancel() }
        }
      })
    } catch { fail(noModel, false) }
  }

  async page(s, turn, op) {
    if (!s.pages) return
    const payload = Buffer.concat([control(op, s.sid), Buffer.of(turn.number & 255, turn.number >> 8)])
    const stillValid = () => this.current === s && this.link.transport === s.transport &&
      (op === 4 || turn.current())
    const ack = await this.link.request(0x28, payload, { retries: 0, stillValid }).catch(() => null)
    if (op !== 4 && turn.current() && (!ack?.ok || ack.payload?.length !== 1 || ack.payload[0] !== 0)) {
      turn.cancel()
      this.status = '设备未确认唤醒页面，已取消本轮'
    }
  }

  async open(s) {
    this.status = '正在探测设备'
    const options = { retries: 0, stillValid: () => this.current === s && this.link.transport === s.transport }
    const probe = await this.link.request(0x28, Buffer.alloc(0), options)
    if (this.current !== s) return
    if (!probe.ok) return s.fail("待机采音探测无应答", !probe.payload?.length)
    if (probe.payload?.length !== 6 || probe.payload.readUInt32BE() !== 0x00574b01)
      return s.fail('设备未通过待机采音探测，请检查固件版本及连接', false)
    if (probe.payload.readUInt16LE(4)) {
      if (s.retryProbe) return s.fail('设备已有待机租约，暂停采音')
      this.status = '等待上次待机租约释放'
      s.retryProbe = setTimeout(() => {
        if (options.stillValid()) void this.open(s).catch(() => s.fail('设备探测失败'))
      }, 6200)
      return
    }
    const extra = await this.link.request(0x28, Buffer.of(2), options).catch(() => null)
    if (!options.stillValid()) return
    s.pages = Boolean(extra?.ok && extra.payload?.length === 6 &&
      extra.payload.readUInt32BE() === 0x00574b02 && extra.payload.readUInt16LE(4) === 0)
    s.sid = randomInt(1, 65536)
    const renew = async () => {
      if (s.pending || this.current !== s) return
      s.pending = true
      const ack = await this.link.request(0x28, control(1, s.sid), options)
      if (this.current !== s) return
      if (!ack.ok || ack.payload?.length !== 1 || ack.payload[0] !== 0)
        return s.fail('待机采音租约失败')
      if (!s.active) this.status = '租约已开启，等待音频'
      s.active = true
      s.pending = false
      clearTimeout(s.deadline)
      s.deadline = setTimeout(() => s.fail('待机租约超时'), 5500)
      if (s.last && Date.now() - s.last > 3000) {
        if (s.turn?.listening) this.reset()
        this.status = '租约已开启，暂无音频'
      }
    }
    s.timer = setInterval(() => renew().catch(() => s.fail('续租失败')), 2000)
    await renew()
  }

  reset() {
    const s = this.current
    if (!s?.active) return
    s.turn?.cancel()
    s.epoch = (s.epoch + 1) >>> 0
    this.send(s, Buffer.alloc(0))
    this.status = '采音暂停，等待恢复'
    s.last = 0
  }

  send(s, pcm) {
    const header = Buffer.alloc(6)
    header.writeUInt32LE(s.epoch)
    header.writeUInt16LE(pcm.length, 4)
    if (s.child.stdin.writableLength > 64000) return s.fail('本机检测处理超时')
    s.child.stdin.write(Buffer.concat([header, pcm]))
  }

  frame(p) {
    const s = this.current
    if (!s?.active || p.length < 2 || p.readUInt16LE() !== s.sid) return
    if (p.length < 4 || p.length > 1024 || p.length % 2) return this.reset()
    const seq = p.readUInt16LE(2)
    const gap = seq !== s.seq
    s.seq = (seq + 1) & 65535
    if (gap || p.length === 4) this.reset()
    if (p.length === 4 || !s.active || this.current !== s) return
    if (!s.last || Date.now() - s.last > 3000) this.status = '等待唤醒'
    if (!s.received) {
      s.received = true
      s.failures = 0
      this.log?.info?.('[aquafish/wake] 待机音频已到达')
    }
    s.last = Date.now()
    this.send(s, p.subarray(4))
  }
}
