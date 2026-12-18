// 语音识别（对讲闭环的「耳朵」）：鱼录的 16kHz mono PCM16 WAV → 文字。
// 四条路线（lead 口径 2026-12-11：识别配置收敛到模块内，DSH 降为可选回退）：
//   openai  —— OpenAI 兼容 POST {base}/audio/transcriptions（multipart，主路径，用户自备 baseUrl/key）
//   doubao  —— 豆包（火山引擎）「流式语音识别大模型 2.0」：纯 JSON 文本帧 WS 协议
//              （移植自用户面试助手 interview_copilot.py:398-460，key 复用其 config.json）
//   local   —— 本地 faster-whisper（DSH runtime python 3.12 + 用户已下好的模型目录，
//              一次性子进程：WAV 走 stdin、JSON 走 stdout，模型加载较慢但零外部依赖）
//   dsh     —— 宿主 DSH speechToText 插件（SenseVoice，可选回退）
// 只做「字节 → 文字」，不碰串口、不做协议层改动；错误一律抛中文可读消息（工具直接透出）。

const ASR_TIMEOUT_MS = 120000
const DOUBAO_WS_URL = 'wss://openspeech.bytedance.com/api/v3/speech-to-text/realtime'
const LOCAL_TIMEOUT_MS = 180000

/** 从 WAV 容器里剥出裸 PCM16（RIFF→data 块；非 WAV 原样返回）。
 *  与面试助手 _test_volc.py:15 同款粗略法（搜 b'data'），鱼录音是我们自己生成的标准 WAV，够用。 */
function wavPcm16(wav) {
  const buf = Buffer.isBuffer(wav) ? wav : Buffer.from(wav)
  if (buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF') return buf
  const idx = buf.indexOf(Buffer.from('data', 'latin1'))
  if (idx < 0 || idx + 8 > buf.length) return buf
  const size = buf.readUInt32LE(idx + 4)
  const end = Math.min(buf.length, idx + 8 + (size > 0 ? size : buf.length - idx - 8))
  return buf.subarray(idx + 8, end)
}

const randId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** DSH speechToText 回退路线：resolve({audio}) → transcribe(spec, signal) → 文字。 */
async function transcribeDsh(wav, deps) {
  const stt = deps.dsh?.get?.('speechToText')
  if (!stt || typeof stt.resolve !== 'function' || typeof stt.transcribe !== 'function') {
    throw new Error('宿主没有开启语音识别（可忽略——主路径在面板「语音识别（对讲）」卡片选「OpenAI 兼容接口」或「豆包」）')
  }
  const spec = stt.resolve({ audio: new Uint8Array(wav) })
  let r
  try {
    r = await stt.transcribe(spec, AbortSignal.timeout(ASR_TIMEOUT_MS))
  } catch (error) {
    throw new Error(`宿主语音识别失败：${error.message}`)
  }
  const text = (typeof r === 'string' ? r : (r?.text || r?.transcript || '')).trim()
  if (!text) throw new Error('语音识别返回了空结果（录音可能是静音）')
  return { text, engine: 'dsh' }
}

/** OpenAI 兼容主路线：POST {base}/audio/transcriptions，multipart 字段 file/model。 */
async function transcribeOpenAi(wav, opts, deps) {
  const base = String(opts.asrBaseUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('没有配置语音识别接口地址（面板「语音识别（对讲）」卡片填 OpenAI 兼容地址，如 https://api.siliconflow.cn/v1）')
  const fetchFn = deps.fetchFn || globalThis.fetch
  if (typeof fetchFn !== 'function') throw new Error('当前环境没有 fetch，无法调用语音识别接口')
  const form = new FormData()
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'fish.wav')
  form.append('model', String(opts.asrModel || 'whisper-1'))
  const headers = {}
  const key = String(opts.asrApiKey || '').trim()
  if (key) headers.Authorization = `Bearer ${key}`
  let res
  try {
    res = await fetchFn(`${base}/audio/transcriptions`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(ASR_TIMEOUT_MS) })
  } catch (error) {
    throw new Error(`语音识别接口连不上：${error.message}`)
  }
  if (!res.ok) {
    let body = ''
    try { body = (await res.text()).slice(0, 200) } catch { /* 忽略 */ }
    throw new Error(`语音识别失败（HTTP ${res.status}）：${body}`)
  }
  let data = null
  try { data = await res.json() } catch { data = null }
  const text = String(data?.text || '').trim()
  if (!text) throw new Error('语音识别返回了空结果（录音可能是静音）')
  return { text, engine: 'openai' }
}

/** 豆包（火山引擎）流式语音识别 2.0：一段完整语句开一次会话，返回最终文本。
 *  协议（纯 JSON 文本帧，docs.volcengine.com doubao-voice realtime-voice-access-guide）：
 *  session.create → session.created → input_audio_buffer.append*N（PCM16@16k base64，100ms/片）
 *  → session.close → conversation.item.input_audio_transcription.completed → session.closed。
 *  鉴权：WS 握手头 Authorization: Bearer <key> + X-Api-Resource-Id（trial=免费试用版，
 *  duration=正式计时版，不匹配控制台开通的资源会 403）。
 *  需要 ws 包（要自定义握手头，原生 WebSocket 塞不了 Authorization）；单测用 deps.WebSocket 注入假实现。 */
async function transcribeDoubao(wav, opts, deps) {
  const key = String(opts.asrDoubaoKey || '').trim()
  if (!key) throw new Error('没有配置豆包 API Key（火山引擎控制台开通「流式语音识别2.0」后，把 Key 填进面板「语音识别（对讲）」卡片）')
  const rid = String(opts.asrDoubaoResourceId || 'volc.seedasr.sauc.trial').trim()
  const model = String(opts.asrDoubaoModel || 'seed-asr-realtime-2.0').trim()
  const pcm = wavPcm16(wav)
  if (!pcm.length) throw new Error('语音识别返回了空结果（录音可能是静音）')
  let WS = deps.WebSocket || null
  if (!WS) {
    let wsMod = null
    try { wsMod = await import('ws') } catch (error) {
      throw new Error(`豆包识别需要 ws 包（自定义握手头放鉴权），模块目录里 npm install ws 失败：${error.message}`)
    }
    // ws 是 CJS 包，ESM interop 形状随版本/lexer 检测不同：default=构造器或 {WebSocket}
    WS = wsMod.WebSocket || wsMod.default?.WebSocket || wsMod.default
    if (typeof WS !== 'function') throw new Error(`豆包识别需要 ws 包，但 import('ws') 形状不对（keys: ${Object.keys(wsMod).join(',')}）`)
  }
  return await new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WS(DOUBAO_WS_URL, {
        headers: rid
          ? { Authorization: `Bearer ${key}`, 'X-Api-Resource-Id': rid }
          : { Authorization: `Bearer ${key}` },
        handshakeTimeout: 15000,
      })
    } catch (error) {
      reject(new Error(`豆包识别连接失败：${error.message}`))
      return
    }
    let settled = false
    let created = false
    let text = ''
    const done = (fn, arg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch { /* 已经断了 */ }
      fn(arg)
    }
    const timer = setTimeout(() => done(reject, new Error('豆包识别超时（120s 内没有拿到最终结果；检查 Key/资源 ID 是否匹配控制台开通的资源）')), ASR_TIMEOUT_MS)
    ws.onopen = () => {
      ws.send(JSON.stringify({
        type: 'session.create',
        event_id: randId(),
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'pcm', rate: 16000 },
              transcription: { model, delay: 'high' },
              turn_detection: { type: 'server_vad', silence_duration_ms: 800 },
            },
          },
        },
      }))
    }
    ws.onmessage = (ev) => {
      let raw = ev && ev.data !== undefined ? ev.data : ev
      if (raw !== null && typeof raw !== 'string') raw = Buffer.from(raw).toString('utf8')
      let data
      try { data = JSON.parse(raw) } catch { return }
      const t = String(data?.type || '')
      if (t === 'session.created' && !created) {
        created = true
        const chunk = 3200 // 100ms @16kHz/16bit/单声道
        for (let i = 0; i < pcm.length; i += chunk) {
          ws.send(JSON.stringify({
            type: 'input_audio_buffer.append',
            event_id: randId(),
            audio: Buffer.from(pcm.subarray(i, Math.min(pcm.length, i + chunk))).toString('base64'),
          }))
        }
        ws.send(JSON.stringify({ type: 'session.close', event_id: randId() }))
      } else if (t === 'conversation.item.input_audio_transcription.completed') {
        text = String(data?.transcript || '').trim()
      } else if (t === 'error') {
        done(reject, new Error(`豆包识别失败：${JSON.stringify(data)}`))
      } else if (t === 'session.closed') {
        if (text) done(resolve, { text, engine: 'doubao' })
        else done(reject, new Error('语音识别返回了空结果（录音可能是静音）'))
      }
    }
    ws.onerror = (ev) => {
      const m = (ev && (ev.message || ev.error?.message)) || '连接错误'
      done(reject, new Error(`豆包识别连接失败：${m}`))
    }
    ws.onclose = () => {
      if (settled) return
      if (text) done(resolve, { text, engine: 'doubao' })
      else if (!created) done(reject, new Error('豆包识别连接失败：连接在会话建立前就关闭（检查 Key 是否有效/资源是否开通）'))
      else done(reject, new Error('语音识别返回了空结果（录音可能是静音）'))
    }
  })
}

/** 本地 faster-whisper：一次性子进程跑 lib/asr_local.py（模型目录走 argv，WAV 字节走 stdin，
 *  结果 JSON 走 stdout）。每次调用都要重新加载模型（base/int8 约 3-8s），换来零外部服务依赖。 */
async function transcribeLocal(wav, opts, deps) {
  const python = String(opts.asrLocalPython || '').trim()
  const modelDir = String(opts.asrLocalModel || '').trim()
  if (!python || !modelDir) throw new Error('本地识别没配全：面板「语音识别（对讲）」卡片要同时填 Python 路径和 faster-whisper 模型目录')
  const spawnFn = deps.spawnFn || ((cmd, args, o) => import('node:child_process').then((cp) => cp.spawn(cmd, args, o)))
  let script
  try {
    const { fileURLToPath } = await import('node:url')
    script = fileURLToPath(new URL('./asr_local.py', import.meta.url))
  } catch (error) {
    throw new Error(`本地识别脚本缺失：${error.message}`)
  }
  return await new Promise((resolve, reject) => {
    let child
    try { child = spawnFn(python, [script, modelDir], { windowsHide: true }) } catch (error) {
      reject(new Error(`本地识别启动失败：${error.message}`))
      return
    }
    const out = []
    const err = []
    let settled = false
    const done = (fn, arg) => { if (settled) return; settled = true; clearTimeout(timer); fn(arg) }
    const timer = setTimeout(() => {
      try { child.kill?.() } catch { /* 已经退了 */ }
      done(reject, new Error('本地识别超时（180s：模型加载+推理没跑完，换更小的模型目录或检查 python 环境）'))
    }, LOCAL_TIMEOUT_MS)
    child.stdout?.on?.('data', (d) => out.push(d))
    child.stderr?.on?.('data', (d) => err.push(d))
    child.on?.('error', (error) => done(reject, new Error(`本地识别启动失败：${error.message}（检查 Python 路径）`)))
    child.on?.('close', (code) => {
      const so = Buffer.concat(out).toString('utf8')
      const se = Buffer.concat(err).toString('utf8')
      if (code !== 0) {
        done(reject, new Error(`本地识别失败（exit ${code}）：${(se || so).slice(-300).trim() || '无输出'}`))
        return
      }
      let j = null
      try { j = JSON.parse(so.trim().split(/\r?\n/).pop()) } catch { j = null }
      const text = String(j?.text || '').trim()
      if (!text) done(reject, new Error(`本地识别没有输出文字（${so.slice(-120).trim() || '空输出'}；录音可能是静音）`))
      else done(resolve, { text, engine: 'local' })
    })
    try {
      child.stdin?.write?.(wav)
      child.stdin?.end?.()
    } catch { /* close 会兜住 */ }
  })
}

/** 统一入口：opts.asrMode = 'openai' | 'doubao' | 'local' | 'dsh' | 'off'。返回 { text, engine }。
 *  未设置/未知 mode 一律按 openai（主路径，lead 口径 2026-12-11 识别配置收敛到模块内）；
 *  只有显式 'off' 才关。 */
export async function transcribeWav(wav, opts = {}, deps = {}) {
  const mode = String(opts.asrMode || 'openai')
  if (mode === 'off') throw new Error('对讲识别没开（面板「语音识别（对讲）」卡片选识别引擎）')
  if (mode === 'doubao') return transcribeDoubao(wav, opts, deps)
  if (mode === 'local') return transcribeLocal(wav, opts, deps)
  if (mode === 'dsh') return transcribeDsh(wav, deps)
  return transcribeOpenAi(wav, opts, deps)
}
