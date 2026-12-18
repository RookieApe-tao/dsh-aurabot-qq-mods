// TTS 引擎层自检：全部走注入的假进程（deps.spawnFn），不真开 PowerShell、不联网。
// 覆盖：PS 脚本构造与转义 / windows 引擎成功与失败 / edge 引擎探测与失败 /
//       auto 回退链 / 显式引擎不回退 / 未知引擎 / toWav16 直通与 ffmpeg 转换 / WAV 解析。
// 跑法：node test/tts.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  psQuote, buildWindowsScript, windowsSynth, edgeSynth, speakText,
  toWav16, convertToWav16, findEdgeBin, runCommand, detectAudioKind, httpSynth,
} from '../lib/tts.mjs'
import { parseWavHeader, encodeWavPcm16 } from '../lib/wav.mjs'

let pass = 0
const t = async (name, fn) => {
  await fn()
  pass++
  console.log(`  ok  ${name}`)
}

const fakeWav = () => encodeWavPcm16(new Int16Array([0, 100, -100, 500, -500, 0]), { rate: 22050, channels: 1 })
// 设备目标格式（16000Hz / mono / 16bit）：ffmpeg 假产物与直通用例都用它
const wav16k = () => encodeWavPcm16(new Int16Array([0, 100, -100, 500, -500, 0]), { rate: 16000, channels: 1 })
const fakeMp3 = () => Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])

/** 解 EncodedCommand，取 SetOutputToWaveFile 的路径，往那里写假 WAV，返回 exit 0。 */
function fakePsWriteWav(file = fakeWav()) {
  return async (cmd, args) => {
    assert.equal(cmd, 'powershell.exe')
    assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-NonInteractive'])
    const script = Buffer.from(args[3], 'base64').toString('utf16le')
    const m = script.match(/SetOutputToWaveFile\('(.+?)'\)/)
    assert.ok(m, '脚本里要有 SetOutputToWaveFile')
    fs.writeFileSync(m[1], file)
    return { code: 0, stdout: '', stderr: '' }
  }
}

await t('psQuote 转义：单引号翻倍', async () => {
  assert.equal(psQuote("it's"), "it''s")
  assert.equal(psQuote("say 'hi'"), "say ''hi''")
  assert.equal(psQuote('no quote'), 'no quote')
})

await t('buildWindowsScript：选音色/语速/文本都进脚本，语速夹紧 -10..10', async () => {
  const s = buildWindowsScript('你\'好', { voiceName: 'Microsoft Xiaoyi Desktop', speakingRate: 99 }, 'C:\\tmp\\out.wav')
  assert.ok(s.includes("$s.SelectVoice('Microsoft Xiaoyi Desktop')"))
  assert.ok(s.includes("$s.SetOutputToWaveFile('C:\\tmp\\out.wav')"))
  assert.ok(s.includes("$s.Speak('你''好')"))
  assert.ok(s.includes('$s.Rate = 10'))
  const s2 = buildWindowsScript('x', { speakingRate: -99 }, 'o')
  assert.ok(s2.includes('$s.Rate = -10'))
  const s3 = buildWindowsScript('x', {}, 'o')
  assert.ok(!s3.includes('SelectVoice') && !s3.includes('Rate ='))
})

await t('windowsSynth 成功：EncodedCommand 可解码回脚本，产物按 WAV 解析', async () => {
  const r = await windowsSynth('你好', { voiceName: '', speakingRate: 0 }, { spawnFn: fakePsWriteWav() })
  assert.equal(r.engine, 'windows')
  assert.equal(r.mime, 'audio/wav')
  assert.ok(Buffer.isBuffer(r.buffer))
  const wav = parseWavHeader(r.buffer)
  assert.ok(wav && wav.bits === 16 && wav.rate === 22050)
  assert.equal(r.detail.voice, '(系统默认)')
})

await t('windowsSynth 失败：exit≠0 带出 stderr 尾部', async () => {
  await assert.rejects(
    () => windowsSynth('你好', {}, { spawnFn: async () => ({ code: 1, stdout: '', stderr: 'boom boom' }) }),
    /Windows 语音合成失败.*boom boom/s,
  )
})

await t('windowsSynth 失败：exit 0 但没写文件', async () => {
  await assert.rejects(
    () => windowsSynth('你好', {}, { spawnFn: async () => ({ code: 0, stdout: '', stderr: '' }) }),
    /没有产出音频文件/,
  )
})

await t('windowsSynth：空文本直接拒', async () => {
  await assert.rejects(() => windowsSynth('  ', {}, {}), /没有要合成的文字/)
})

await t('edgeSynth 成功：args 带 --voice/--text/--write-media，产物 mp3', async () => {
  const calls = []
  const r = await edgeSynth('你好', { edgeBin: 'X:\\edge\\edge-tts.exe', edgeVoice: 'zh-CN-XiaoyiNeural' }, {
    exists: (f) => f === 'X:\\edge\\edge-tts.exe',
    spawnFn: async (cmd, args) => {
      calls.push({ cmd, args })
      const i = args.indexOf('--write-media')
      fs.writeFileSync(args[i + 1], fakeMp3())
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  assert.equal(r.engine, 'edge')
  assert.equal(r.mime, 'audio/mpeg')
  assert.equal(r.detail.voice, 'zh-CN-XiaoyiNeural')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'X:\\edge\\edge-tts.exe')
  const a = calls[0].args
  assert.equal(a[a.indexOf('--voice') + 1], 'zh-CN-XiaoyiNeural')
  assert.equal(a[a.indexOf('--text') + 1], '你好')
})

await t('edgeSynth：没探测到 edge-tts 给出可读错误（含装法提示）', async () => {
  await assert.rejects(() => edgeSynth('你好', { edgeBin: '' }, { exists: () => false }), /没有找到 edge-tts.*pip install/s)
})

await t('edgeSynth：手填路径不存在原样报出', async () => {
  await assert.rejects(
    () => edgeSynth('你好', { edgeBin: 'D:\\no\\such\\edge-tts.exe' }, { exists: () => false }),
    /路径不存在：D:\\no\\such\\edge-tts\.exe/,
  )
})

await t('findEdgeBin：显式路径存在优先；不存在回探测链；全无回 PATH 裸名', async () => {
  const hit = 'C:\\Aurabot\\pyenv\\Scripts\\edge-tts.exe'
  assert.equal(findEdgeBin({ edgeBin: hit }, { exists: (f) => f === hit }), hit)
  assert.equal(findEdgeBin({ edgeBin: hit }, { exists: () => false }), '')
  assert.equal(findEdgeBin({}, { exists: () => false }), process.platform === 'win32' ? 'edge-tts.exe' : 'edge-tts')
})

await t('speakText auto：edge 不可用回退 windows，fallback=true', async () => {
  const r = await speakText('你好', { engine: 'auto' }, {
    exists: () => false,
    spawnFn: fakePsWriteWav(),
  })
  assert.equal(r.engine, 'windows')
  assert.equal(r.fallback, true)
  assert.equal(r.requested, 'auto')
})

await t('speakText 显式引擎失败不回退', async () => {
  await assert.rejects(
    () => speakText('你好', { engine: 'edge', edgeBin: '' }, { exists: () => false }),
    /语音合成失败（引擎 edge）.*没有找到 edge-tts/s,
  )
})

await t('speakText 未知引擎报错', async () => {
  await assert.rejects(() => speakText('你好', { engine: 'volcano' }, {}), /未知语音引擎：volcano/)
})

// 设备侧硬约束：固件只按 16000Hz 播放且 fs≠16000 直接 NAK ERR_PARAM 拒流
// （s_stream_fs 存了不读，无重采样）。所以直通条件必须是 16bit + mono + 16000Hz 三条件同时成立。
await t('toWav16：已符合 16k/mono/16bit 的 WAV 直通不转换', async () => {
  const buf = encodeWavPcm16(new Int16Array([0, 100, -100, 500, -500, 0]), { rate: 16000, channels: 1 })
  const r = await toWav16({ buffer: buf, mime: 'audio/wav' }, {})
  assert.equal(r.converted, false)
  assert.equal(r.buffer, buf)
  assert.equal(r.rate, 16000)
  assert.equal(r.bits, 16)
  assert.equal(r.channels, 1)
})

await t('toWav16：22050 的 WAV 不再旁路，强制过 ffmpeg 重采样到 16k', async () => {
  const calls = []
  const r = await toWav16({ buffer: fakeWav(), mime: 'audio/wav' }, {}, {
    spawnFn: async (cmd, args) => {
      calls.push({ cmd, args })
      // ffmpeg 产物：16k/mono/16bit
      fs.writeFileSync(args[args.length - 1], encodeWavPcm16(new Int16Array([0, 1, 2, 3]), { rate: 16000, channels: 1 }))
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  assert.equal(r.converted, true)
  assert.equal(r.rate, 16000)
  assert.equal(calls.length, 1)
  const a = calls[0].args
  assert.equal(a[a.indexOf('-ar') + 1], '16000')
  assert.equal(a[a.indexOf('-ac') + 1], '1')
  assert.equal(a[a.indexOf('-sample_fmt') + 1], 's16')
})

await t('toWav16：立体声 WAV 也不直通（设备只吃 mono）', async () => {
  const calls = []
  const r = await toWav16({ buffer: encodeWavPcm16(new Int16Array([0, 1, 2, 3]), { rate: 16000, channels: 2 }), mime: 'audio/wav' }, {}, {
    spawnFn: async (cmd, args) => {
      calls.push({ cmd, args })
      fs.writeFileSync(args[args.length - 1], encodeWavPcm16(new Int16Array([0, 1]), { rate: 16000, channels: 1 }))
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  assert.equal(r.converted, true)
  assert.equal(calls.length, 1)
})

await t('toWav16：mp3 走 ffmpeg（args 带 -sample_fmt s16），converted=true', async () => {
  const calls = []
  const r = await toWav16({ buffer: fakeMp3(), mime: 'audio/mpeg' }, { ffmpegPath: 'X:\\bin\\ffmpeg.exe' }, {
    spawnFn: async (cmd, args) => {
      calls.push({ cmd, args })
      fs.writeFileSync(args[args.length - 1], wav16k()) // 最后一个参数是 out.wav
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  assert.equal(r.converted, true)
  assert.equal(r.rate, 16000)
  assert.equal(calls[0].cmd, 'X:\\bin\\ffmpeg.exe')
  const a = calls[0].args
  assert.ok(a.includes('-sample_fmt') && a[a.indexOf('-sample_fmt') + 1] === 's16')
  assert.ok(a.includes('-ar') && a[a.indexOf('-ar') + 1] === '16000')
  assert.ok(a.includes('-ac') && a[a.indexOf('-ac') + 1] === '1')
})

await t('convertToWav16：spawn 抛错（ffmpeg 不存在）给出可读提示', async () => {
  await assert.rejects(
    () => convertToWav16(fakeMp3(), { mime: 'audio/mpeg' }, { spawnFn: async () => { throw new Error('ENOENT') } }),
    /ffmpeg 不可用.*ENOENT/s,
  )
})

await t('convertToWav16：exit≠0 带出 stderr', async () => {
  await assert.rejects(
    () => convertToWav16(fakeMp3(), { mime: 'audio/mpeg' }, { spawnFn: async () => ({ code: 1, stdout: '', stderr: 'bad input' }) }),
    /ffmpeg 转 WAV 失败.*bad input/s,
  )
})

await t('parseWavHeader：垃圾输入返回 null；合法 WAV 解出字段', async () => {
  assert.equal(parseWavHeader(Buffer.from([1, 2, 3])), null)
  assert.equal(parseWavHeader(Buffer.alloc(60, 7)), null)
  const wav = parseWavHeader(fakeWav())
  assert.equal(wav.bits, 16)
  assert.equal(wav.channels, 1)
  assert.equal(wav.rate, 22050)
  assert.equal(wav.data.length, 12)
})

await t('runCommand 默认实现可跑（node 子进程冒烟）', async () => {
  const r = await runCommand(process.execPath, ['-e', 'console.log(1+1)'], { timeoutMs: 15000 })
  assert.equal(r.code, 0)
  assert.equal(r.stdout.trim(), '2')
})

// ---------- 第三方 TTS（MVP-2） ----------

const res = (body, { status = 200, contentType = 'audio/wav' } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
  text: async () => String(body),
  arrayBuffer: async () => (body instanceof Buffer ? body.buffer.slice(body.byteOffset, body.byteOffset + body.length) : new TextEncoder().encode(String(body)).buffer),
})

await t('detectAudioKind：RIFF/ID3/MPEG帧头/裸数据 分别判 wav/mp3/pcm', () => {
  assert.equal(detectAudioKind(fakeWav()), 'wav')
  assert.equal(detectAudioKind(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')), 'mp3')
  assert.equal(detectAudioKind(Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), 'mp3')
  assert.equal(detectAudioKind(Buffer.alloc(16)), 'pcm')
  assert.equal(detectAudioKind(Buffer.alloc(4)), 'unknown')
})

await t('httpSynth OpenAI 兼容：POST {base}/audio/speech，model/voice/format 进 body，Bearer 进头，WAV 识别', async () => {
  const calls = []
  const fetchFn = async (url, init) => { calls.push({ url, init }); return res(fakeWav()) }
  const r = await httpSynth('你好', { httpUrl: 'https://api.x.com/', httpKey: 'sk-1', httpModel: 'm-1', httpVoice: 'v-1', httpFormat: 'wav' }, { fetchFn })
  assert.equal(r.engine, 'http')
  assert.equal(r.mime, 'audio/wav')
  assert.equal(r.rateHint, 0)
  assert.equal(r.detail.mode, 'openai')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.x.com/audio/speech')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-1')
  const body = JSON.parse(calls[0].init.body)
  assert.deepEqual(body, { model: 'm-1', input: '你好', voice: 'v-1', response_format: 'wav' })
})

await t('httpSynth pcm：裸 24k 流判 pcm，rateHint=24000', async () => {
  const fetchFn = async () => res(Buffer.alloc(64))
  const r = await httpSynth('你好', { httpUrl: 'https://api.x.com', httpFormat: 'pcm' }, { fetchFn })
  assert.equal(r.mime, 'audio/pcm')
  assert.equal(r.rateHint, 24000)
})

await t('httpSynth URL 模板：{text} 编码替换、{apiKey} 替换，GET 不加路径', async () => {
  const calls = []
  const fetchFn = async (url, init) => { calls.push({ url, init }); return res(fakeWav()) }
  await httpSynth('你好 世界', { httpUrl: 'https://gw.io/tts?text={text}&key={apiKey}', httpKey: 'k&1', httpFormat: 'wav' }, { fetchFn })
  assert.equal(calls[0].url, 'https://gw.io/tts?text=' + encodeURIComponent('你好 世界') + '&key=' + encodeURIComponent('k&1'))
  assert.equal(calls[0].init.method, 'GET')
})

await t('httpSynth 失败：HTTP 401 带出状态码与响应片段；未配置地址给可读提示；空音频报错', async () => {
  const fetchFn = async () => res('{"error":"bad key"}', { status: 401 })
  await assert.rejects(() => httpSynth('你好', { httpUrl: 'https://api.x.com' }, { fetchFn }), /第三方 TTS 失败（HTTP 401）.*bad key/s)
  await assert.rejects(() => httpSynth('你好', {}, { fetchFn }), /没有配置第三方 TTS 地址/)
  await assert.rejects(() => httpSynth('你好', { httpUrl: 'https://api.x.com' }, { fetchFn: async () => res(Buffer.alloc(0)) }), /返回了空音频/)
  await assert.rejects(() => httpSynth('  ', { httpUrl: 'https://api.x.com' }, { fetchFn }), /没有要合成的文字/)
})

await t('toWav16 pcm 16k：套 WAV 头免 ffmpeg，产物可被 parseWavHeader 解析', async () => {
  const r = { buffer: Buffer.alloc(320), mime: 'audio/pcm', rateHint: 16000 }
  const out = await toWav16(r, {}, {})
  assert.equal(out.converted, true)
  assert.equal(out.rate, 16000)
  assert.equal(out.bits, 16)
  assert.equal(out.channels, 1)
  const h = parseWavHeader(out.buffer)
  assert.ok(h && h.bits === 16 && h.rate === 16000)
  assert.equal(out.durationMs, 10) // 160 samples / 16k = 10ms
})

await t('toWav16 pcm 24k：不再原样套头（设备吃不下），过 ffmpeg 并显式声明输入格式', async () => {
  const calls = []
  const out = await toWav16({ buffer: Buffer.alloc(480), mime: 'audio/pcm', rateHint: 24000 }, {}, {
    spawnFn: async (cmd, args) => {
      calls.push({ cmd, args })
      fs.writeFileSync(args[args.length - 1], wav16k())
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  assert.equal(out.converted, true)
  assert.equal(out.rate, 16000)
  assert.equal(calls.length, 1)
  const a = calls[0].args
  // 裸 PCM 必须先告诉 ffmpeg 输入是 s16le/24000/mono，否则 "does not contain any stream"
  const iAt = a.indexOf('-i')
  assert.ok(iAt > 0)
  const before = a.slice(0, iAt).join(' ')
  assert.match(before, /-f s16le/)
  assert.match(before, /-ar 24000/)
})

await t('convertToWav16：ffmpeg 产出采样率不是 16k 时报错（不允许悄悄放过）', async () => {
  await assert.rejects(
    () => convertToWav16(fakeMp3(), { mime: 'audio/mpeg' }, {
      spawnFn: async (cmd, args) => {
        fs.writeFileSync(args[args.length - 1], fakeWav()) // 22050，不合设备要求
        return { code: 0, stdout: '', stderr: '' }
      },
    }),
    /采样率 22050Hz.*不是设备要求的 16000Hz/,
  )
})

await t('speakText：engine=http 显式失败不回退（HTTP 错误直接透出）', async () => {
  const fetchFn = async () => res('denied', { status: 403 })
  await assert.rejects(
    () => speakText('你好', { engine: 'http', httpUrl: 'https://api.x.com' }, { fetchFn }),
    /语音合成失败（引擎 http）.*HTTP 403/s,
  )
})

await t('speakText：engine=http 成功全链路（pcm → WAV）', async () => {
  const fetchFn = async () => res(Buffer.alloc(48))
  const r = await speakText('你好', { engine: 'http', httpUrl: 'https://api.x.com', httpFormat: 'pcm' }, { fetchFn })
  assert.equal(r.engine, 'http')
  assert.equal(r.requested, 'http')
  assert.equal(r.fallback, false)
})

console.log(`tts.test: ${pass} passed`)
