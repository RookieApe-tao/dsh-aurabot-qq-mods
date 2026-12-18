// lib/asr.mjs 单测：dsh / openai 两路线 + off；STT 与 fetch 全注入，不真调网络。
// 跑法：node test/asr.test.mjs
import assert from 'node:assert/strict'
import { transcribeWav } from '../lib/asr.mjs'

let pass = 0
const t = async (name, fn) => { await fn(); pass++; console.log(`  ok  ${name}`) }

const wav = Buffer.alloc(3200, 0x22)   // 形状不重要：识别层只管字节→文字
const dshStt = (impl) => ({ get: (k) => (k === 'speechToText' ? impl : null) })

// ---------- dsh 路线（主） ----------

await t('dsh：resolve({audio}) 拿 spec → transcribe → 字符串结果', async () => {
  let got = null
  const r = await transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt({
    resolve: ({ audio }) => { got = audio; return { audio } },
    transcribe: async () => '你好鱼',
  }) })
  assert.equal(r.text, '你好鱼')
  assert.equal(r.engine, 'dsh')
  assert.ok(got instanceof Uint8Array, 'spec.audio 是 Uint8Array（speechToText 契约）')
  assert.equal(got.length, wav.length, 'WAV 原样转交：不重采样不改格式（鱼录音 16k PCM16 正好匹配）')
})

await t('dsh：对象结果优先取 text，其次 transcript', async () => {
  const stt = { resolve: () => ({}), transcribe: async () => ({ text: ' 一 ' }) }
  const r1 = await transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt(stt) })
  assert.equal(r1.text, '一')
  const stt2 = { resolve: () => ({}), transcribe: async () => ({ transcript: ' 二 ' }) }
  const r2 = await transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt(stt2) })
  assert.equal(r2.text, '二')
})

await t('dsh：宿主没开 speechToText → 报错指路 DSH 设置与 openai 备选', async () => {
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'dsh' }, { dsh: { get: () => null } }),
    /宿主没有开启语音识别（.*）?语音输入|OpenAI 兼容/)
})

await t('dsh：speechToText 形状不对（旧宿主）同样报可读错误', async () => {
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt({ resolve: () => ({}) }) }),
    /宿主没有开启语音识别/)
})

await t('dsh：transcribe 抛错 → 包装「宿主语音识别失败：…」', async () => {
  const stt = { resolve: () => ({}), transcribe: async () => { throw new Error('模型没加载') } }
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt(stt) }),
    /宿主语音识别失败：模型没加载/)
})

await t('dsh：空结果 → 报「空结果（录音可能是静音）」', async () => {
  const stt = { resolve: () => ({}), transcribe: async () => '   ' }
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt(stt) }),
    /空结果（录音可能是静音）/)
})

// ---------- openai 路线（备） ----------

await t('openai：POST {base}/audio/transcriptions，model/Bearer 齐全，尾斜杠已剥', async () => {
  let captured = null
  const fetchFn = async (url, init) => { captured = { url, init }; return { ok: true, status: 200, json: async () => ({ text: '  开灯  ' }) } }
  const r = await transcribeWav(wav, { asrMode: 'openai', asrBaseUrl: 'https://api.x.cn/v1/', asrModel: 'SenseVoice', asrApiKey: 'sk-1' }, { fetchFn })
  assert.equal(r.text, '开灯', '结果去首尾空白')
  assert.equal(r.engine, 'openai')
  assert.equal(captured.url, 'https://api.x.cn/v1/audio/transcriptions')
  assert.equal(captured.init.method, 'POST')
  assert.equal(captured.init.headers.Authorization, 'Bearer sk-1')
  assert.ok(captured.init.body instanceof FormData, 'multipart body')
  assert.ok(captured.init.body.get('file') instanceof Blob, 'file 以 Blob 上传')
  assert.equal(captured.init.body.get('model'), 'SenseVoice')
})

await t('openai：没配地址 → 报错指路面板卡片', async () => {
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'openai', asrBaseUrl: '  ' }, { fetchFn: async () => { throw new Error('不该发') } }),
    /没有配置语音识别接口地址/)
})

await t('openai：HTTP 401 → 报错带状态码与响应体摘要', async () => {
  const fetchFn = async () => ({ ok: false, status: 401, text: async () => '{"error":"bad key"}' })
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'openai', asrBaseUrl: 'https://x/v1', asrApiKey: 'bad' }, { fetchFn }),
    /语音识别失败（HTTP 401）：.*bad key/)
})

await t('openai：网络异常 → 「语音识别接口连不上」', async () => {
  const fetchFn = async () => { throw new Error('ECONNREFUSED') }
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'openai', asrBaseUrl: 'https://x/v1' }, { fetchFn }),
    /语音识别接口连不上：ECONNREFUSED/)
})

await t('openai：默认 model=whisper-1；没 key 不带 Authorization 头', async () => {
  let captured = null
  const fetchFn = async (url, init) => { captured = { url, init }; return { ok: true, status: 200, json: async () => ({ text: '好' }) } }
  await transcribeWav(wav, { asrMode: 'openai', asrBaseUrl: 'https://x/v1' }, { fetchFn })
  assert.equal(captured.init.body.get('model'), 'whisper-1')
  assert.equal(captured.init.headers.Authorization, undefined)
})

await t('openai：HTTP 200 但 text 为空 → 报「空结果」', async () => {
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ text: '' }) })
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'openai', asrBaseUrl: 'https://x/v1' }, { fetchFn }),
    /空结果/)
})

// ---------- off / 通用 ----------

await t('off：直接报「对讲识别没开」并指路面板', async () => {
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'off' }, {}),
    /对讲识别没开.*语音识别（对讲）/)
})

await t('未知/空 mode 按 openai 处理（lead 口径 2026-12-11：识别配置收敛到模块内，主路径 openai）', async () => {
  // 空 opts + deps.fetchFn 打通 openai 主路径 → 证明默认路由不再走 dsh
  const captured = { called: false }
  const r = await transcribeWav(wav, { asrBaseUrl: 'https://api.x.cn/v1' }, {
    fetchFn: async (url, init) => {
      captured.called = true
      captured.url = url
      return { ok: true, status: 200, json: async () => ({ text: '默认路由' }) }
    },
  })
  assert.equal(r.text, '默认路由')
  assert.equal(captured.called, true)
  assert.match(captured.url, /\/v1\/audio\/transcriptions$/)
  // 没配地址 → 报 openai 的可读错误（而不是 dsh 路线的宿主提示）
  await assert.rejects(() => transcribeWav(wav, {}, {}), /没有配置语音识别接口地址/)
  // 显式 dsh 依旧可用
  const r2 = await transcribeWav(wav, { asrMode: 'dsh' }, { dsh: dshStt({ resolve: () => ({}), transcribe: async () => '宿主路线' }) })
  assert.equal(r2.text, '宿主路线')
})

await t('doubao：假 WS 全流程（鉴权头/append 分片/completed transcript trim）', async () => {
  const opened = []
  const sent = []
  const WS = function (url, opts) {
    opened.push({ url, opts })
    const self = {
      onopen: null, onmessage: null, onerror: null, onclose: null,
      send: (s) => sent.push(JSON.parse(s)),
      close: () => {},
    }
    setTimeout(() => {
      self.onopen?.()
      self.onmessage?.({ data: JSON.stringify({ type: 'session.created' }) })
      self.onmessage?.({ data: JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: ' 你好啊 ' }) })
      self.onmessage?.({ data: JSON.stringify({ type: 'session.closed' }) })
    }, 0)
    return self
  }
  const r = await transcribeWav(wav, { asrMode: 'doubao', asrDoubaoKey: 'vk-1', asrDoubaoModel: 'm2', asrDoubaoResourceId: 'rid-1' }, { WebSocket: WS })
  assert.equal(r.text, '你好啊')
  assert.equal(r.engine, 'doubao')
  assert.match(opened[0].url, /openspeech\.bytedance\.com/)
  assert.equal(opened[0].opts.headers.Authorization, 'Bearer vk-1')
  assert.equal(opened[0].opts.headers['X-Api-Resource-Id'], 'rid-1')
  assert.equal(sent[0].type, 'session.create')
  const appends = sent.filter((s) => s.type === 'input_audio_buffer.append')
  assert.ok(appends.length >= 1, '至少一片 append')
  assert.equal(sent[sent.length - 1].type, 'session.close')
})

await t('doubao：error 帧透传；没配 Key 报可读错误', async () => {
  const WS = function () {
    const self = { onopen: null, onmessage: null, onerror: null, onclose: null, send: () => {}, close: () => {} }
    setTimeout(() => {
      self.onopen?.()
      self.onmessage?.({ data: JSON.stringify({ type: 'session.created' }) })
      self.onmessage?.({ data: JSON.stringify({ type: 'error', code: 45000001, message: 'bad key' }) })
    }, 0)
    return self
  }
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'doubao', asrDoubaoKey: 'vk-1' }, { WebSocket: WS }), /豆包识别失败.*bad key/)
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'doubao', asrDoubaoKey: '' }, { WebSocket: WS }), /没有配置豆包 API Key/)
})

await t('local：假 spawnFn（stdin 收 WAV / stdout JSON / exit 3 stderr 透传 / 没配全）', async () => {
  const captured = {}
  const spawnFn = (cmd, args) => {
    captured.cmd = cmd
    captured.args = args
    const c = {
      stdout: { on: (e, fn) => { c._so = fn } },
      stderr: { on: (e, fn) => { c._se = fn } },
      stdin: { writes: [], write(d) { c.stdin.writes.push(d) }, end() { c.stdinEnded = true } },
      on(ev, fn) { c._on[ev] = fn },
      kill() {},
      _on: {}, _so: null, _se: null,
    }
    setTimeout(() => {
      c._so?.(Buffer.from(JSON.stringify({ text: '本地话' })))
      c._on?.close?.(0)
    }, 0)
    return c
  }
  const r = await transcribeWav(wav, { asrMode: 'local', asrLocalPython: 'py.exe', asrLocalModel: 'D:\\m\\fw' }, { spawnFn })
  assert.equal(r.text, '本地话')
  assert.equal(r.engine, 'local')
  assert.equal(captured.cmd, 'py.exe')
  assert.equal(captured.args[1], 'D:\\m\\fw')
  assert.match(captured.args[0], /asr_local\.py$/)
  const spawnErr = (code, stderr) => (cmd, args) => {
    const c = {
      stdout: { on: (e, fn) => { c._so = fn } },
      stderr: { on: (e, fn) => { c._se = fn } },
      stdin: { write() {}, end() {} },
      on(ev, fn) { c._on[ev] = fn },
      kill() {},
      _on: {}, _so: null, _se: null,
    }
    setTimeout(() => {
      if (stderr) c._se?.(Buffer.from(stderr))
      c._on?.close?.(code)
    }, 0)
    return c
  }
  await assert.rejects(
    () => transcribeWav(wav, { asrMode: 'local', asrLocalPython: 'py.exe', asrLocalModel: 'D:\\m\\fw' }, { spawnFn: spawnErr(3, 'ModuleNotFoundError') }),
    /exit 3.*ModuleNotFoundError/)
  await assert.rejects(() => transcribeWav(wav, { asrMode: 'local', asrLocalPython: '', asrLocalModel: '' }, { spawnFn }), /没配全/)
})

console.log(`asr.test: ${pass} passed`)
if (pass !== 17) { console.error(`asr.test: 用例数不对（应为 17）`); process.exit(1) }
