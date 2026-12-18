/**
 * aquavoice · TTS 引擎层
 *
 * 引擎（MVP-1）：
 *   windows —— PowerShell System.Speech（Windows 内置零依赖，离线可用）
 *   edge    —— edge-tts CLI（在线、音质好，可选装：pip install edge-tts）
 * speakText()：按 settings.engine 分派；auto = edge 可用优先、windows 兜底（MVP-2 追加第三方 API 进链）。
 * toWav16()：把引擎产物转成 aquafish playWav 要的 16bit PCM WAV（mp3 类走 ffmpeg）。
 *
 * 依赖注入（单测不真开 PowerShell / 不联网）：deps.spawnFn(cmd,args,{timeoutMs})、
 * deps.exists(file)、deps.now()、deps.mkdtemp()。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { encodeWavPcm16, parseWavHeader } from './wav.mjs'

const EDGE_VOICE_DEFAULT = 'zh-CN-XiaoyiNeural'

// ---------- 进程执行（可注入） ----------

export async function runCommand(cmd, args, { timeoutMs = 60000 } = {}, deps = {}) {
  if (typeof deps.spawnFn === 'function') return deps.spawnFn(cmd, args, { timeoutMs })
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    child.on('error', reject)
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      reject(new Error(`命令超时（${timeoutMs}ms）：${cmd}`))
    }, timeoutMs)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }) })
  })
}

function tmpDir(deps) {
  if (typeof deps.mkdtemp === 'function') return deps.mkdtemp()
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aquavoice-'))
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不影响结果 */ }
}

// ---------- windows 引擎（PowerShell System.Speech） ----------

/** PS 单引号字符串转义：' → ''。命令走 -EncodedCommand（UTF-16LE base64），免去命令行引号地狱。 */
export function psQuote(s) {
  return String(s).replace(/'/g, "''")
}

export function buildWindowsScript(text, { voiceName = '', speakingRate = 0 } = {}, outFile) {
  const rate = Math.max(-10, Math.min(10, Math.round(Number(speakingRate) || 0)))
  const lines = [
    'Add-Type -AssemblyName System.Speech',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    voiceName ? `$s.SelectVoice('${psQuote(voiceName)}')` : null,
    rate !== 0 ? `$s.Rate = ${rate}` : null,
    `$s.SetOutputToWaveFile('${psQuote(outFile)}')`,
    `$s.Speak('${psQuote(text)}')`,
    '$s.Dispose()',
  ]
  return lines.filter(Boolean).join('; ')
}

export async function windowsSynth(text, opts = {}, deps = {}) {
  const body = String(text ?? '')
  if (!body.trim()) throw new Error('没有要合成的文字')
  const dir = tmpDir(deps)
  const outFile = path.join(dir, 'out.wav')
  let buffer = null
  try {
    const script = buildWindowsScript(body, opts, outFile)
    const enc = Buffer.from(script, 'utf16le').toString('base64')
    const r = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { timeoutMs: 60000 }, deps)
    if (r.code !== 0) {
      throw new Error(`Windows 语音合成失败（powershell exit ${r.code}）：${String(r.stderr || r.stdout || '').trim().slice(-300)}`)
    }
    try { buffer = fs.readFileSync(outFile) } catch { buffer = null }
    if (!buffer) throw new Error('Windows 语音合成没有产出音频文件')
  } finally {
    cleanupDir(dir)
  }
  const wav = parseWavHeader(buffer)
  if (!wav || wav.bits !== 16) throw new Error('Windows 语音合成产出的不是 16 bit PCM WAV（System.Speech 异常输出）')
  return {
    buffer,
    mime: 'audio/wav',
    engine: 'windows',
    detail: {
      voice: opts.voiceName || '(系统默认)',
      rate: Math.round(Number(opts.speakingRate) || 0),
      sampleRate: wav.rate,
      durationMs: wav.durationMs,
    },
  }
}

/** 列系统已装音色（面板「列出音色」用；powershell 较慢，index.mjs 侧另有 5 分钟缓存）。 */
export async function listWindowsVoices(deps = {}) {
  const script = "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name }; $s.Dispose()"
  const enc = Buffer.from(script, 'utf16le').toString('base64')
  const r = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { timeoutMs: 30000 }, deps)
  if (r.code !== 0) {
    return { ok: false, message: `列音色失败（powershell exit ${r.code}）：${String(r.stderr || '').trim().slice(-200)}`, voices: [] }
  }
  const voices = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (!voices.length) return { ok: false, message: '没有列到已安装音色（系统可能没装中文语音包）', voices: [] }
  return { ok: true, voices }
}

// ---------- edge 引擎（edge-tts CLI，可选） ----------

export function findEdgeBin({ edgeBin = '' } = {}, deps = {}) {
  const exists = typeof deps.exists === 'function'
    ? deps.exists
    : (f) => { try { return fs.existsSync(f) } catch { return false } }
  const given = String(edgeBin || '').trim()
  if (given) return exists(given) ? given : '' // 填了但不存在 → 视为不可用（报错时会带出填的路径）
  const home = os.homedir()
  const candidates = [
    'C:\\Aurabot\\pyenv\\Scripts\\edge-tts.exe',
    path.join(home, 'Aurabot', 'pyenv', 'Scripts', 'edge-tts.exe'),
    path.join(home, '.local', 'bin', 'edge-tts'),
  ]
  for (const c of candidates) if (exists(c)) return c
  // 兜底信 PATH：Windows 上 pip 装的是 edge-tts.exe，spawn 能从 PATH 解析 .exe
  return process.platform === 'win32' ? 'edge-tts.exe' : 'edge-tts'
}

export async function edgeSynth(text, opts = {}, deps = {}) {
  const body = String(text ?? '')
  if (!body.trim()) throw new Error('没有要合成的文字')
  const bin = findEdgeBin(opts, deps)
  if (!bin) {
    const given = String(opts.edgeBin || '').trim()
    throw new Error(given
      ? `edge-tts 路径不存在：${given}`
      : '没有找到 edge-tts（可选装：pip install edge-tts，或在面板「edge-tts 路径」里填完整路径；不装就走 Windows 本机语音）')
  }
  const voice = String(opts.edgeVoice || '').trim() || EDGE_VOICE_DEFAULT
  const dir = tmpDir(deps)
  const outFile = path.join(dir, 'out.mp3')
  let buffer = null
  try {
    let r
    try {
      r = await runCommand(bin, ['--voice', voice, '--text', body, '--write-media', outFile], { timeoutMs: 120000 }, deps)
    } catch (error) {
      // PATH 裸名探测时 spawn 直接 ENOENT（本机没装）→ 给出与「没探测到」一致的可读错误
      if (/ENOENT|File not found/i.test(String(error.message))) {
        throw new Error('没有找到 edge-tts（可选装：pip install edge-tts，或在面板「edge-tts 路径」里填完整路径；不装就走 Windows 本机语音）')
      }
      throw error
    }
    if (r.code !== 0) {
      throw new Error(`edge-tts 失败（exit ${r.code}）：${String(r.stderr || r.stdout || '').trim().slice(-300)}`)
    }
    try { buffer = fs.readFileSync(outFile) } catch { buffer = null }
    if (!buffer || !buffer.length) throw new Error('edge-tts 没有产出音频（检查网络：edge-tts 走微软在线服务）')
  } finally {
    cleanupDir(dir)
  }
  return { buffer, mime: 'audio/mpeg', engine: 'edge', detail: { voice, bytes: buffer.length } }
}

// ---------- 第三方 TTS（MVP-2：OpenAI 兼容 / URL 模板） ----------

/** 嗅探音频封装：RIFF→wav；ID3 / MPEG 帧头→mp3；其余按裸 PCM16 处理（OpenAI response_format=pcm，24k 单声道）。 */
export function detectAudioKind(buffer) {
  if (!buffer || buffer.length < 12) return 'unknown'
  if (buffer.toString('ascii', 0, 4) === 'RIFF') return 'wav'
  if (buffer.toString('ascii', 0, 3) === 'ID3') return 'mp3'
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'mp3'
  return 'pcm'
}

async function safeBody(res) {
  try { return String(await res.text()).replace(/\s+/g, ' ') } catch { return '' }
}

const HTTP_TIMEOUT_MS = 120000

/**
 * 第三方 TTS。两种形态（按 httpUrl 是否含 {text} 自动判别）：
 *   ① URL 模板模式：{text}/{apiKey} 占位替换后直接 GET（自建网关、任意 HTTP TTS 都能接）；
 *   ② OpenAI 兼容模式：POST {base}/audio/speech，body {model,input,voice,response_format}，Bearer 鉴权。
 * response_format=pcm（24kHz 16bit 单声道裸流）最稳——套 WAV 头即可下发，不需要 ffmpeg。
 */
export async function httpSynth(text, opts = {}, deps = {}) {
  const body = String(text ?? '')
  if (!body.trim()) throw new Error('没有要合成的文字')
  const fetchFn = typeof deps.fetchFn === 'function' ? deps.fetchFn : globalThis.fetch
  if (typeof fetchFn !== 'function') throw new Error('运行环境没有 fetch，无法调用第三方 TTS')
  const url = String(opts.httpUrl || '').trim()
  if (!url) throw new Error('没有配置第三方 TTS 地址（面板「第三方 TTS」卡片填接口地址）')
  const apiKey = String(opts.httpKey || '').trim()
  const format = ['mp3', 'wav', 'pcm'].includes(String(opts.httpFormat || '').trim()) ? String(opts.httpFormat).trim() : 'wav'
  const template = /\{text\}/.test(url)
  let res
  if (template) {
    const u = url.replaceAll('{text}', encodeURIComponent(body)).replaceAll('{apiKey}', encodeURIComponent(apiKey))
    res = await fetchFn(u, { method: 'GET', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`第三方 TTS 失败（HTTP ${res.status}）：${(await safeBody(res)).slice(0, 200)}`)
  } else {
    const base = url.replace(/\/+$/, '')
    res = await fetchFn(`${base}/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: String(opts.httpModel || '').trim() || 'tts-1',
        input: body,
        voice: String(opts.httpVoice || '').trim() || 'alloy',
        response_format: format,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`第三方 TTS 失败（HTTP ${res.status}）：${(await safeBody(res)).slice(0, 200)}`)
  }
  const buffer = Buffer.from(await res.arrayBuffer())
  if (!buffer.length) throw new Error('第三方 TTS 返回了空音频')
  const kind = detectAudioKind(buffer)
  const mime = kind === 'wav' ? 'audio/wav' : kind === 'mp3' ? 'audio/mpeg' : 'audio/pcm'
  return {
    buffer,
    mime,
    engine: 'http',
    rateHint: kind === 'pcm' ? 24000 : 0,
    detail: { mode: template ? 'template' : 'openai', format, bytes: buffer.length },
  }
}

// ---------- 分派 + 回退 ----------

/**
 * QQ 语音同款（用户锚点 2026-12-11）：直接复用内置 voice 模块的 speak()——aurabot 在 QQ 里
 * 发语音消息（hub.sendVoice → voice.speak）就是这条链：引擎选择、翻唱变声（voice.songVoice →
 * song 模块 RVC）都在模块内完成，鱼端拿到的音频与 QQ 语音同一个音色。
 */
export async function qqVoiceSynth(text, opts = {}, deps = {}) {
  const body = String(text ?? '')
  if (!body.trim()) throw new Error('没有要合成的文字')
  const v = deps.voice
  if (!v || typeof v.speak !== 'function') throw new Error('voice 模块不可用（宿主内置语音模块未加载或版本过旧）')
  const r = await v.speak(body)
  const file = String(r?.file || '')
  if (!file) throw new Error(`voice 模块没有返回音频文件（engine=${r?.engine || '未知'}）`)
  const buffer = fs.readFileSync(file)
  if (!buffer.length) throw new Error('voice 模块返回了空音频文件')
  const kind = detectAudioKind(buffer)
  return {
    buffer,
    mime: kind === 'wav' ? 'audio/wav' : kind === 'mp3' ? 'audio/mpeg' : 'audio/pcm',
    engine: String(r.engine || 'qq-voice'),
    rateHint: kind === 'pcm' ? 24000 : 0,
    detail: { source: 'qq-voice', file },
  }
}

export async function speakText(text, settings = {}, deps = {}) {
  const t0 = typeof deps.now === 'function' ? deps.now() : Date.now()
  let engine = String(settings.engine || 'auto').toLowerCase()
  if (engine === 'local') engine = 'auto' // 「本机自动」= edge→windows 链
  // R54（裁定 2026-12-14）：qq-voice 废弃——宿主 textToSpeech 引擎表从无此值，此前一直
  // windows System.Speech 机械音兜底（不告警、用户误以为 QQ 同款音色）。现按兜底路径处理：
  // 告警日志 + 映射 auto（edge 优先 → windows），不再静默掉进 windows。
  if (engine === 'qq-voice') {
    const warnEarly = typeof deps.log?.warn === 'function' ? (m) => deps.log.warn(m) : null
    warnEarly?.('[aquavoice] 语音引擎 qq-voice 已废弃（R54）：宿主无此引擎，此前一直 windows 机械音兜底；本次按「本机自动」（edge→windows）处理，请在面板换引擎或用音色来源卡（ttsapi）')
    engine = 'auto'
  }
  if (engine === 'off') throw new Error('语音引擎已设为 off（面板「语音引擎」选一个再试）')
  if (!['auto', 'windows', 'edge', 'http'].includes(engine)) {
    throw new Error(`未知语音引擎：${engine}（可选 auto / windows / edge / http）`)
  }
  // auto = 本机路线（edge 可用优先 → windows 兜底）；http 只在显式选择时用，
  // 失败不静默回退——配置错误（HTTP 状态/key/模块缺失）应直接报给调用方，避免掩盖问题。
  const chain = engine === 'auto' ? ['edge', 'windows'] : [engine]
  let lastErr = null
  const warn = typeof deps.log?.warn === 'function' ? (m) => deps.log.warn(m) : null
  for (let i = 0; i < chain.length; i++) {
    const name = chain[i]
    try {
      const r = name === 'windows'
        ? await windowsSynth(text, settings, deps)
        : name === 'http'
          ? await httpSynth(text, settings, deps)
          : await edgeSynth(text, settings, deps)
      const ms = (typeof deps.now === 'function' ? deps.now() : Date.now()) - t0
      return { ...r, ms, requested: engine, fallback: engine === 'auto' && i > 0 }
    } catch (error) {
      lastErr = error
      warn?.(`[aquavoice] 引擎 ${name} 失败：${error.message}`)
    }
  }
  throw new Error(`语音合成失败（引擎 ${engine}）：${lastErr ? lastErr.message : '没有可用引擎'}`)
}

// ---------- 转 16bit PCM WAV（aquafish playWav 硬约束；mp3 类走 ffmpeg） ----------

const EXT_BY_MIME = { 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/pcm': 'pcm' }

/**
 * 转成设备能播的 16bit PCM WAV。
 * pcmRate：裸 PCM 输入的采样率（mime=audio/pcm 时必填）——ffmpeg 只有给 `-f s16le -ar -ac`
 * 才知道怎么解裸流，否则报 "Output file does not contain any stream"。
 */
export async function convertToWav16(buffer, { mime = '', rate = 16000, pcmRate = 0, ffmpegPath = '', timeoutMs = 120000 } = {}, deps = {}) {
  const ff = String(ffmpegPath || '').trim() || 'ffmpeg'
  const ext = EXT_BY_MIME[mime] || 'bin'
  const dir = tmpDir(deps)
  const inFile = path.join(dir, `in.${ext}`)
  const outFile = path.join(dir, 'out.wav')
  // 裸 PCM 没有头部信息，必须显式声明输入格式，否则 ffmpeg 无法探测（实测报 exit 4294967274）
  const inArgs = mime === 'audio/pcm' && Number(pcmRate) > 0
    ? ['-f', 's16le', '-ar', String(Number(pcmRate)), '-ac', '1']
    : []
  try {
    fs.writeFileSync(inFile, buffer)
    let r
    try {
      r = await runCommand(ff, ['-y', '-hide_banner', '-loglevel', 'error', ...inArgs, '-i', inFile, '-ar', String(rate), '-ac', '1', '-sample_fmt', 's16', outFile], { timeoutMs }, deps)
    } catch (error) {
      throw new Error(`ffmpeg 不可用（${error.message}）——安装 ffmpeg 或在面板填 ffmpeg 路径后，mp3 类引擎才能下发给鱼；面板试听不受影响`)
    }
    if (r.code !== 0) throw new Error(`ffmpeg 转 WAV 失败（exit ${r.code}）：${String(r.stderr || '').trim().slice(-300)}`)
    let out = null
    try { out = fs.readFileSync(outFile) } catch { out = null }
    if (!out) throw new Error('ffmpeg 没有产出 WAV 文件')
    const wav = parseWavHeader(out)
    if (!wav || wav.bits !== 16) throw new Error('ffmpeg 产出的不是 16 bit PCM WAV')
    // 归一化自检：设备只按 16000Hz 播、fs≠16000 直接 NAK 拒流，这里不允许悄悄放过非目标采样率
    if (Number(wav.rate) !== Number(rate)) throw new Error(`ffmpeg 产出采样率 ${wav.rate}Hz，不是设备要求的 ${rate}Hz`)
    if (wav.channels !== 1) throw new Error(`ffmpeg 产出 ${wav.channels} 声道，设备只吃 mono`)
    return { buffer: out, rate: wav.rate, channels: wav.channels, bits: 16, durationMs: wav.durationMs, converted: true }
  } finally {
    cleanupDir(dir)
  }
}

export async function toWav16(r, { ffmpegPath = '', rate = 16000 } = {}, deps = {}) {
  const target = Number(rate) || 16000
  if (r && r.mime === 'audio/wav') {
    const wav = parseWavHeader(r.buffer)
    // 设备侧硬约束（R 裁定 + 固件 fs≠16000 直接 NAK ERR_PARAM 拒流）：只放行
    // 16bit / mono / target 采样率三条件同时满足的 WAV；其余一律过 ffmpeg 重采样。
    // 旧实现「原样下发，设备按帧里的采样率播」的假设已被实测证伪（22050 产物导致喇叭电流声/断续）。
    if (wav && wav.bits === 16 && wav.channels === 1 && wav.rate === target) {
      return { buffer: r.buffer, rate: wav.rate, channels: wav.channels, bits: 16, durationMs: wav.durationMs, converted: false }
    }
  }
  // 裸 PCM16（第三方 response_format=pcm）：仅当 rateHint 已等于目标采样率时直接套 WAV 头，
  // 免 ffmpeg；否则（如 24k）必须走 ffmpeg 重采样，设备只吃 16k。
  if (r && r.mime === 'audio/pcm' && Number(r.rateHint) === target) {
    const samples = new Int16Array(r.buffer.buffer, r.buffer.byteOffset, Math.floor(r.buffer.length / 2))
    const wavBuf = encodeWavPcm16(samples, { rate: target, channels: 1 })
    return { buffer: wavBuf, rate: target, channels: 1, bits: 16, durationMs: Math.round((samples.length / target) * 1000), converted: true }
  }
  // 裸 PCM 非目标采样率（典型 24k）：必须告诉 ffmpeg 输入格式，否则解不出流
  const pcmRate = r && r.mime === 'audio/pcm' ? Number(r.rateHint) || 24000 : 0
  return convertToWav16(r.buffer, { mime: r.mime, rate: target, pcmRate, ffmpegPath }, deps)
}
