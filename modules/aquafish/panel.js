// panel.js —— 桌面机器鱼 · 面板（胶囊 tab：连接 / 对讲 / 语音 / 显示与素材 / 摄像头 / 舵机 / 关于）
// 契约（API.md §自己画面板 + client.js ExtPanel）：本文件以 (React, h, ui, call) 执行，
// 最后 return 一个 React 组件。ui 里有 Card/Btn/Switch/Row/Empty/Select/Seg/Range。
// 布局：宿主模块区块 = 设置表单卡片 + panel.js 输出（client.js ExtPage），
// 表单卡片只在 settings 非空时渲染——index.mjs 已把 settings 置空，宿主卡片消失，
// 字段表单全部迁到这里（FIELDS，与 index.mjs DEFAULTS 一一对应）；tab 用 ui.Seg
// （div.ab-seg + 选中 .on，与设置「平台」页胶囊同款控件与样式），选中状态记 localStorage。
// STM32 串口轨仍保留在协议和连接层，面板不再暴露旧的「串口助手」入口。
// 草稿流：改动一律走 draftSettings/setSettings（与宿主草稿共用撤销/离开提醒），底部
// 「保存设置」统一落盘（save = POST /save，宿主随后刷新面板）；call(p, body?) 调
// index.mjs api.route 的面板接口（不带 body=GET）。

const { useState, useEffect } = React

// ---------- tab 与字段定义（新增设置要同步 index.mjs DEFAULTS 和这里的 FIELDS） ----------

const TABS = [   // 选项形状对齐 ui.Seg 契约：{value, label}
  { value: 'conn', label: '连接' },
  { value: 'talk', label: '对讲' },
  { value: 'voice', label: '语音合成' },
  { value: 'feedback', label: '显示与素材' },
  { value: 'camera', label: '摄像头' },
  { value: 'servo', label: '舵机' },
  { value: 'about', label: '关于' },
]

const TAB_KEY = 'aquafish.panelTab'

// 字段表（迁自原宿主自动表单，text 加 tab/group 归属）。type：select / switch / number / text / password。
const FIELDS = [
  { tab: 'voice', group: '语音引擎', key: 'engine', label: '语音引擎', type: 'select', options: [
    { label: '本机自动（edge-tts 可用优先，Windows 本机兜底）', value: 'auto' },
    { label: 'Windows 本机语音（零依赖，离线可用）', value: 'windows' },
    { label: 'edge-tts（在线，音质好；需 pip install edge-tts）', value: 'edge' },
    { label: '第三方 TTS API（OpenAI 兼容 / URL 模板，见「第三方 TTS」卡片）', value: 'http' },
    { label: 'off（不合成语音）', value: 'off' },
  ], hint: 'qq-voice 已废弃（R54，2026-12-14）：宿主引擎表从无此值、一直 windows 机械音兜底；音色请用「音色来源」卡（ttsapi=MiMo/茉莉等）或本机自动' },
  { tab: 'voice', group: 'Windows 本机语音', key: 'voiceName', label: '音色', type: 'text', placeholder: '留空 = 系统默认（可点下面「列出音色」后选）', hint: '「列出音色」拉系统已装音色（powershell System.Speech，模块侧缓存 5 分钟）；也可以直接填名字（选中下拉后这里就是所选音色名）' },
  { tab: 'voice', group: 'Windows 本机语音', key: 'speakingRate', label: '语速（-10 ~ 10）', type: 'number', min: -10, max: 10, step: 1, hint: '0 = 正常；正数快、负数慢' },
  { tab: 'voice', group: 'edge-tts（可选）', key: 'edgeVoice', label: 'edge 音色', type: 'text', placeholder: 'zh-CN-XiaoyiNeural', hint: '中文常用 zh-CN-XiaoyiNeural / zh-CN-YunxiNeural / zh-CN-XiaoxiaoNeural；edge 走微软在线服务，断网时自动引擎会回退 Windows 本机' },
  { tab: 'voice', group: 'edge-tts（可选）', key: 'edgeBin', label: 'edge-tts 路径（可选）', type: 'text', placeholder: 'C:\\Aurabot\\pyenv\\Scripts\\edge-tts.exe', hint: '留空自动探测（C:\\Aurabot\\pyenv → ~/Aurabot/pyenv → PATH）；装法：pip install edge-tts' },
  { tab: 'voice', group: '第三方 TTS', key: 'httpUrl', label: '接口地址', type: 'text', placeholder: 'https://api.openai.com  或  https://gw.example.com/tts?text={text}&key={apiKey}', hint: '两种形态自动判别：地址含 {text} = URL 模板 GET（{apiKey} 同理替换）；否则按 OpenAI 兼容 POST {地址}/audio/speech（硅基流动 / 火山方舟兼容端点都可用）' },
  { tab: 'voice', group: '第三方 TTS', key: 'httpKey', label: 'API Key（可选）', type: 'password', placeholder: 'sk-…', hint: 'OpenAI 兼容模式作 Bearer 头；模板模式替换 {apiKey} 占位。只存在本机模块设置里' },
  { tab: 'voice', group: '第三方 TTS', key: 'httpModel', label: '模型', type: 'text', placeholder: 'tts-1', hint: '仅 OpenAI 兼容模式用（硅基流动填 FunAudioLLM/CosyVoice2-0.5B 之类）' },
  { tab: 'voice', group: '第三方 TTS', key: 'httpVoice', label: '音色', type: 'text', placeholder: 'alloy', hint: '仅 OpenAI 兼容模式用' },
  { tab: 'voice', group: '第三方 TTS', key: 'httpFormat', label: '返回格式', type: 'select', options: [
    { label: 'pcm（24k 16bit 裸流，套 WAV 头免 ffmpeg，推荐）', value: 'pcm' },
    { label: 'wav（16bit 直通或经 ffmpeg 重采样）', value: 'wav' },
    { label: 'mp3（鱼端播放需要 ffmpeg 转 WAV）', value: 'mp3' },
  ], hint: '选 pcm 最稳：不需要 ffmpeg 就能下发鱼端；mp3 在没 ffmpeg 时试听可以、鱼端说话会报「ffmpeg 不可用」' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'talkback', label: '鱼对讲自动回复', type: 'switch', hint: '按下鱼身上的按键说话，松手后自动识别并用 TTS 从鱼喇叭回答；关掉后按键录音仍落盘但不回复' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'talkInjectMode', label: '对讲目标', type: 'select', options: [
    { label: '专用硬件会话（默认·保守：独立后台会话，不干扰私聊）', value: 'session' },
    { label: '主人私聊（带完整聊天上下文；主人正和她说话时自动让位不插队）', value: 'owner-private' },
  ], hint: '对讲与鱼动作反馈共用会话目标。主人私聊模式沿用该会话上下文，语音对讲由鱼身喇叭回答。' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'ownerChatId', label: '主人 QQ（私聊注入用）', type: 'text', placeholder: '填 QQ 号或 private:QQ 号；留空自动找', hint: '仅「主人私聊」模式用；留空则自动从会话列表里找第一个私聊会话' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'talkMemory', label: '对讲内容进记忆', type: 'switch', hint: '开：主人说的话+鱼的回复写入记忆体系（tags「对讲」）；专用会话模式回答前还会挂【想起的旧事】检索；私聊模式由宿主自动检索' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrMode', label: '识别引擎', type: 'select', options: [
    { label: '豆包（火山引擎流式识别 2.0，需填写 Key）', value: 'doubao' },
    { label: 'OpenAI 兼容接口（如硅基流动，自带 key）', value: 'openai' },
    { label: '本地 faster-whisper（离线可用，每次调用慢几秒）', value: 'local' },
    { label: '宿主语音识别（DSH speechToText，可选回退）', value: 'dsh' },
    { label: '关闭（fish_hear 会提示未开启）', value: 'off' },
  ], hint: '对讲链路：按键说话 → 鱼端录音（16kHz PCM16 WAV）→ 这里选的引擎转文字 → AI 回复 → TTS 从鱼喇叭播出。识别配置都在本模块内，不依赖 DSH 层设置' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrDoubaoKey', label: '豆包 API Key（火山引擎）', type: 'password', placeholder: '请填写火山引擎「流式语音识别 2.0」API Key', hint: '仅豆包引擎使用；不会内置或自动读取其他项目的凭据' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrDoubaoModel', label: '豆包识别模型', type: 'text', placeholder: 'seed-asr-realtime-2.0', hint: 'doubao 引擎用；默认 seed-asr-realtime-2.0' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrDoubaoResourceId', label: '豆包资源 ID', type: 'text', placeholder: 'volc.seedasr.sauc.trial', hint: 'doubao 引擎用；必须匹配控制台开通的资源（trial=免费试用版 / duration=正式计时版），不匹配会 403' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrLocalPython', label: '本地识别 Python 路径', type: 'text', placeholder: 'DSH runtime python（已预填）', hint: 'local 引擎用；要装了 faster_whisper 的 python（DSH 自带 runtime 已预填且已验证）' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrLocalModel', label: '本地识别模型目录', type: 'text', placeholder: 'faster-whisper CTranslate2 模型目录（已预填 base）', hint: 'local 引擎用；已预填面试助手下好的 base 模型；换 small 目录质量更高但每次慢几秒' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrBaseUrl', label: '接口地址（OpenAI 兼容）', type: 'text', placeholder: 'https://api.siliconflow.cn/v1', hint: '仅 openai 引擎用；POST {地址}/audio/transcriptions，multipart 上传 fish.wav' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrApiKey', label: 'API Key（OpenAI 兼容）', type: 'password', placeholder: 'sk-…', hint: '仅 openai 引擎用，Bearer 头；只存在本机模块设置里' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'asrModel', label: '模型（OpenAI 兼容）', type: 'text', placeholder: 'whisper-1', hint: '仅 openai 引擎用；硅基流动填 FunAudioLLM/SenseVoiceSmall' },
  { tab: 'voice', group: '播放', key: 'ffmpegPath', label: 'ffmpeg 路径（可选）', type: 'text', placeholder: '留空 = PATH 里的 ffmpeg', hint: 'mp3 类引擎（edge / 第三方 mp3）转成鱼要的 16bit WAV 时用；只装 ffmpeg 本体就够' },
  { tab: 'voice', group: '翻唱变声（预留）', key: 'rvcModelPath', label: '翻唱模型路径（.pth）', type: 'text', placeholder: '填入已训练的 .pth 模型路径后启用', hint: '纯配置预留（用户拍板：本机暂无训练语料）：先留空。填了路径也不会立刻变声——变声链路（RVC 推理）在下期接上；届时填路径即用。未配置时一切提示「未配置翻唱，按原声播放」' },
  { tab: 'talk', group: '语音识别（对讲）', key: 'talkVoiceSource', label: '对讲音色来源', type: 'select', options: [
    { label: '使用语音合成设置', value: 'voice' }, { label: '使用翻唱变声', value: 'song' },
    { label: '配置 TTS API 音色', value: 'ttsapi' },
  ], hint: '第三方接口和音色在语音合成页设置。' },
  // —— 连接 tab ——
  {
    tab: 'conn', group: '连接参数', key: 'transport', label: '连接方式', type: 'select',
    options: [
      { label: '网络（ESP32-S3 经 Wi-Fi）', value: 'ws' },
      { label: '串口（STM32F407 + USB-TTL · 暂停开发）', value: 'serial' },
      { label: 'TCP 直连（局域网，本期未实现）', value: 'tcp' },
    ],
    hint: '网络模式填写服务器地址、设备 ID 和令牌。STM32 兼容串口仍可在高级连接中配置；连上后自动识别板型。TCP 直连暂未实现。',
  },
  // —— STM32 兼容连接字段：保留协议能力，但不再单独占用面板入口 ——
  { tab: 'conn', group: '高级连接', key: 'serialPort', label: '串口端口（兼容）', type: 'text', placeholder: 'COM5', hint: '保留 STM32 兼容链路配置；当前主路径是网络连接。协议与底层能力仍保留。' },
  { tab: 'conn', group: '高级连接', key: 'baudRate', label: '串口波特率（兼容）', type: 'number', min: 9600, max: 2000000, step: 1, hint: 'STM32 兼容链路使用，默认 921600（8N1）' },
  { tab: 'conn', group: '连接参数', key: 'wsUrl', label: '服务器地址（WebSocket）', type: 'text', placeholder: 'wss://中转站地址/aufish/v1', hint: '只用网络时填。哑管道中转站由官方提供，不开放自建；填到 /aufish/v1 即可，只填域名会自动补路径、role=pc 和 id' },
  { tab: 'conn', group: '连接参数', key: 'deviceId', label: '设备 ID', type: 'text', placeholder: 'A1B2C3', hint: '板子 MAC 后 6 位，会作为 ?id= 带上' },
  { tab: 'conn', group: '连接参数', key: 'deviceToken', label: '设备令牌', type: 'password', hint: '服务器下发的 Bearer token；填错会得到「鉴权失败（HTTP 401/403）」' },
  { tab: 'conn', group: '连接参数', key: 'autoConnect', label: '自动连接 / 断线重连', type: 'switch' },
  { tab: 'conn', group: '连接参数', key: 'reconnectMs', label: '重连间隔（毫秒）', type: 'number', min: 1000, max: 60000, step: 500, hint: '仅串口用；网络模式按 1/2/4/8/16/30 s 自动退避' },
  // —— 反馈 tab（用户拍板：播放语音量 / 访问安全 从连接 tab 迁出，语义不变；连接 tab 只留连接类） ——
  { tab: 'feedback', group: '播放与音量', key: 'defaultVolume', label: '默认音量', type: 'number', min: 0, max: 100, step: 1 },
  { tab: 'feedback', group: '播放与音量', key: 'paceRealtime', label: '按真实时间节奏播放', type: 'switch', hint: '关掉会把整个 WAV 尽快灌进链路（调试用，可能溢出设备缓冲）' },
  { tab: 'talk', group: '待机采音', key: 'wakeEnabled', label: '待机采音', type: 'switch', hint: '仅控制鱼麦待机旁路；关闭时 PTT、播报和其它功能不受影响' },
  { tab: 'talk', group: '待机采音', key: 'wakeWord', label: '唤醒词', type: 'text', placeholder: '你好小鱼', hint: '待机采音识别到该词后才进入对讲；PTT 不受此设置影响' },
  { tab: 'feedback', group: '访问安全', key: 'allowSocialReadOnly', label: '只读工具放宽到群聊', type: 'switch', hint: '打开后 fish_status / fish_ping / fish_version 允许在群里用（仍复核主人身份）；动作类永远只给主人' },
  { tab: 'feedback', group: '访问安全', key: 'ownerIds', label: '主人 ID 白名单（可选）', type: 'text', placeholder: '12345678,87654321', hint: '仅进一步限制已通过宿主认证的主人。多个 ID 用逗号分隔，留空则只按宿主认证。' },
  // —— R56 自动对账预传（反馈 tab；上限默认 0=不设限，固件真实配额由设备回报） ——
  { tab: 'feedback', group: '动画预传（R56）', key: 'animAutoPrefill', label: '连上自动对账补传', type: 'switch', hint: '设备 WS 连上（或重启重连）后按这台设备最近确认的清单补传，首次空设备需手动上传（PSRAM 掉电即失，这是必需品）；音频优先让路（R42），失败退避 30s/2min/10min' },
  { tab: 'feedback', group: '动画预传（R56）', key: 'animPrefillMaxSegs', label: '预传段数上限', type: 'number', min: 0, step: 1, hint: '0=不设限（取这台设备的全部记录）；正整数=取前 N 段。实际能否装下由设备按固件配额判定（不足回 ERR_NOMEM）' },
  { tab: 'feedback', group: '动画预传（R56）', key: 'animPrefillMaxMB', label: '预传兆数上限（MB）', type: 'number', min: 0, step: 1, hint: '0=不设限；正整数=Σ size ≤ N MB 才补传。设备真实剩余容量会另外计算，不会突破物理上限' },
  { tab: 'camera', group: '拍摄', key: 'cameraSize', label: '分辨率', type: 'select', initial: '640x480',
    options: ['320x240', '640x480', '800x600', '1024x768', '1280x1024', '1600x1200'].map(value => ({
      value, label: value.replace('x', ' × ') + (value === '320x240' ? ' · 已验证 JPEG 结构' : value === '640x480' ? ' · 默认，待验证' : ' · 待验证'),
    })) },
  { tab: 'camera', group: '拍摄', key: 'cameraQuality', label: 'JPEG 质量参数', type: 'number', initial: 12, min: 4, max: 30, step: 1, hint: '4 最清晰，30 文件最小。照片超限时降低分辨率或调大此数值。' },
  { tab: 'camera', group: '拍摄', key: 'cameraSave', label: '保存照片到本机', type: 'switch', initial: false, hint: '默认关闭。开启后保留最近 20 张，关闭不会删除之前保存的照片。' },
  { tab: 'camera', group: '识别', key: 'visionMode', label: '模型来源', type: 'select', initial: 'independent', options: [
    { value: 'independent', label: '独立 API · OpenAI 兼容' }, { value: 'host', label: '复用宿主模型' },
  ] },
  { tab: 'camera', group: '识别', key: 'visionBaseUrl', label: '服务地址', type: 'text', initial: '', placeholder: 'https://example.com/v1', hint: '填写基础地址，不含 /chat/completions 或密钥。更换地址后需重新设置密钥。' },
  { tab: 'camera', group: '识别', key: 'visionModel', label: '视觉模型', type: 'text', initial: '', placeholder: '服务商提供的多模态模型 ID' },
  { tab: 'camera', group: '识别', key: 'visionHostModel', label: '识图模型', type: 'select', initial: '',
    options: [{ value: '', label: '跟随宿主识图设置' }] },
  { tab: 'camera', group: '来源', key: 'cameraVoiceEnabled', label: '允许语音拍照', type: 'switch', initial: false, hint: '没有声纹验证。开启后附近的人也能用语音触发拍照和识别。' },
  { tab: 'camera', group: '来源', key: 'cameraVoiceDisplaySec', label: '语音拍照上屏时间', type: 'number', initial: 3, min: 0, max: 10, step: 1, hint: '仅影响语音拍照，单位为秒。默认 3 秒，设为 0 不上屏。' },
  { tab: 'camera', group: '来源', key: 'cameraQqEnabled', label: '允许 QQ 主人私聊拍照', type: 'switch', initial: false, hint: '仅限宿主认证的 QQ 主人私聊。若设置了主人白名单，还须在名单内。只向原私聊回复文字，不发照片、不上屏、不外放。' },
]

const byGroup = (tab, group) => FIELDS.filter((f) => f.tab === tab && f.group === group)

function VoiceSettings({ tab, d, patch, toast }) {
  const [status, setStatus] = useState(null)   // /status { engine, edgeFound, rvcConfigured, fish }
  const [voices, setVoices] = useState(null)   // /windows-voices
  const [listingVoices, setListingVoices] = useState(false)
  const [text, setText] = useState('你好，我是桌面机器鱼，很高兴见到你。')
  const [previewing, setPreviewing] = useState(false)
  const [audio, setAudio] = useState(null)     // { src, engine, ms }
  const [asrTesting, setAsrTesting] = useState(false)
  const [asrTest, setAsrTest] = useState(null) // { ok, mode, message }

  useEffect(() => {
    let alive = true
    call('/status').then((r) => { if (alive && r && r.ok) setStatus(r) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const listVoices = async () => {
    setListingVoices(true)
    try {
      const r = await call('/windows-voices')
      if (r && r.ok) {
        setVoices(r.voices || [])
        toast(`列到 ${(r.voices || []).length} 个系统音色${r.cached ? '（缓存）' : ''}`)
      } else toast((r && r.message) || '列音色失败', 'err')
    } catch (error) { toast('列音色失败：' + error.message, 'err') }
    setListingVoices(false)
  }

  const preview = async () => {
    const t = String(text || '').trim()
    if (!t) { toast('先写一句要试听的话', 'err'); return }
    setPreviewing(true)
    try {
      const r = await call('/preview', {
        text: t,
        settings: {
          engine: d.engine, voiceName: d.voiceName, speakingRate: d.speakingRate,
          edgeVoice: d.edgeVoice, edgeBin: d.edgeBin, ffmpegPath: d.ffmpegPath,
          httpUrl: d.httpUrl, httpKey: d.httpKey, httpModel: d.httpModel, httpVoice: d.httpVoice, httpFormat: d.httpFormat,
        },
      })
      if (r && r.ok) {
        setAudio({ src: `data:${r.mime};base64,${r.data}`, engine: r.engine, ms: r.ms })
        toast(`合成成功：${r.engine} · ${r.ms}ms`)
      } else toast((r && r.message) || '合成失败', 'err')
    } catch (error) { toast('合成失败：' + error.message, 'err') }
    setPreviewing(false)
  }

  // 字段渲染：select→ui.Select，switch→ui.Switch，text/number→ab-input
  const renderField = (f) => {
    const val = d[f.key]
    const ctl = f.type === 'select'
      ? h(ui.Select, { value: String(val ?? ''), options: f.options, onChange: (v) => patch({ [f.key]: v }), placeholder: f.placeholder, width: '100%' })
      : f.type === 'switch'
        ? h(ui.Switch, { checked: val === true, onChange: (v) => patch({ [f.key]: v }), label: f.label })
        : h('input', {
          className: 'ab-input',
          type: f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text',
          value: String(val ?? ''),
          placeholder: f.placeholder || '',
          min: f.min, max: f.max, step: f.step,
          style: { width: '100%' },
          onChange: (e) => {
            const v = e && e.target ? e.target.value : ''
            if (f.type === 'number') {
              if (v === '' || !Number.isFinite(Number(v))) return // 空串不写草稿
              patch({ [f.key]: Number(v) })
            } else {
              patch({ [f.key]: v })
            }
          },
        })
    return h(ui.Row, { key: f.key, label: f.label, hint: f.hint }, ctl)
  }

  const cardOf = (title, desc, fields) => h(ui.Card, { title, desc }, fields.map(renderField))

  const engineCard = h('div', null,
    cardOf('语音引擎', '改完点底部「保存设置」生效；试听按当前草稿即时生效', byGroup('voice', '语音引擎')),
    h('div', { className: 'ab-small ab-muted', style: { margin: '4px 0 10px' } },
      status
        ? `当前状态：${status.engineNotice ? status.engineNotice + '；' : ''}实际引擎 ${status.engine} · 对讲音色来源 ${status.talkVoiceSourceLabel || status.talkVoiceSource || '语音配置'}${status.edgeFound ? ' · edge-tts 已找到' : ' · edge-tts 未找到（自动引擎会用 Windows 本机）'}`
        : '状态读取中…'))

  const windowsCard = h(ui.Card, { title: 'Windows 本机语音', desc: '零依赖、离线可用；音色与语速只影响 windows 引擎' },
    h(ui.Row, { label: '系统音色', hint: '点「列出音色」后下拉选择，选中即写入「音色」字段' },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
        h(ui.Btn, { onClick: listVoices, disabled: listingVoices }, listingVoices ? '列音色中…' : '列出音色'),
        voices
          ? h(ui.Select, {
            value: String(d.voiceName || ''),
            options: voices.map((v) => ({ value: v, label: v })),
            onChange: (v) => patch({ voiceName: v }),
            placeholder: voices.length ? '选一个系统音色（或留空用默认）' : '系统没列到音色',
            width: '60%',
          })
          : h('span', { className: 'ab-small ab-muted' }, '点「列出音色」加载')),
      voices ? null : h('div', { className: 'ab-small ab-muted', style: { marginTop: 4 } }, ' powershell 探测第一次较慢（几秒），结果缓存 5 分钟。')),
    byGroup('voice', 'Windows 本机语音').map(renderField))

  const edgeCard = cardOf('edge-tts（可选）', '音质更好但要联网；不装也能用（自动引擎回退 Windows 本机）', byGroup('voice', 'edge-tts（可选）'))
  const httpCard = h(ui.Card, { title: '第三方 TTS', desc: 'OpenAI 兼容 /audio/speech 或任意 URL 模板；引擎选「第三方 TTS API」才走这条线' },
    byGroup('voice', '第三方 TTS').map(renderField),
    status && status.httpConfigured === false && String(d.engine) === 'http'
      ? h('div', { className: 'ab-small', style: { color: '#b45309', marginTop: 4 } }, '引擎已选第三方但「接口地址」为空——先填地址再保存/试听')
      : null)
  const playCard = cardOf('播放', 'mp3→WAV 转换。默认音量在反馈页设置。', byGroup('voice', '播放'))
  const asrCard = h(ui.Card, { title: '语音识别（对讲）', desc: 'fish_hear / 按键对讲：鱼录音（16kHz mono PCM16 WAV）→ 文字。识别服务在模块内配置（主路径豆包/OpenAI 兼容/本地 faster-whisper）；「宿主 DSH 语音识别」仅作可选回退，不用去 DSH 设置里折腾' },
    byGroup('talk', '语音识别（对讲）').map(renderField),
    status && status.asr && status.asr.mode === 'doubao' && status.asr.doubaoConfigured === false
      ? h('div', { className: 'ab-small', style: { color: '#b45309', marginTop: 4 } }, '识别引擎选了豆包但「豆包 API Key」为空——填 Key 或换引擎')
      : null,
    status && status.asr && status.asr.mode === 'openai' && status.asr.openaiConfigured === false
      ? h('div', { className: 'ab-small', style: { color: '#b45309', marginTop: 4 } }, '识别引擎选了 OpenAI 兼容但「接口地址」为空——先填地址再保存')
      : null,
    status && status.asr && status.asr.mode === 'dsh' && status.asr.dshStt === false
      ? h('div', { className: 'ab-small', style: { color: '#b45309', marginTop: 4 } }, '回退模式的宿主语音识别没开启——建议直接用豆包/OpenAI 兼容，不必去 DSH 设置里折腾')
      : null,
    h('div', { style: { marginTop: 8 } },
      h(ui.Btn, {
        onClick: async () => {
          setAsrTesting(true)
          setAsrTest(null)
          try {
            const r = await call('/asr/test', {})
            setAsrTest(r)
            if (!r || r.ok !== true) toast(r && r.message ? `识别测试失败：${r.message}` : '识别测试失败')
          } catch (error) {
            setAsrTest({ ok: false, message: error.message })
          } finally {
            setAsrTesting(false)
          }
        },
        disabled: asrTesting,
      }, asrTesting ? '测试中…（本地引擎要等模型加载）' : '测试识别服务'),
      asrTest
        ? h('div', { className: 'ab-small', style: { marginTop: 4, color: asrTest.ok ? '#15803d' : '#b45309' } }, asrTest.message)
        : null))
  const rvcCard = cardOf('翻唱变声（预留）', '纯配置预留：填入 .pth 路径后待下期变声链路接上即用', byGroup('voice', '翻唱变声（预留）'))

  const previewCard = h(ui.Card, { title: '试听（不经过鱼）', desc: '面板直接合成播放，检查引擎/音色效果；按未保存草稿试听' },
    h(ui.Row, { label: '试听文字' },
      h('textarea', {
        className: 'ab-input', rows: 3, value: text,
        style: { width: '100%' },
        placeholder: '写一句要试听的话',
        onChange: (e) => setText(e && e.target ? e.target.value : ''),
      })),
    h(ui.Row, { label: '合成并播放' },
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h(ui.Btn, { kind: 'primary', onClick: preview, disabled: previewing }, previewing ? '合成中…' : '试听'),
        audio ? h('span', { className: 'ab-small ab-muted' }, `${audio.engine} · ${audio.ms}ms`) : null)),
    audio
      ? h('div', { style: { marginTop: 8 } },
        h('audio', { controls: true, autoPlay: true, src: audio.src, style: { width: '100%' } }),
        h('div', { className: 'ab-small ab-muted', style: { marginTop: 4 } }, '这里使用浏览器播放。要测试鱼身喇叭，请先保存设置，再到「对讲」点击「在鱼上试听已保存的配置」。'))
      : null)


  return h('div', null, tab === 'talk' ? asrCard :
    [engineCard, windowsCard, edgeCard, httpCard, playCard, rvcCard, previewCard])
}

function ServoPanel() {
  const [state,setState] = useState(null)
  const [speeds,setSpeeds] = useState({full:200,legacy:60})
  const [edge,setEdge] = useState(null)
  const [unloaded,confirm] = useState(false)
  const [busy,setBusy] = useState('')
  const lock = React.useRef({id:0})
  const distance = s => Math.max(Math.abs(s.targetYaw-s.yaw),Math.abs(s.targetPitch-s.pitch))
  const [alert,setAlert] = useState('')
  const [preview,setPreview] = useState(null)
  const cancelDrag = () => { lock.current.drag=null; setPreview(null) }
  const run = async (action, settle=3, attempt=0, target, confirmEdge=false) => {
    const req = lock.current
    if (req.busy && action !== 'stop') return
    const motion = /^(yaw|pitch)/.test(action)
    if (motion && state?.fullRange && !state.edgeConfirmed && !confirmEdge) {
      const yaw=action.startsWith('yaw')
      const n=target??((yaw?state.targetYaw:state.targetPitch)+(action.endsWith('Plus')?20:-20))
      if (n<1000 || n>2000) {
        clearTimeout(req.settle)
        setEdge({action,target,n,title:yaw?'水平':'俯仰',token:state.token})
        return
      }
    }
    const id = ++req.id
    cancelDrag()
    clearTimeout(req.settle)
    clearTimeout(req.retry)
    req.busy = true
    setBusy(action)
    confirm(false)
    setEdge(null)
    const failure = message => {
      clearTimeout(req.expiry)
      req.expiry = null
      const delay = [900,1800,3600][attempt]
      const detail = String(message || '设备未返回有效状态').slice(0,200)
      if (action !== 'status') setAlert((action==='stop'?'停止未确认':'操作未确认')+' · '+detail+'。未重发动作，必要时切断舵机电源。')
      setState({ok:false,message:detail+(delay?' · 稍后自动复查 '+(attempt+1)+'/3':' · 请检查连接后刷新状态')})
      if (delay) req.retry = setTimeout(() => {
        if (id===req.id) run('status',settle,attempt+1)
      },delay)
    }
    try {
      const body = {action}
      if (!['status','stop'].includes(action)) body.token = state?.token
      if (action === 'arm') body.unloaded=unloaded
      if (motion) {
        body.speed=speed
        if (confirmEdge) body.confirmEdge=true
      }
      if (target !== undefined) body.target=target
      const result = await call('/servo-debug',body)
      if (id !== req.id) return
      if (!result?.ok || typeof result.armed!=='boolean' || !result.token) {
        failure(result?.message || result?.error?.message || result?.error)
        return
      }
      if (action !== 'status') setAlert('')
      setState(result)
      if (!result.armed) {
        clearTimeout(req.expiry)
        req.expiry = null
        return
      }
      // Status rotates the server token. Never retry a motion or renew PWM.
      if (action !== 'status' || !req.expiry) {
        clearTimeout(req.expiry)
        req.expiry = setTimeout(() => {
          req.expiry = null
          if (!req.busy) run('status',0)
        }, 12300)
      }
      if (settle > 0 && (distance(result) || action==='arm')) {
        const delay = action==='arm' ? 850 : 120+Math.ceil(1000*distance(result)/result.speed)
        req.settle = setTimeout(() => {
          if (id===req.id && !req.drag) run('status',settle-1,attempt)
        }, delay)
      }
    } catch (e) {
      if (id === req.id) failure(e?.message || '请求未确认，请检查连接')
    } finally {
      if (id === req.id) { req.busy = false; setBusy('') }
    }
  }
  useEffect(() => {
    const req = lock.current
    run('status')
    return () => {
      ++req.id
      req.busy = false
      clearTimeout(req.settle)
      clearTimeout(req.retry)
      clearTimeout(req.expiry)
    }
  }, [])
  const ready = !!state?.ok
  const armed = ready && state.armed
  const moving = armed && distance(state)>0
  const outside = armed && state.canMove===false
  const full=!!state?.fullRange, fixed=!full && !!state?.supportsExtended
  const [lo,hi] = full ? [500,2500] : fixed ? [1000,2000] : [1400,1600]
  const speedKey=full?'full':'legacy'
  const speed=fixed?120:speeds[speedKey]
  const reason = busy ? (busy==='status'?'正在读取设备状态…':'等待设备确认…') :
    !ready ? state?.message || '请读取设备状态' :
    !armed ? (unloaded?'使能将让两路立即回到 1500 µs。':'请先卸下舵盘、确认空载，再使能双轴。') :
    outside ? '控制连接已变化，请停止输出并重新使能。' :
    moving ? '正在移动，等两轴到位后可继续点动。' : '拖动预览，松开后移动。也可用方向键微调，另一轴保持输出。'
  const row = {display:'flex',flexWrap:'wrap',alignItems:'center',gap:10}
  const spread = {...row,justifyContent:'space-between'}
  const sub = {color:'var(--ab-sub)',fontSize:13,lineHeight:1.6}
  const button = (text,action,enabled,kind='',style={},label=text) =>
    h('button',{type:'button',className:'ab-btn '+kind,style:{justifyContent:'center',...style},
      disabled:action!=='stop' && (!enabled || !!busy),'aria-label':label,onClick:()=>run(action)},text)
  const axis = (title,key,target,pin) => {
    const value = state?.[key], goal = state?.[target]
    const show = armed && Number.isFinite(value)
    const draft = preview?.key===key ? preview.value : null
    const active = armed && !moving && !busy && !outside && !edge
    const keys = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','PageUp','PageDown','Home','End']
    const start = source => {
      if (active && !lock.current.drag) lock.current.drag={key,source,token:state.token}
    }
    const finish = (source,event) => {
      const drag = lock.current.drag
      if (!drag || drag.key!==key || drag.source!==source) return
      const n = Number(event.currentTarget.value)
      cancelDrag()
      if (active && drag.token===state.token && n!==goal) run(key+'Target',3,0,n)
    }
    const accent = key==='yaw'?'var(--ab-sea)':'var(--ab-ok)'
    const step = (minus,limit) => {
      const label = (minus?'−':'+')+'20 µs'
      const limited = armed && (minus ? goal-20<limit : goal+20>limit)
      return button(limited?'已到限位':label,key+(minus?'Minus':'Plus'),
        active&&!limited,'',{flex:'1 1 90px',minHeight:38},title+' '+label+(limited?' 已到限位':''))
    }
    return h('section',{style:{border:'1px solid var(--ab-line-2)',borderRadius:12,padding:16,minWidth:0}},
      h('div',{style:spread},h('strong',null,title),h('span',{style:sub},pin)),
      h('div',{style:{...spread,margin:'12px 0',fontVariantNumeric:'tabular-nums'}},
        h('div',null,h('strong',{style:{fontSize:25}},show?value:'—'),show?' µs':ready?' 停止输出':' 未确认'),
        h('span',{style:sub},draft!==null?'预览 '+draft+' µs':show?'目标 '+goal+' µs':ready?'下次使能回中 1500 µs':'等待状态')),
      h('input',{type:'range',min:lo,max:hi,step:1,disabled:!active,
        value:show?(draft??goal):1500,'aria-label':title+'目标脉宽（微秒）',
        style:{width:'100%',height:28,margin:0,accentColor:accent,touchAction:'none',cursor:active?'pointer':'not-allowed'},
        onPointerDown:e=>{
          if (e.button!==0 || !e.isPrimary) return
          start(e.pointerId)
          e.currentTarget.setPointerCapture?.(e.pointerId)
        },
        onChange:e=>{ if(lock.current.drag?.key===key) setPreview({key,value:Number(e.currentTarget.value)}) },
        onPointerUp:e=>finish(e.pointerId,e),
        onKeyDown:e=>{ if(keys.includes(e.key)) start('key'); else if(e.key==='Escape') cancelDrag() },
        onKeyUp:e=>{ if(keys.includes(e.key)) finish('key',e) },
        onLostPointerCapture:cancelDrag,onPointerCancel:cancelDrag,onBlur:cancelDrag}),
      h('div',{style:{...spread,...sub,marginBottom:14}},...[lo,1500,hi].map(t=>h('span',{key:t},t))),
      h('div',{style:row},step(true,lo),step(false,hi)))
  }
  return h(ui.Card,{title:'双舵机调试'},
    h('div',{style:{display:'grid',gap:16,minWidth:0}},
      h('div',{style:spread},
        h('strong',{style:{color:!ready?'var(--ab-sub)':armed?'var(--ab-ok)':'var(--ab-text)'}},
          !ready?'状态未确认':armed?'双轴已使能':'已停止输出'),
        h('div',{style:row},button('刷新状态','status',true),
          button('■  停止输出','stop',true,'',{background:'#bf303b',borderColor:'#bf303b',color:'#fff',fontWeight:600},'停止输出'))),
      h('div',{style:sub},'使能、点动或回中后约 12 秒自动停输出。停止只关闭两路 PWM，电源仍接通，请托稳云台。'),
      h('div',{style:{display:'grid',gap:8}},
        h('div',{style:spread},h('strong',null,'移动速度'),h('span',null,ready?speed+' µs/s':'等待设备')),
        h('input',{type:'range','aria-label':'移动速度',min:full?200:20,max:full?1000:300,step:20,
          value:speed,disabled:!ready||fixed||!!busy||!!edge||moving,
          style:{width:'100%',margin:0,accentColor:'var(--ab-sea)'},
          onChange:e=>setSpeeds({...speeds,[speedKey]:Number(e.target.value)})}),
        h('div',{style:sub},!ready?'连接后自动读取支持的行程。':
          (full?'可用范围 ':fixed?'旧固件固定速度，范围 ':'旧固件范围 ')+lo+'–'+hi+' µs。速度用于下次拖动和点动，回中保持低速。')),
      h('div',{style:{...row,borderTop:'1px solid var(--ab-line)',paddingTop:14}},
        h('label',{style:{...row,flex:'1 1 180px'}},h('input',{type:'checkbox',checked:unloaded,
          disabled:!!busy||!ready||armed,onChange:e=>confirm(e.target.checked)}),'已卸下舵盘并确认空载'),
        button('双轴使能并回中','arm',ready&&!armed&&unloaded,'primary'),
        button('双轴低速回中','center',armed)),
      edge && h('div',{role:'alert',style:{...row,padding:12,border:'1px solid var(--ab-err)',borderRadius:10}},
        h('span',{style:{flex:'1 1 220px'}},edge.title+'目标 '+edge.n+' µs 超出 1000–2000 µs。端点未标定，可能卡死。仅限裸轴，发现异响、发热或掉线立即切断动力。本次使能期间仅提示一次。'),
        h('button',{className:'ab-btn',type:'button',onClick:()=>setEdge(null)},'取消'),
        h('button',{className:'ab-btn',type:'button',disabled:busy!==''||edge.token!==state?.token,
          onClick:()=>run(edge.action,3,0,edge.target,true)},'确认裸轴并移动')),
      alert && h('div',{role:'alert',style:{...sub,color:'var(--ab-err)',overflowWrap:'anywhere'}},alert),
      h('div',{role:'status',style:{...sub,color:state&&!ready?'var(--ab-err)':'var(--ab-sub)'}},reason),
      h('div',{style:{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%,260px),1fr))',gap:12}},
        axis('水平','yaw','targetYaw','GPIO15 · 左排第 8 针'),
        axis('俯仰','pitch','targetPitch','GPIO16 · 左排第 9 针')),
      h('div',{style:sub},'显示设备上次回读的指令脉宽，无法测量实际角度。正负表示脉宽增减。请使用独立足额稳压电源，勿使用小于 700 mA 的面包板电源。'),
      h('details',{style:sub},
        h('summary',{style:{cursor:'pointer'}},'单轴空载标定'),
        h('ol',{style:{paddingLeft:22,margin:'6px 0'}},
          h('li',null,'断电后只接待测舵机，另一颗三根线全部断开。固定机身并卸下舵盘。'),
          h('li',null,'确认空载后双轴使能。记下 1500 µs 零位，先用 ±20 µs 确认转向。'),
          h('li',null,'向一侧每步不超过 100 µs，等停稳后记录角度。回中后再测另一侧，换轴前停止并断电。'),
          h('li',null,'异响、发热、卡顿或掉线立即切断动力，不强求到端点。'))),
      h('div',{style:{...sub,paddingTop:12,borderTop:'1px solid var(--ab-line)'}},
        h('strong',null,'接线与供电'),h('br'),
        '断电接线。ESP32 天线朝上、USB 朝下，从上往下数。首次只接水平舵机，俯仰留空。',h('br'),
        '黄线接信号，红线接独立稳压 4.8 V 正极，棕线接电源负极并与 ESP32 共地。请勿接 3.3 V 或并接主板正极。')))
}


function CameraPanel({ draft, patch, save }) {
  const fields = FIELDS.filter(f => f.tab === 'camera')
  const [state, setState] = useState(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState(null)
  const [key, setKey] = useState('')
  const [photo, setPhoto] = useState(null)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const active = React.useRef(false)
  const life = React.useRef(0)
  const values = Object.fromEntries(fields.map(f => [f.key, draft[f.key] ?? f.initial]))
  const changed = fields.filter(f => state && (state[f.key] ?? f.initial) !== (f.type === 'text' ? String(values[f.key]).trim() : values[f.key]))
  const dirty = changed.length > 0
  const invalid = fields.some(f => f.type === 'number' &&
    (!Number.isInteger(values[f.key]) || values[f.key] < f.min || values[f.key] > f.max))
  const independent = values.visionMode === 'independent'
  const unavailable = !state?.online || !state.supported || state.busy
  const status = !state ? '状态未确认' : !state.online ? '设备离线'
    : !state.supported ? '当前固件不支持拍照' : state.busy ? '设备正在拍照' : '设备已就绪'
  const refresh = async () => {
    const stamp = life.current
    const next = await call('/camera/status').catch(() => null)
    if (life.current !== stamp) return
    setState(next?.ok ? next : null)
    return next?.ok
  }
  useEffect(() => {
    ++life.current
    let pending = false
    const poll = async () => {
      if (pending || active.current) return
      pending = true
      try { await refresh() } finally { pending = false }
    }
    poll()
    const timer = setInterval(poll, 5000)
    return () => { clearInterval(timer); ++life.current }
  }, [])
  useEffect(() => { setKey('') }, [values.visionMode, values.visionBaseUrl])
  useEffect(() => {
    if (!photo) return
    const timer = setTimeout(() => { setPhoto(null); setAnswer(''); setNotice({ text: '预览已过期，请重新拍照。' }) }, 300000)
    return () => clearTimeout(timer)
  }, [photo])
  const run = async (label, fn) => {
    if (active.current) return
    active.current = true
    ++life.current
    setBusy(label)
    setNotice(null)
    try {
      const r = await fn()
      if (r?.message) setNotice({ text: r.message, error: !r.ok })
    } catch {
      setNotice({ text: label + '失败，请检查设备或服务状态。', error: true })
    } finally {
      await refresh()
      active.current = false
      setBusy('')
    }
  }
  const capture = (trial = false) => run(trial ? '试拍' : '拍照', async () => {
    setPhoto(null); setAnswer('')
    const r = await call(trial ? '/camera/preview-once' : '/camera/capture', {})
    if (!r?.ok) return { ok: false, message: (r?.message || '拍照失败，请检查设备连接。') + (/超限|过大|太大|溢出/.test(r?.message || '') ? ' 请降低分辨率或调大 JPEG 质量参数。' : '') }
    const p = r.photo
    if (p?.id == null || !/^data:image\/jpeg;base64,/i.test(p.dataUrl)) return { ok: false, message: '没有收到可预览的 JPEG。' }
    setPhoto({ ...p, trial })
  })
  const analyze = () => run('识别', async () => {
    setAnswer('')
    const r = await call('/camera/analyze', { id: photo.id, question: question.trim() || '请描述这张照片。' })
    if (r?.ok && r.answer) setAnswer(r.answer)
    else return { ok: false, message: r?.message || '未得到识别结果。' }
  })
  const saveKey = clear => run(clear ? '清除密钥' : '保存密钥', async () => {
    const secret = clear ? '' : key.trim()
    setKey('')
    const r = await call('/camera/key', { key: secret })
    return { ok: !!r?.ok, message: r?.ok ? (clear ? '已清除独立 API 密钥。' : '密钥已保存。') : '密钥操作失败，请检查已保存的服务地址。' }
  })
  const saveOptions = () => run('保存设置', async () => {
    const result = await save(draft)
    if (result === false || result?.ok === false) return { ok: false, message: '设置未保存。' }
    return { ok: true, message: '已提交设置，设备重连后可继续拍照。' }
  })
  const small = text => h('div', { className: 'ab-small ab-muted', style: { margin: '6px 0', overflowWrap: 'anywhere' } }, text)
  const actions = (...children) => h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 8 } }, ...children)
  const btn = (text, fn, disabled, primary) => h(ui.Btn, {
    kind: primary ? 'primary' : undefined, disabled: !!busy || !!disabled, onClick: () => fn(),
  }, text)
  const input = (label, props) => h('input', { className: 'ab-input', 'aria-label': label, style: { width: '100%', minWidth: 0 }, disabled: !!busy, ...props })
  const field = name => {
    const f = fields.find(x => x.key === name)
    const value = values[name]
    const update = v => { patch({ [name]: v }); setNotice(null) }
    const ctrl = f.type === 'switch'
      ? h(ui.Switch, { label: f.label, checked: value === true, disabled: !!busy, onChange: v => { if (!active.current) update(v) } })
      : f.type === 'select' || f.type === 'number'
        ? h('select', { className: 'ab-input', 'aria-label': f.label, disabled: !!busy, value,
            onChange: e => update(f.type === 'number' ? Number(e.target.value) : e.target.value) },
          (f.options || Array.from({ length: f.max - f.min + 1 }, (_, i) =>
            ({ value: f.min + i, label: name === 'cameraVoiceDisplaySec' ? (i ? i + ' 秒' : '不上屏') : String(f.min + i) })))
            .map(o => h('option', { value: o.value, key: o.value }, o.label)))
        : input(f.label, { type: 'text', value, placeholder: f.placeholder, onChange: e => update(e.target.value) })
    return h(ui.Row, { key: name, label: f.label, hint: f.hint }, ctrl)
  }
  const hostId = values.visionHostModel
  const models = Array.isArray(state?.hostModels) ? state.hostModels.filter(m => m?.value && m.vision !== false) : []
  const choice = models.find(m => m.value === hostId)
  const missing = !!hostId && !choice
  const hostPicker = () => {
    let missingName = '已选模型'
    try {
      const [provider, model] = JSON.parse(hostId || '[]')
      if (model && provider) missingName = model + ' · ' + provider
    } catch {}
    const pending = hostId !== (state?.visionHostModel ?? '')
    return h('div', null,
      h(ui.Row, { label: '识图模型', hint: '单独选择只影响机器鱼拍照识别，不修改系统模型。' },
        h('select', { className: 'ab-input', 'aria-label': '识图模型', value: hostId, disabled: !state || !!busy,
          style: { width: '100%', minWidth: 0, maxWidth: '100%' },
          onChange: e => { patch({ visionHostModel: e.target.value }); setNotice(null) } },
          fields.find(f => f.key === 'visionHostModel').options.map(o => h('option', { key: o.value, value: o.value }, o.label)),
          missing && h('option', { value: hostId, disabled: true }, missingName + (state ? '（已失效或不支持识图）' : '（待确认）')),
          models.map(m => h('option', { key: m.value, value: m.value },
            (m.label || m.name || m.model) + ' · ' + m.provider + (m.vision === true ? '' : '（识图能力未声明）'))))),
      small(!state ? '等待宿主模型列表。' : missing ? '所选模型不可用。请重新选择并保存，不会自动切换。'
        : pending ? '保存后可用合成图片测试所选模型。'
          : state.hostReason || (state.hostAvailable ? '宿主模型可用' : '宿主模型不可用')))
  }
  const savedAI = !!state?.visionReady && !dirty && !key && (independent || (!missing && state.hostAvailable))
  return h('div', { className: 'aquafish-camera' },
    h(ui.Card, { title: '拍照预览', desc: '「拍一张」只在面板预览。点击识别才会把照片和问题发送给选定的模型。' },
      actions(h('strong', null, status), btn('刷新状态', () => run('刷新', refresh)),
        btn('拍一张', () => capture(false), unavailable || dirty, true),
        btn('试拍并上屏 3 秒', () => capture(true), unavailable || dirty)),
      small('试拍会在鱼的屏幕上显示本次照片。固定 640 × 480、质量参数 12，不保存、不识别，不改变常规设置。'),
      dirty && small('设置有改动，请先保存再拍照或测试。'),
      !photo && small('预览保留 5 分钟，切换页面会隐藏当前照片。'),
      photo && h('div', null,
        h('img', { src: photo.dataUrl, alt: '本次拍照预览', style: { display: 'block', width: '100%', maxHeight: 360, objectFit: 'contain', marginTop: 12, background: '#15191c', borderRadius: 8 },
          onError: () => { setPhoto(null); setNotice({ error: true, text: 'JPEG 无法显示，请降低分辨率后重试。' }) } }),
        small(photo.width + ' × ' + photo.height + ' · ' + Math.ceil(photo.bytes / 1024) + ' KB · 质量参数 ' + photo.quality + ' · ' + (photo.saved ? '已保存 ' + (photo.file || '') : '未保存到磁盘')),
        !photo.trial && input('照片问题', { type: 'text', placeholder: '想了解什么？留空则描述整张照片', value: question, maxLength: 500, onChange: e => setQuestion(e.target.value) }),
        actions(!photo.trial && btn('识别这张照片', analyze, !savedAI, true), btn('关闭预览', () => { setPhoto(null); setAnswer(''); setNotice(null) })),
        photo.trial ? small('试拍照片仅供预览。要识别照片，请点击「拍一张」。') : !savedAI && small('请先在下方完成模型设置。'),
        answer && h('div', { style: { marginTop: 10, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }, role: 'status' }, answer))),
    h(ui.Card, { title: '拍摄设置' },
      field('cameraSize'), field('cameraQuality'), field('cameraSave'),
      values.cameraSave && state?.saveDir && small('保存目录 · ' + state.saveDir),
      h(ui.Row, { label: '补光灯', hint: '当前模块没有可用的补光控制接口。' }, h('button', { type: 'button', disabled: true }, '已关闭'))),
    h(ui.Card, { title: '视觉识别', desc: '模型测试使用合成图片，不调用摄像头。' },
      field('visionMode'),
      small(independent ? '识别和测试请求会发送给独立服务商，服务商可能留存。' : '关闭本机保存只影响本模块。宿主识图会登记附件，服务商可能留存。'),
      independent ? h('div', null, field('visionBaseUrl'), field('visionModel'),
        h(ui.Row, { label: 'API 密钥', hint: '先保存服务地址与模型。密钥在本机单独加密保存，绑定服务地址。' },
          input('API 密钥', { type: 'password', disabled: !!busy || (!key && (dirty || !state?.visionReady)), autoComplete: 'new-password', placeholder: state?.keySet ? '••••••••（已设置）' : '尚未设置', value: key,
            onChange: e => setKey(e.target.value) })),
        actions(btn('保存密钥', () => saveKey(false), !state || dirty || !state.visionReady || !key.trim()),
          btn('清除密钥', () => saveKey(true), !state?.keySet || dirty)))
        : hostPicker(),
      actions(btn('测试模型', () => run('模型测试', async () => (await call('/camera/test', {})) || { ok: false, message: '测试无响应。' }), !savedAI),
        small(savedAI ? '已配置，可测试' : '请检查配置并保存'))),
    h(ui.Card, { title: '允许的拍照来源', desc: '下面两个开关相互独立。全部关闭时，仍可在本面板手动测试。' },
      field('cameraVoiceEnabled'), field('cameraVoiceDisplaySec'), field('cameraQqEnabled'),
      values.cameraQqEnabled && small('在「显示与素材 → 访问安全」中维护主人 ID 白名单。')),
    actions(btn('保存设置', saveOptions, invalid || !!key, true), small(key ? '密钥需单独保存或清空输入。' : '保存本模块当前草稿。')),
    h('div', { role: notice?.error ? 'alert' : 'status', style: { position: 'sticky', bottom: 0, overflowWrap: 'anywhere', background: 'var(--bg, Canvas)', color: notice?.error ? '#b45309' : 'inherit', padding: busy || notice ? '8px 0' : 0 } },
      busy ? busy + '中…' : notice?.text || ''))
}


function AquafishPanel({ draftSettings, setSettings, toast, save }) {
  const d = draftSettings || {}
  const patch = typeof setSettings === 'function' ? setSettings : () => {}
  const doSave = typeof save === 'function' ? save : async () => {}

  // tab 记忆：localStorage 存上次停留的 tab（读不到/非法值回「连接」）
  const [tab, setTab] = useState(() => {
    try {
      const v = localStorage.getItem(TAB_KEY)
      return TABS.some((x) => x.value === v) ? v : 'conn'
    } catch { return 'conn' }
  })
  const pickTab = (v) => {
    setTab(v)
    try { localStorage.setItem(TAB_KEY, v) } catch { /* 记不了就算了，不影响功能 */ }
  }

  const [info, setInfo] = useState(null)          // 「关于」tab 数据 { version, protocol, state, reason, device }
  const [wakeStatus, setWakeStatus] = useState('读取中…')
  useEffect(() => {
    if (tab !== 'talk') return
    let alive = true
    const read = async () => {
      const r = await call('/wake-status').catch(() => null)
      if (alive) setWakeStatus(r?.status || '状态不可用')
    }
    read()
    const timer = setInterval(read, 1500)
    return () => { alive = false; clearInterval(timer) }
  }, [tab])
  // 试听（调 aquavoice 合成 + 本模块播放）：previewing 期间按钮禁用
  const [previewing, setPreviewing] = useState(false)
  // 显示配置四项（0x06 DISP_CONFIG，R40）：null = 还没读到
  const [disp, setDisp] = useState(null)      // { ok, orientation, theme, animMode, fpsGear, fps, message }
  const [savingDisp, setSavingDisp] = useState(false)
  const [restoringDisplay, setRestoringDisplay] = useState(false)
  // 动画素材清单 + 播放状态
  const [anim, setAnim] = useState(null)      // GET /anim/packs 的返回
  const [animBusy, setAnimBusy] = useState('')  // 正在执行的动作文案（空=空闲）
  const [animMsg, setAnimMsg] = useState(null)  // { ok, text }
  const [animOpResults, setAnimOpResults] = useState([]) // 上传/删除逐项结果
  const [reconcile, setReconcile] = useState(null) // R56 /anim/reconcile-preview 的返回（待预传清单）
  const [selectedAnim, setSelectedAnim] = useState([]) // R60 设备上传副本批量删除
  const [idleConfig, setIdleConfig] = useState(null) // R62 本地待机素材策略（设备回读）
  const [idleMode, setIdleMode] = useState(0) // R62 面板草稿 mode（失败保留）
  const [idleSelected, setIdleSelected] = useState([])
  const [animDeviceIds, setAnimDeviceIds] = useState(null) // /anim/query 设备已装段 id（null=未拉取）
  const [animBuildFps, setAnimBuildFps] = useState(8)

  // 会话列表 / 关于信息进场各拉一次（失败静默，下拉/状态显示占位）
  useEffect(() => {
    let alive = true
    call('/info').then((r) => { if (alive && r && r.ok) setInfo(r) }).catch(() => {})
    // 显示配置现值（0x06 查询；固件未实装时 ok:false + 人话原因，面板只读展示不崩）
    call('/display-config').then((r) => { if (alive && r) setDisp(r) }).catch(() => {})
    // 动画素材清单（本模块数据目录里的 AFP1 + manifest）
    call('/anim/packs').then((r) => { if (alive && r && r.ok) setAnim(r) }).catch(() => {})
    // R62：设备已装段列表（/anim/query），给待机候选打「已上机/未上机」标识
    call('/anim/query').then((r) => { if (alive) setAnimDeviceIds(r && r.ok && Array.isArray(r.items) ? r.items.map((x) => Number(x.animId)) : null) }).catch(() => {})
    // R62：设备真实待机策略回读值；面板草稿模式与勾选按设备值回填
    call('/anim/idle-config').then((r) => {
      if (!alive || !r) return
      setIdleConfig(r)
      if (r.ok) {
        setIdleMode(Number(r.mode) || 0)
        setIdleSelected((r.ids || []).map((id) => `anim-${String(id).padStart(3, '0')}`))
      }
    }).catch(() => {})
    // R56 待预传清单（=自动对账同源 expected；设备不在线时 ok:false，网格不渲染）
    call('/anim/reconcile-preview').then((r) => { if (alive && r) setReconcile(r) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const previewVoice = async () => {
    setPreviewing(true)
    try {
      const r = await call('/voice-preview', {})
      if (r && r.ok) {
        const ms = r.durationMs ? `${(Number(r.durationMs) / 1000).toFixed(1)} 秒` : '一段'
        toast(`试听已播给鱼（${ms}）`)
      } else {
        toast((r && (r.error || r.message)) || '试听失败', 'err')
      }
    } catch (error) { toast('试听失败：' + error.message, 'err') }
    setPreviewing(false)
  }

  // 显示配置四项（0x06 DISP_CONFIG）：改动即经代理写设备（不走本模块草稿流）
  const saveDisp = async (patchObj) => {
    setSavingDisp(true)
    try {
      const r = await call('/display-config', patchObj)
      if (r && r.ok) {
        setDisp({ ...r })
        toast('显示配置已保存')
      } else {
        setDisp((v) => ({ ...(v || {}), ...(r || {}), ok: false }))
        toast((r && (r.message || r.error)) || '显示配置保存失败', 'err')
      }
    } catch (error) { toast('显示配置保存失败：' + error.message, 'err') }
    setSavingDisp(false)
  }

  const refreshAnimations = async () => {
    const [preview, packs] = await Promise.all([call('/anim/reconcile-preview'), call('/anim/packs')])
    if (preview) setReconcile(preview)
    if (packs?.ok) setAnim(packs)
    // R62：设备已装段列表变化后同步「已上机/未上机」标识
    const q = await call('/anim/query').catch(() => null)
    setAnimDeviceIds(q && q.ok && Array.isArray(q.items) ? q.items.map((x) => Number(x.animId)) : null)
  }
  // 标签页切换期间也保留上次连接标识，返回时再与模块缓存比对。
  const [inventory] = useState(() => ({ last: null }))
  // 只轮询模块内存。设备切换时重新读策略，自动补传改变清单时仅更新素材，不覆盖草稿。
  useEffect(() => {
    if (tab !== 'feedback' && inventory.last) return
    let alive = true, pending = false
    const sync = async () => {
      if (pending) return
      pending = true
      try {
        const state = await call('/anim/inventory-state')
        if (!alive || !state?.ok) return
        const previous = inventory.last
        const changed = previous && (previous.connection !== state.connection || previous.online !== state.online)
        const updated = previous && JSON.stringify(previous.ids) !== JSON.stringify(state.ids)
        if (!state.online) {
          inventory.last = state
          setAnimDeviceIds(null)
          setIdleConfig({ ok: false, message: '设备离线，待机策略未确认' })
          return
        }
        if (changed) {
          setAnimDeviceIds(null)
          setIdleConfig(null)
          const config = await call('/anim/idle-config')
          if (!alive) return
          setIdleConfig(config)
          if (config?.ok) {
            setIdleMode(config.mode)
            setIdleSelected(config.ids.map((id) => 'anim-' + String(id).padStart(3, '0')))
          }
        }
        if (changed || updated) await refreshAnimations()
        if (alive) inventory.last = state
      } catch { /* 下次刷新时重试 */ } finally { pending = false }
    }
    sync()
    const timer = tab === 'feedback' ? setInterval(sync, 2000) : null
    return () => { alive = false; clearInterval(timer) }
  }, [tab])
  const uploadBody = (item) => {
    const rates = item?.builtFps || []
    const selected = Number(animBuildFps)
    return { id: item?.id, fps: rates.includes(selected) ? selected : rates[0] || item?.fps || 8 }
  }
  // 动画：播放（流式/本地）/ 上传预传 / 对账查询
  // 单个操作结果的统一失败原因：保留设备原始错误（error）和错误码，并标明链路断开/超时，避免只显示「失败」
  const animResultReason = (x) => {
    if (!x) return '无返回'
    const raw = x.error || ''
    const main = x.message || raw || '失败'
    const tags = []
    if (x.code && !main.includes(String(x.code))) tags.push(String(x.code))
    if (x.offline) tags.push('链路断开')
    else if (x.timeout) tags.push('超时')
    if (raw && !main.includes(raw)) tags.push('设备原文：' + raw)
    return tags.length ? `${main}（${tags.join('；')}）` : main
  }
  const animAction = async (path, bodyObj, okText) => {
    setAnimBusy(okText)
    setAnimMsg(null)
    setAnimOpResults([])
    try {
      const r = await call(path, bodyObj)
      if (r && r.ok) setAnimMsg({ ok: true, text: okText + '完成' })
      else setAnimMsg({ ok: false, text: (r && animResultReason(r)) || (okText + '失败') })
      if (Array.isArray(r?.results)) setAnimOpResults(r.results)
      else if (r?.animId !== undefined) setAnimOpResults([{ animId: r.animId, ...r }])
      // 上传/对账后刷新待预传清单（对账结果变化）
      if (['/anim/upload', '/anim/reconcile-now', '/anim/delete', '/anim/query'].includes(path)) await refreshAnimations()
    } catch (error) { setAnimMsg({ ok: false, text: okText + '失败：' + error.message }) }
    setAnimBusy('')
  }

  // R60：批量上传只接受本地 manifest 中尚未存在的段，逐项串行避免占用/写入互斥。
  const animBatchUpload = async () => {
    const deviceItems = (anim && anim.device && anim.device.items) || []
    const ids = selectedAnim.filter((id) => {
      const n = Number(String(id).replace(/^anim-/, ''))
      return (animPacks || []).some((item) => item.id === id)
        && (animPacks || []).some((item) => item.id === id && item.built !== false)
        && !deviceItems.some((item) => Number(item.animId) === n)
    })
    if (!ids.length) { setAnimMsg({ ok: false, text: '没有可上传的未安装素材' }); return }
    setAnimBusy('批量上传')
    setAnimMsg(null)
    setAnimOpResults([])
    const results = []
    try {
      for (const id of ids) {
        try { results.push({ id, result: await call('/anim/upload', uploadBody(animPacks.find((it) => it.id === id))) }) }
        catch (error) { results.push({ id, result: { ok: false, message: error.message } }) }
      }
      const failed = results.filter((x) => !x.result || !x.result.ok)
      setAnimOpResults(results.map((x) => ({ animId: Number(String(x.id).replace(/^anim-/, '')), ...(x.result || { ok: false, message: '无返回' }) })))
      const brief = (s) => (s.length > 120 ? s.slice(0, 117) + '…' : s)
      const failText = failed.map((x) => `${x.id}：${brief(animResultReason(x.result))}`).join('；')
      setAnimMsg({ ok: !failed.length, text: failed.length ? `批量上传失败 ${failed.length}/${results.length}：${failText}` : `批量上传完成（${results.length} 段）` })
      setSelectedAnim(failed.map((x) => x.id))
      await refreshAnimations()
    } finally { setAnimBusy('') }
  }

  const animDeleteSelected = async () => {
    const ids = selectedAnim.filter((id) => (anim.device?.items || []).some((item) => Number(item.animId) === Number(String(id).replace(/^anim-/, ''))))
    if (!ids.length) { setAnimMsg({ ok: false, text: '没有可删除的设备副本' }); return }
    setAnimBusy('删除所选素材'); setAnimMsg(null); setAnimOpResults([])
    try {
      const r = await call('/anim/delete', { ids })
      const results = Array.isArray(r?.results) ? r.results : []
      setAnimOpResults(results)
      const failed = results.filter((x) => !x.ok).map((x) => `anim-${String(x.animId).padStart(3, '0')}`)
      setSelectedAnim(failed)
      setAnimMsg({ ok: !!r?.ok, text: r?.message || (r?.ok ? '删除完成' : '部分删除失败') })
      await refreshAnimations()
    } catch (error) { setAnimMsg({ ok: false, text: '删除失败：' + error.message }) }
    finally { setAnimBusy('') }
  }

  const animBatchBuild = async () => {
    const ids = selectedAnim.filter((id) => (animPacks || []).some((item) => item.id === id && item.built === false))
    if (!ids.length) { setAnimMsg({ ok: false, text: '没有可构建的未生成 AFP1 素材' }); return }
    setAnimBusy('按需构建')
    try {
      const r = await call('/anim/build', { ids, fps: Number(animBuildFps) })
      setAnimMsg({ ok: !!r?.ok, text: r?.ok ? `已构建 ${ids.length} 段 ${animBuildFps}fps 素材` : (r?.message || '素材构建失败') })
      if (r?.ok) { setSelectedAnim([]); await refreshAnimations() }
    } catch (error) { setAnimMsg({ ok: false, text: '素材构建失败：' + error.message }) }
    setAnimBusy('')
  }

  // 上方素材列表与下方待预传清单共用同一套 webm 预览（与已验证可用的待预传清单一致）：
  // 直接造 <video> 挂到 body 走 /anim/webm 原始视频流，不依赖按钮事件参数。
  const closeAnimPreview = () => document.getElementById('aquafish-webm-preview')?.remove()
  useEffect(() => closeAnimPreview, [tab])
  const openAnimPreview = (id) => {
    const aid = `anim-${String(id).replace(/^anim-/, '').padStart(3, '0')}`
    closeAnimPreview()
    const box = document.createElement('div')
    box.id = 'aquafish-webm-preview'
    box.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:9999;background:#101318;color:white;padding:10px;border-radius:8px;box-shadow:0 8px 30px #0006'
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = '关闭'
    close.style.cssText = 'float:right;cursor:pointer'
    close.onclick = closeAnimPreview
    const v = document.createElement('video')
    v.src = `/aurabot/api/ext/aquafish/anim/webm?id=${aid}`
    v.loop = true; v.autoplay = true; v.controls = true; v.muted = true; v.playsInline = true
    v.style.cssText = 'display:block;clear:both;width:min(60vw,640px);max-height:60vh;margin-top:8px'
    v.onclick = closeAnimPreview
    v.onerror = () => v.replaceWith('无法播放，请检查本地 WebM 素材')
    box.append(close, aid, v)
    document.body.appendChild(box)
  }
  const saveIdleConfig = async (mode, ids) => {
    setAnimBusy('保存待机策略')
    try {
      const r = await call('/anim/idle-config', { mode, ids })
      if (r && r.ok) {
        // R62：只有回读一致的真实回执才更新面板状态，并用设备 ids 回填勾选
        setIdleConfig(r)
        setIdleMode(Number(r.mode) || 0)
        setIdleSelected((r.ids || []).map((id) => `anim-${String(id).padStart(3, '0')}`))
        setAnimMsg({ ok: true, text: r.message || '待机策略已保存' })
      } else {
        // 写入失败：保留用户正在编辑的 mode/ids 草稿，只显示错误；状态行仍显示设备旧回读值
        setAnimMsg({ ok: false, text: (r && (r.message || r.error)) || '待机策略保存失败' })
      }
    } catch (error) { setAnimMsg({ ok: false, text: '待机策略保存失败：' + error.message }) }
    setAnimBusy('')
  }

  // 字段渲染：select→ui.Select，switch→ui.Switch，text/password/number→ab-input
  const renderField = (f) => {
    const val = d[f.key]
    const ctl = f.type === 'select'
      ? h(ui.Select, { value: String(val ?? ''), options: f.options, onChange: (v) => patch({ [f.key]: v }), placeholder: f.placeholder, width: '100%' })
      : f.type === 'switch'
        ? h(ui.Switch, { checked: val === true, onChange: (v) => patch({ [f.key]: v }), label: f.label })
        : h('input', {
          className: 'ab-input',
          type: f.type === 'password' ? 'password' : f.type === 'number' ? 'number' : 'text',
          value: String(val ?? ''),
          placeholder: f.placeholder || '',
          min: f.min, max: f.max, step: f.step,
          style: { width: '100%' },
          onChange: (e) => {
            const v = e && e.target ? e.target.value : ''
            if (f.type === 'number') {
              if (v === '' || !Number.isFinite(Number(v))) return   // 空串不写草稿，避免把空值/NaN 存进设置
              patch({ [f.key]: Number(v) })
            } else {
              patch({ [f.key]: v })
            }
          },
        })
    return h(ui.Row, { key: f.key, label: f.label, hint: f.hint }, ctl)
  }

  const cardOf = (title, desc, fields) => h(ui.Card, { title, desc }, fields.map(renderField))

  // —— 反馈 tab ——
  // —— 显示配置卡片（0x06 DISP_CONFIG，R40） ——
  // 四项对应固件定长 6 B 载荷；固件窗口 B 未施工期间 0x06 回 NAK ERR_UNSUPPORTED，
  // 后端已翻成「设备暂不支持显示配置（…）」，这里只展示原因、禁用控件，绝不假装保存成功。
  const dispSupported = disp && disp.ok !== false
  const dispValue = (k, dflt) => {
    const v = disp && disp[k]
    return v === undefined || v === null ? String(dflt) : String(v)
  }
  const displayCard = h(ui.Card, { title: '显示配置', desc: '鱼屏幕的四项显示设置（写进设备固件，立即生效）' },
    h(ui.Row, { label: '屏幕白屏', hint: '确认屏幕已供电后再操作。只重新初始化屏幕，不重启设备，也不改显示设置。' },
      h(ui.Btn, { disabled: restoringDisplay || savingDisp, onClick: async () => {
        if (restoringDisplay) return
        setRestoringDisplay(true)
        try {
          const r = await call('/display-restore', {})
          toast(r?.message || '未收到设备确认', r?.ok ? undefined : 'err')
        } catch { toast('恢复显示失败，请检查连接', 'err') }
        finally { setRestoringDisplay(false) }
      } }, restoringDisplay ? '等待确认…' : '恢复显示')),
    disp && disp.ok === false
      ? h('div', { className: 'ab-note', style: { margin: '4px 0 10px' } }, disp.message || '设备暂不支持显示配置')
      : null,
    h(ui.Row, { label: '屏幕方向', hint: '竖屏适合放细节，横屏适合放表情' },
      h(ui.Select, {
        value: dispValue('orientation', 0),
        options: [{ label: '横屏 160×128（默认）', value: '0' }, { label: '竖屏 128×160', value: '1' }],
        onChange: (v) => saveDisp({ orientation: Number(v) }),
        placeholder: '读取中…',
        width: '100%',
        disabled: !dispSupported || savingDisp,
      })),
    h(ui.Row, { label: '主题', hint: '鱼屏幕的配色方案' },
      h(ui.Select, {
        value: dispValue('theme', 0),
        options: [{ label: '深色（默认）', value: '0' }, { label: '浅色', value: '1' }, { label: '气泡', value: '2' }],
        onChange: (v) => saveDisp({ theme: Number(v) }),
        placeholder: '读取中…',
        width: '100%',
        disabled: !dispSupported || savingDisp,
      })),
    h('div', { className: 'ab-note', style: { margin: '2px 0 10px' } },
      '竖屏方向的布局细节仍在打磨中（底部清屏/状态圆点位置），当前以横屏为最佳体验；切换竖屏可正常持久化'),
    h(ui.Row, { label: '动画模式', hint: 'auto=自动切换本地/流式；off=不播动画' },
      h(ui.Select, {
        value: dispValue('animMode', 0),
        options: [
          { label: '自动（默认）', value: '0' },
          { label: '仅本地动画', value: '1' },
          { label: '仅流式动画', value: '2' },
          { label: '关闭动画', value: '3' },
        ],
        onChange: (v) => saveDisp({ animMode: Number(v) }),
        placeholder: '读取中…',
        width: '100%',
        disabled: !dispSupported || savingDisp,
      })),
    h(ui.Row, { label: '帧率档位', hint: '旧固件支持 8/4/2fps；R62 新固件另支持 10/12fps，未支持时会明确拒绝' },
      h(ui.Select, {
        value: dispValue('fpsGear', 0),
        options: [{ label: '8 fps（默认）', value: '0' }, { label: '4 fps 省电', value: '1' }, { label: '2 fps 最省电', value: '2' }, { label: '10 fps（R62）', value: '3' }, { label: '12 fps（R62）', value: '4' }],
        onChange: (v) => saveDisp({ fpsGear: Number(v) }),
        placeholder: '读取中…',
        width: '100%',
        disabled: !dispSupported || savingDisp,
      })),
    h('div', { className: 'ab-small ab-muted', style: { margin: '4px 0' } },
      disp && disp.ok ? `当前：${['横屏', '竖屏'][disp.orientation] || '横屏'} · ${['深色', '浅色', '气泡'][disp.theme] || '深色'} · ${['自动', '仅本地', '仅流式', '关闭'][disp.animMode] || '自动'} · ${disp.fps || 8} fps`
        : (disp ? '尚未读到显示配置' : '读取中…')))

  // —— 动画卡片（R44：流式为默认路径，预传是可选增强） ——
  const animPacks = (anim && anim.items) || []
  const animPools = (anim && anim.pools) || {}
  const firstBuilt = animPacks.find((it) => it.built !== false)
  const animBuiltCount = animPacks.filter((item) => item.built !== false).length
  const idleStatus = () => {
    if (!idleConfig?.ok) return idleConfig?.message || '读取中…'
    const label = ['设备全部轮播（自动）', '单段循环', '顺序轮播', '随机轮播'][idleConfig.mode]
    if (animDeviceIds === null) return '当前 ' + label + ' · 设备清单未确认'
    const ids = idleConfig.mode === 0 ? animDeviceIds : (idleConfig.ids || []).filter((id) => animDeviceIds.includes(id))
    const count = idleConfig.mode === 0 ? ids.length + ' 段' : ids.length + '/' + idleConfig.n + ' 段已上机'
    const source = disp?.ok && disp.animMode >= 2 ? ' · 当前显示设置未启用本地播放' : ''
    return '当前 ' + label + ' · ' + count + (ids.length ? ' · ' + ids.map((id) => String(id).padStart(3, '0')).join('、') : ' · 回退内置动画') + source
  }
  const animCard = h(ui.Card, { title: '动画素材', desc: '设备侧动画的播放与（可选的）预传（流式为默认路径；预传是可选增强，掉电即失）' },
    anim && anim.caps && anim.caps.known && !anim.caps.anim
      ? h('div', { className: 'ab-note', style: { margin: '4px 0 10px' } }, anim.why || '设备暂不支持动画（固件未启用 CAP_ANIM）')
      : null,
    anim && !anim.installed && !animPacks.length
      ? h('div', { className: 'ab-note', style: { margin: '4px 0 10px' } }, '本地还没有动画素材：在模块目录跑 npm run build:anim 生成（26 段 AFP1）')
      : null,
    anim && anim.installed
      ? h('div', { className: 'ab-small ab-muted', style: { margin: '4px 0 8px' } },
        `本地素材 ${animPacks.length} 段，已构建 AFP1 ${animBuiltCount} 段（idle ${(animPools.idle || []).length} / click ${(animPools.click || []).length} / speak ${(animPools.speak || []).length}）`
        + (anim && anim.geometry ? ` · ${anim.geometry.width}×${anim.geometry.height}@${anim.geometry.fps}fps` : ''))
      : null,
    anim && (anim.installed || animPacks.length > 0)
      ? h('div', { style: { margin: '4px 0 10px', padding: 10, border: '1px solid rgba(120,140,170,.35)', borderRadius: 8, background: 'rgba(30,40,55,.18)' } },
        h('div', { className: 'ab-small', style: { marginBottom: 6 } }, '设备素材清单'),
        h('div', { className: 'ab-small ab-muted', style: { marginBottom: 8 } },
          anim.device && anim.device.deleteSupported
            ? '列出本地素材与设备已装上传副本。勾选本地素材可批量上传，勾选已装副本可批量删除；内置待机素材不可删除。'
            : '设备未确认 R60 删除能力，当前仍可勾选本地素材上传；删除按钮会保持禁用。'),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          (anim.items || []).map((item) => {
            const installed = (anim.device?.items || []).some((x) => Number(x.animId) === Number(String(item.id).replace(/^anim-/, '')))
            const checked = selectedAnim.includes(item.id)
            return h('div', { key: item.id, style: { display: 'flex', alignItems: 'center', gap: 5, minWidth: 230, padding: '6px 8px', border: '1px solid rgba(120,140,170,.28)', borderRadius: 6 } },
              h('label', { style: { display: 'flex', gap: 5, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked, onChange: (e) => setSelectedAnim((old) => e.target.checked ? [...new Set([...old, item.id])] : old.filter((v) => v !== item.id)) }),
              h('span', null, item.id),
              h('span', { className: 'ab-small ab-muted' }, item.built === false ? '未构建' : (installed ? '已装' : '未装'))),
              h(ui.Btn, { onClick: () => openAnimPreview(item.id) }, '预览'))
          }),
          (anim.device?.items || []).filter((ditem) => !(anim.items || []).some((item) => Number(String(item.id).replace(/^anim-/, '')) === Number(ditem.animId))).map((ditem) => {
            const id = `anim-${String(ditem.animId).padStart(3, '0')}`
            const checked = selectedAnim.includes(id)
            return h('div', { key: id, style: { display: 'flex', alignItems: 'center', gap: 5, minWidth: 150, padding: '6px 8px', border: '1px solid rgba(120,140,170,.28)', borderRadius: 6 } },
              h('label', { style: { display: 'flex', gap: 5, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked, disabled: !anim.device?.deleteSupported, onChange: (e) => setSelectedAnim((old) => e.target.checked ? [...old, id] : old.filter((v) => v !== id)) }),
              h('span', null, id),
              h('span', { className: 'ab-small ab-muted' }, '设备已有')),
              h(ui.Btn, { onClick: () => openAnimPreview(id) }, '预览'))
          })),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
          h('select', { className: 'ab-input', value: String(animBuildFps), onChange: (e) => setAnimBuildFps(Number(e.target.value)), disabled: !!animBusy },
            h('option', { value: 8 }, '构建 8fps'), h('option', { value: 10 }, '构建 10fps'), h('option', { value: 12 }, '构建 12fps')),
          h(ui.Btn, { onClick: animBatchBuild, disabled: !!animBusy || !selectedAnim.some((id) => (animPacks || []).some((item) => item.id === id && item.built === false)) }, '构建所选素材'),
          h(ui.Btn, { onClick: animBatchUpload, disabled: !!animBusy || !selectedAnim.some((id) => (animPacks || []).some((item) => item.id === id && item.built !== false) && !(anim.device?.items || []).some((item) => Number(item.animId) === Number(String(id).replace(/^anim-/, '')))) }, '上传所选未安装素材'),
          h(ui.Btn, { onClick: animDeleteSelected, disabled: !!animBusy || !selectedAnim.some((id) => (anim.device?.items || []).some((item) => Number(item.animId) === Number(String(id).replace(/^anim-/, '')))) || !anim.device?.deleteSupported }, '删除所选设备副本'),
          h('span', { className: 'ab-small ab-muted' }, `设备占用 ${((anim.device?.usedBytes || 0) / 1048576).toFixed(2)} / ${((anim.device?.quotaBytes || 0) / 1048576).toFixed(0)}MB · 可用 ${((anim.device?.availableBytes || 0) / 1048576).toFixed(2)}MB`)))
      : null,
    anim && (anim.installed || idleConfig?.ok)
      ? h('div', { style: { margin: '4px 0 10px', padding: 10, border: '1px solid rgba(120,140,170,.3)', borderRadius: 8 } },
        h('div', { className: 'ab-small', style: { marginBottom: 5 } }, '本地待机播放策略（R62）'),
        h('div', { className: 'ab-small ab-muted', style: { marginBottom: 7 } }, '设备全部轮播按设备清单顺序循环播放所有已上传素材，无需勾选。增删后自动跟随，清单为空时播放内置动画。需新版固件，旧固件仍按原策略播放。'),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('select', { className: 'ab-input', value: String(idleMode), onChange: (e) => setIdleMode(Number(e.target.value)) },
            h('option', { value: 0 }, '设备全部轮播（自动）'),
            h('option', { value: 1 }, '单段循环'),
            h('option', { value: 2 }, '顺序轮播（所选段）'),
            h('option', { value: 3 }, '随机轮播（所选段）')),
          h(ui.Btn, { onClick: () => saveIdleConfig(Number(idleMode), Number(idleMode) === 0 ? [] : idleSelected.map((id) => Number(String(id).replace(/^anim-/, '')))), disabled: !!animBusy || !idleConfig?.ok || (Number(idleMode) === 1 && idleSelected.length !== 1) || ((Number(idleMode) === 2 || Number(idleMode) === 3) && (idleSelected.length < 1 || idleSelected.length > 8)) }, '保存待机策略'),
          h('span', { className: 'ab-small ab-muted' }, idleStatus())),
        Number(idleMode) !== 0
          ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 7 } },
            (anim.items || []).map((item) => {
              const num = Number(String(item.id).replace(/^anim-/, ''))
              const onboard = animDeviceIds ? animDeviceIds.includes(num) : false
              return h('label', { key: `idle-${item.id}`, className: 'ab-small', style: { display: 'flex', gap: 4, alignItems: 'center' } },
                h('input', { type: 'checkbox', checked: idleSelected.includes(item.id), onChange: (e) => setIdleSelected((old) => e.target.checked ? [...new Set([...old, item.id])] : old.filter((v) => v !== item.id)) }),
                item.id,
                h('span', { className: 'ab-small ab-muted' }, animDeviceIds === null ? '（未查询上机状态）' : (onboard ? '已上机' : '未上机')))
            }))
          : null)
      : null,
    // 预传是 PSRAM 内存态兜底；候选按设备容量、槽位和单段大小动态规划。
    anim && anim.installed
      ? h('div', { className: 'ab-small ab-muted', style: { margin: '0 0 8px' } },
        `预传按这台设备最近确认的素材记录恢复；PC 按设备已占用空间和当前包大小规划，不会把容量不足的段反复加入退避；`
        + `设备剩余容量会在对账结果中显示，掉电即失，重连后可用「手动对账」恢复`)
      : null,
    // 预期管理（用户实测踩过）：动画只在待机页可见，字幕/聊天页与语音对讲期间看不到属正常。
    h('div', { className: 'ab-small ab-muted', style: { margin: '0 0 8px' } },
      '流式动画仅在待机页可见；语音对讲/字幕时自动暂停（会照常缓存）'),
    h(ui.Row, { label: '播放测试', hint: '流式播一次「待机」池里的随机一段；失败原因会显示在下方' },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(ui.Btn, { onClick: () => animAction('/anim/play', { mode: 'stream', pool: 'idle' }, '流式播放'), disabled: !!animBusy, kind: 'primary' }, animBusy === '流式播放' ? '播放中…' : '流式播一段'),
        h(ui.Btn, { onClick: () => animAction('/anim/play', { mode: 'local', pool: 'idle' }, '本地播放'), disabled: !!animBusy }, animBusy === '本地播放' ? '播放中…' : '播本地段'))),
    h(ui.Row, { label: '预传对账', hint: '查设备已装哪些段、占用多少配额（重连后用它找缺失）' },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(ui.Btn, { onClick: () => animAction('/anim/query', null, '查询设备动画'), disabled: !!animBusy }, animBusy === '查询设备动画' ? '查询中…' : '查询设备'),
        h(ui.Btn, { onClick: () => animAction('/anim/upload', uploadBody(firstBuilt), '上传首段'), disabled: !!animBusy || !firstBuilt }, animBusy === '上传首段' ? '上传中…' : '上传第一段试传'))),
    // R56：自动对账预传（连上自动补齐本设备记录；PSRAM 掉电即失，自动重传几乎是必需品）
    anim && anim.installed
      ? h(ui.Row, { label: '自动对账预传', hint: '设备连上后按该设备的已确认记录补传，首次空设备不会自动选段（音频优先让路，失败退避 30s/2min/10min）；上限双维度可配' },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h(ui.Btn, { onClick: () => animAction('/anim/reconcile-now', null, '手动对账'), disabled: !!animBusy }, animBusy === '手动对账' ? '对账中…' : '立即对账补传'),
          h('span', { className: 'ab-small ab-muted' },
            d.animAutoPrefill === false ? '已关（连上不自动补传）' : '已开（开关在下方设置表单）')))
      : null,
    anim && anim.installed
      ? h(ui.Row, { label: '预传上限', hint: '0=不设限（默认）；正整数=该维度上限。设备实际剩余容量会按 QUERY 动态扣除，容量不足的段会明确列出；改动进草稿，点底部「保存设置」落盘' },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('input', { className: 'ab-input', value: String(d.animPrefillMaxSegs ?? 0), onChange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v >= 0) patch({ animPrefillMaxSegs: Math.floor(v) }) }, style: { width: 56 } }),
          h('span', { className: 'ab-small ab-muted' }, '段 /'),
          h('input', { className: 'ab-input', value: String(d.animPrefillMaxMB ?? 0), onChange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v >= 0) patch({ animPrefillMaxMB: Math.floor(v) }) }, style: { width: 56 } }),
          h('span', { className: 'ab-small ab-muted' }, 'MB')))
      : null,
    // R56：待预传清单（=自动对账同源 expected），网格带 webm 预览
    reconcile && reconcile.ok
      ? h('div', { style: { margin: '4px 0 8px' } },
        h('div', { className: 'ab-small ab-muted', style: { margin: '0 0 4px' } },
          `待预传清单：设备 ${reconcile.have.length} 段 / 期望 ${reconcile.expected.length} 段 · `
          + `占用 ${(reconcile.usedBytes / 1048576).toFixed(2)} / ${(reconcile.quotaBytes / 1048576).toFixed(0)}MB，可用 ${(reconcile.availableBytes / 1048576).toFixed(2)}MB`
          + (reconcile.capacitySkipped ? `；设备限制未列入 ${reconcile.capacitySkipped} 段（${(reconcile.capacitySkippedIds || []).slice(0, 4).join('、')}${reconcile.capacitySkipped > 4 ? '…' : ''}）` : '')
          + (reconcile.missing.length ? ` · 缺 ${reconcile.missing.length} 段` : '')
          + (reconcile.stale.length ? ` · 旧版 ${reconcile.stale.length} 段` : '')
          + (reconcile.backoffSec ? ` · 退避中 ${reconcile.backoffSec}s` : '')),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
          reconcile.expected.map((e) => h('div', {
            key: e.id,
            style: { display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '6px 8px', border: '1px solid #ddd', borderRadius: 6, minWidth: 84 },
          },
            h('div', { className: 'ab-small' }, `anim-${String(e.animId).padStart(3, '0')}`),
            h('div', { className: 'ab-small ab-muted' }, (e.have ? '已装' : e.unavailable ? '缺匹配包' : '待补传') + (e.fps ? ' · ' + e.fps + 'fps' : '')),
            h(ui.Btn, { onClick: () => openAnimPreview(e.animId) }, '预览')))))
      : null,
    animMsg
      ? h('div', { className: 'ab-note' + (animMsg.ok ? '' : ' err'), style: { margin: '4px 0 10px' } }, animMsg.text)
      : null,
    animOpResults.length
      ? h('div', { className: 'ab-small', style: { margin: '0 0 10px', padding: 8, border: '1px solid rgba(120,140,170,.28)', borderRadius: 6 } },
        animOpResults.map((x) => h('div', { key: `${x.animId}-${x.ok ? 'ok' : 'err'}`, style: { color: x.ok ? '#86efac' : '#fca5a5', margin: '2px 0' } },
          `anim-${String(x.animId).padStart(3, '0')}：${x.ok ? '完成' : animResultReason(x)}`)))
      : null,
    h('div', { className: 'ab-small ab-muted', style: { margin: '4px 0' } },
      '真机联测：动画播放/上传按 §5.4.4 走 0x38-0x3F；固件未实装时这里的按钮会给出明确错误而不是静默失败。'))

  // —— 关于 tab ——
  const aboutCard = h(ui.Card, { title: '关于桌面机器鱼', desc: '硬件桥模块（aquafish）· 这里仅展示状态与版本' },
    h(ui.Row, { label: '模块 / 协议版本' },
      h('div', { className: 'ab-small' }, info ? `模块 v${info.version} · 协议 ${info.protocol}` : '读取中…')),
    h(ui.Row, { label: '链路状态' },
      h('div', { className: 'ab-small' },
        info
          ? `${info.state || '未知'}${info.reason ? `（${info.reason}）` : ''}${info.device ? ` · 固件 fw${info.device.fw}${info.device.board ? ` · ${info.device.board}` : ''}` : ''}`
          : '读取中…')),
    h('div', { className: 'ab-small ab-muted', style: { marginTop: 10 } },
      '设置改动在底部「保存设置」落盘；保存后宿主会刷新面板，tab 记忆保留。',
      h('br'), '自检：模块目录下 npm test（协议 / 离线 / 模块 / 传输 / 串口发现 五套）。',
      h('br'), '文档：模块仓 README.md；协议参考 D:\\Project\\DaFeiYu\\docs\\aurafish-hw\\ARCHITECTURE.md。',
      h('br'), '设备连接请看上方状态。鱼身喇叭可在「对讲」里试听。'))

  // 统一保存条（每个 tab 底部都有，落盘后宿主刷新面板）
  const saveBar = h('div', { className: 'ab-flex', style: { marginTop: 16, gap: 10, alignItems: 'center' } },
    h(ui.Btn, { kind: 'primary', onClick: async () => { await doSave(draftSettings); toast('已保存：3 秒内按新参数自动重连') } }, '保存设置'),
    h('span', { className: 'ab-small ab-muted' }, '改动先进草稿（与宿主共用撤销 / 离开提醒），点这里才落盘'))

  const body = tab === 'conn'
    ? [
      cardOf('连接参数', '网络是当前主路径；改完点底部「保存设置」后自动重连。', byGroup('conn', '连接参数')),
      cardOf('高级连接', '仅在维护 STM32 兼容链路时填写。串口能力保留在底层，不占用主操作区。', byGroup('conn', '高级连接')),
    ]
    : tab === 'servo' ? h(ServoPanel)
    : tab === 'camera' ? h(CameraPanel, { draft: d, patch, save: doSave })
    : tab === 'voice' ? [h(VoiceSettings, { tab, d, patch, toast })]
      : tab === 'talk' ? [
          h(ui.Card, { title: '待机采音', desc: '保存后生效。鱼身麦克风经 WS 传到本机检测，仅唤醒后的问题送语音识别。关闭不影响按键对讲和播放。' },
            h(ui.Row, { label: '待机采音', hint: '实际状态 · ' + wakeStatus },
              h(ui.Switch, { checked: d.wakeEnabled === true, onChange: v => patch({ wakeEnabled: v }), label: '待机采音' })),
            h(ui.Row, { label: '唤醒词', hint: '请填写四个汉字，例如你好小鱼' },
              h('input', { className: 'ab-input', value: d.wakeWord ?? '你好小鱼', onChange: e => patch({ wakeWord: e.target.value }) }))),
          h(VoiceSettings, { tab, d, patch, toast }),
          h(ui.Btn, { onClick: previewVoice, disabled: previewing }, previewing ? '试听中…' : '在鱼上试听已保存的配置'),
        ]
      : tab === 'feedback'
        ? [
          displayCard,
          animCard,
          cardOf('播放与音量', null, byGroup('feedback', '播放与音量')),
          cardOf('访问安全', null, byGroup('feedback', '访问安全')),
        ]
        : [aboutCard]

  return h('div', null,
    h('div',{className:'af-nav'},
      h('style',null,'.af-nav .ab-seg{flex-wrap:wrap;max-width:100%;box-sizing:border-box}.af-nav .ab-seg button{white-space:nowrap;flex:auto}'),
      h(ui.Seg, { value: tab, options: TABS, onChange: pickTab })),
    h('div', { style: { marginTop: 12 } }, body),
    tab === 'camera' || tab === 'servo' ? null : saveBar)
}

// 供单测断言的结构元数据（module.test.mjs 的 tab 结构守卫用）
AquafishPanel.__tabs = TABS
AquafishPanel.__fields = FIELDS

return AquafishPanel
