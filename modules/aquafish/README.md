# 桌面机器鱼（aquafish）

## 0.2 改了什么（2026-12-20）

- **适配 Aurabot 插件 V2 版本**：模块改为双入口（v1 走 setup、v2 走 apply），新增 `lib/compat.mjs` 兼容层抹平两版接口差异，模块主体逻辑保持不变。v2 下的识图、hub 会话等宿主内部面缺失时按既有路径优雅降级。v1/v2 均可通过 `npm test`（新增 `test/compat-v2.test.mjs` 冒烟）。

## 语音拍照

1. 宿主首次升级后重新加载 Aurabot 插件一次。旧宿主仍可普通对讲，但不会给模型提供语音拍照工具。
2. 连接支持摄像头的机器鱼，打开「桌面机器鱼 → 摄像头」。在「视觉识别」中保存模型来源和配置。「测试模型」只发送合成测试图。
3. 在「允许的拍照来源」中打开「允许语音拍照」，点击「保存设置」。这个开关默认关闭。麦克风没有声纹认证，附近的人也可能触发拍照。语音拍照会将实际画面交给所选视觉服务，识别文字再回到本轮对话。默认不在本模块保存照片，宿主识图可能登记附件。
4. 按住对讲键说话后松开，或在「对讲」启用待机采音后，用自己的四字唤醒词进入对讲。使用自然语言即可，例如「帮我看看桌上有什么」。是否需要实时画面由当前对话模型结合上下文决定。需要支持原生工具调用的对话模型。

每轮最多调用一次 `fish_photo`，该轮只提供这一个工具。语音使用专用硬件会话或已验证的主人私聊上下文。调用拍照工具时只通过鱼播报，不再投递 QQ，普通对话沿用原有路由。QQ 主人私聊拍照和面板拍照各有独立入口。若使用主人私聊模式，建议在「对讲」明确填入主人 QQ 号，避免自动选中其他私聊。

离线回归可运行 `node voice/test/module.test.mjs` 和 `node test/voice-host.integration.mjs <Aurabot源码目录>`。后者使用临时工作区、假设备和模拟宿主，不连接真实服务，也不进自动测试 glob。

给大肥鱼一个硬件身体。module 是 **PC 侧桥**：把 aurabot 的对话/指令变成 AUFISH 帧，把硬件上行的音频、按键、错误帧收回来。

两种板子、**同一套帧协议**，传输可插拔、连上自动识别板型：

| 轨 | 板子 | 传输 | 说明 |
|---|---|---|---|
| A | STM32F407VET6 DevEBox | USB-TTL 串口（`serialport`） | 默认通道，921600 8N1 无流控 |
| B | ESP32-S3-DevKitC-1 N16R8 | WebSocket（`ws`） | 经「哑管道」中转站（**官方托管，无需自行搭建**），`wss://<host>/aufish/v1?role=pc&id=<deviceId>` |

- 协议：AUFISH protocol v1（`AA 55 | VER | CMD | SEQ | LEN(2,LE) | PAYLOAD | CRC16-CCITT-FALSE`）；应答 CMD 固定 `0x7E(ACK)`/`0x7F(NAK)`，靠 SEQ 与请求关联（R22；旧规则 `CMD|0x80` 已废止，`0xA0–0xA6` 为设备自发帧专用段）
- 板型识别：连上自动发 `GET_VERSION(0x02)`。应答按长度分三档（定案 R15/R16）：**24 字节** = 新固件，读末尾 `board_id`/`board_rev` **和 `u16 caps`（能力位图，以固件上报为准）**；**22 字节** = 过渡期固件，只读板型、能力回落静态表；**20 字节及以下** = 旧载荷，一律按 `board_id=0x01`（STM32）兼容。带 `0x00` 成功前缀时（21/23/25 字节）先剥首字节再判；非常规长度按上一档处理并在日志里 warn。
- 能力位：`bit0 DISPLAY / bit1 CAMERA / bit2 CHASSIS / bit3 SERVO / bit4 AUDIO_OUT / bit5 MIC / bit6 KEY / bit7 NET / bit8 CLIP_STORE / bit9 PTT_AUTO / bit10 TOUCH / bit14 VENDOR`（11–13/15 保留）。`fish_display`/`fish_expression` 只在 `caps & CAP_DISPLAY` 非零时注册；老固件没有 caps 时回落静态表判据。R24 起聊天页文本命令为 `0x30 TEXT_SHOW`（`u8 who` + UTF-8，who 0=主人消息/1=AI 回复）与 `0x31 TEXT_CLEAR`（空载荷幂等，预留库函数 `link.textClear()`，不出工具）；0x32–0x37 仍是 `DISP_*` 原语义，旧「DISP_TEXT 绝对定位+GB2312」定义废止。
- 板型差异**只在** `lib/board.mjs`（能力表）与 `index.mjs` 的工具注册处，业务层没有 `if (板型)` 分支

## 装依赖（仅源码开发者需要）

市场发布包是**独立运行包**：`serialport`、`ws` 已随包内置（esbuild 打进产物 + 全平台原生 prebuilds），从市场装完即用，不需要 `npm install`。

从源码运行/开发时，`serialport` 是**原生模块**，必须装在模块目录内（官方支持的路径）；`ws` 是纯 JS，同样装在这里：

```powershell
cd "$env:USERPROFILE\.dsh\plugins-data\aurabot\modules\aquafish"
npm init -y
npm install serialport@13 ws
```

- `node_modules` 被宿主的 `SKIP_DIRS` 跳过，**不会**每次热加载重拍快照；
- 快照在 `modules/aquafish/.aurabot-cache/<stamp>/`，向上找 `node_modules` 正好命中，依赖能正确解析；
- `serialport@13` 的 `@serialport/bindings-cpp` 走 **N-API 8**，自带 `win32-x64` prebuild，无需本地编译，跨 Node/Electron 版本 ABI 稳定（实机验证过系统 Node 24 / DSH 内嵌 Node / Electron 44 宿主三方均加载成功）。

**装不上也能用**：模块 `import('serialport')` 失败只会降级成「离线模式」，所有 `fish_*` 工具返回明确提示，模块本身不会崩。

## 会碰哪些东西（自查清单）

| 资源 | 用途 |
|---|---|
| 串口（默认 921600 8N1，端口名在面板里填） | 轨 A：STM32 板 |
| WebSocket 出站（`ws`/`wss`，地址在面板里填） | 轨 B：ESP32-S3 经哑管道 |
| `api.dataDir()` → `.../modules-data/aquafish/` | 录音 WAV、日志落盘 |
| `api.dataDir('rec')` → `.../modules-data/aquafish/rec/` | 上行录音与待播 WAV 默认目录 |

子进程仅用于本模块的媒体管线：ffmpeg 解码动画帧、Python 跑本地语音识别与唤醒词、PowerShell 系统语音合成；不 eval、不写 dataDir 之外的目录。串口路径不暴露成可写的 `api.route` 接口。
`module.json` 的 `capabilities` 声明 **`filesystem` / `plugin-internals` / `network` / `process` / `plugin-config`**：`network` 只连用户在面板填写的设备地址与视觉模型地址；`plugin-config` 读宿主配置取语音/模型全局设置；`plugin-internals` 走中枢发起鱼轮次与照片轮次。

## 工具

| 工具 | 类别 | 说明 |
|---|---|---|
| `fish_ping` | 只读 | 发一帧 PING 等应答，报往返延迟 |
| `fish_version` | 只读 | 固件版本 + 协议版本 + **板型**（STM32F407 / ESP32-S3 / 未知） |
| `fish_status` | 只读 | 供电电压 / 芯片温度 / 开机时长 / 错误标志 / 链路状态 / 板型 |
| `fish_talk` | 动作 | 把一段话投到鱼屏幕聊天页显示——**TTS 接入前的占位表现**，走 R24 `TEXT_SHOW`（0x30，who=1），超长自动按句分条；固件回 `ERR_UNSUPPORTED`（没有聊天页命令）时按预期占位处理不报错 |
| `fish_gesture` | 动作 | 语义动作：`center / look / nod / shake / survey / stretch / happy / shy / sleep / wake / think` |
| `fish_look` | 动作 | 转头：pan ±60°，tilt ±30° |
| `fish_say` | 动作 | 读本地 WAV（16 bit PCM）→ 512 B 分片下发设备播放 |
| `fish_record` | 动作 | 让设备录音，上行 0xA5 分片自动拼成 WAV 落盘（`start / stop / status`） |
| `fish_display` / `fish_expression` | 动作 | **按 caps 注册**（R15/R24）：`caps & CAP_DISPLAY` 非零才出现（ESP32 新固件 0x00F9 有 bit0；老固件无 caps 时回落静态判据）。`fish_display` 走 R24 聊天页文本 `TEXT_SHOW`：`{text}` 必填、UTF-8 单帧 ≤1023 字节，超长由 PC 侧按句读边界切成多条**串行**逐条发（每条等 ACK 再发下一条，§5.2 单挂起请求）；NAK 0x08 提示升级 ESP32 固件、0x05 提示稍后重试、0x04 视为模块内部 bug。`fish_expression` 仍走 0x35/0x36 原语义 |

只读类可在设置里放宽到群聊（`allowSocialReadOnly`，默认关）；动作类**永远**只给主人私聊。

## 安全四道（四道全与，任一不通即拒）

1. **`level === 'full'`**：工具注册工厂里先过滤一次（`if (!full) return tools`），`execute` 里用捕获的 level 再核一次；动作类不认 social。
2. **`api.core.hub.turnSendersAllOwner(sessionId)`**：本轮说话的人**全是**主人。（不用 `turnHasOwner`——主客同轮会被借权。）
3. **`api.isOwner(userId)`**：精确到 platform+account。
4. **`api.settings().ownerIds`**：模块自维护兜底白名单，填了就必须命中。

对应 `index.mjs` 的 `authorise()`，工具执行统一走 `gate()`。

## 配置（面板「桌面机器鱼」）

面板为**胶囊 tab 分组**（连接 / 串口助手 / 反馈 / 关于，与设置「平台」页同款样式，选中状态记 localStorage）：设置字段表单由 `panel.js` 自己渲染——模块定义 `settings: []`，宿主不再渲染自动表单卡片（字段全部收进 tab）；运行时默认值仍由 `DEFAULTS` 提供。「关于」tab 展示模块/协议版本与链路状态（`/info` 接口，只读主链路）。

> **STM32 串口轨暂停**（2026-12-12 拍板）：串口相关 UI 收进「串口助手」tab（主界面默认不出现），`transport` 下拉把 `ws` 提到首位、`serial` 标注「暂停开发」；串口功能与协议代码**全部保留**，恢复开发时直接可用（真机验证项标「待硬件回归」）。

| 键 | 默认 | 说明 |
|---|---|---|
| `transport` | `serial` | 连接方式**下拉三选**（面板「连接」tab · 连接参数卡；`ws` 列首位）：`ws` = ESP32-S3 走 Wi-Fi（哑管道中间层）；`serial` = STM32F407 走 USB 串口（**标注暂停开发**）；`tcp` = 局域网直连，**本期未实现**（M4 后置，选了会明确提示，不会静默退回串口） |
| `serialPort` | 空 | COM 口名，例如 `COM5`（「串口助手」tab · 串口连接卡）；`transport=serial` 时留空 = 离线模式 |
| `baudRate` | 921600 | 协议定稿值（串口） |
| `wsUrl` | 空 | `wss://<哑管道中转站地址>/aufish/v1`（中转站由官方提供，不开放自建）；只填域名会自动补路径与 `role=pc&id=` |
| `deviceId` | 空 | 板子 MAC 后 6 位，例如 `A1B2C3`，作为 `?id=` 带上 |
| `deviceToken` | 空 | 中转站下发的 `Bearer` 令牌（面板里是密码框） |
| `autoConnect` | 开 | 打开模块自动连、断线自动重连 |
| `reconnectMs` | 5000 | 串口的重连间隔（WS 走 1/2/4/8/16/30 s 退避 ±20%） |
| `defaultVolume` | 80 | 播放音量 0–100 |
| `paceRealtime` | 开 | 按真实时间节奏发分片；关掉会把 WAV 尽快灌进设备（调试用，可能溢出设备缓冲） |
| `allowSocialReadOnly` | 关 | 只读工具是否放宽到群聊 |
| `ownerIds` | 空 | 第四道兜底白名单，逗号分隔 |
| `feedbackMode` | `current` | 动作反馈投递目标（四选）：`current` = 只回调用会话（默认，不改 aurabot 路由）；`owner` = 额外投递主人私聊；`chat` = 额外投递到 `feedbackChatId` 指定的 QQ 会话；`session` = 逐条记入「QQ 主人硬件私聊」专用 DSH 会话（只建 DSH 会话，不造 QQ 对话，面板按钮创建） |
| `feedbackChatId` | 空 | `feedbackMode=chat` 时的目标会话 ID（面板下拉选择，来自 aurabot 的 QQ 会话列表；`system:*` 是模块专用会话、不是 QQ 发送目标，填了也不发） |

面板改连接参数后**不用重载模块**：3 秒巡检发现变更会自己重连（切 `serial`↔`ws` 也算变更）。

## 串口助手与动作反馈（面板「串口助手」/「反馈」tab 内的卡片）

模块面板由 `panel.js` 全权渲染（胶囊 tab：连接 / 串口助手 / 反馈 / 关于；底部统一「保存设置」落盘），通过 `{ access: 'panel' }` 的 `api.route` 接口取数，全部走草稿流（与宿主草稿共用撤销 / 离开提醒）：

- **扫描串口**：`SerialPort.list()` 列出可用口，按 VID/PID 标芯片（CH340/CH341/CH9102、CP210x、FT23x、ESP32 USB-JTAG、STM32 VCP、PL2303、RP2040；没命中再按厂家名兜底），疑似鱼口标「（疑似鱼）」，选中即写入 `serialPort` 草稿。
- **检测**：对选中口开**独立临时链路**发 `GET_VERSION` 探测——ACK 且版本合法 → `✓ COM5：鱼 fw1.0.0 caps=0x0078（STM32F407VET6 DevEBox）`；连上但没应答（含 ACK 但载荷不合法）→ 「不是鱼 / 固件没刷 / 波特率不对」；打开失败按原因分「串口被占用（先断开再试）」「口上没有设备」「其它」。探测完即关，**不破坏原连接**；主连接恰好就用这个口时直接走主链路查询（面板标注），避免自己占用自己。
- **扫描全部串口找鱼**：逐口探测，真鱼单独标出，一键「用这个口」。
- **动作反馈 · 目标会话与专用会话**：① 工作区会话下拉（aurabot QQ 会话列表，含标题；`system:*` 专用会话不在此列），选中写 `feedbackChatId` 草稿并把去向切到「指定工作区会话」；② **创建专用会话**按钮（`POST /feedback/ensure-session`，幂等）——模块用中枢 `hub.runSystemTurn('aquafish-feedback', 'QQ 主人硬件私聊', …, { noTools: true, titleMode: 'full' })` 程序化建出名为「QQ 主人硬件私聊」的 DSH 工作区会话（已存在直接复用），成功后草稿自动切到「专用会话」模式；硬件反馈此后逐条记入该会话（每条 = 一轮，她只简短确认），QQ 侧没有这个会话。

【待硬件回归】扫描/检测逻辑有假传输层单测（`discovery.test.mjs`，11 例），真串口上的芯片标注与探测行为**尚未在真硬件上验证**（硬件断开，联调恢复后按上面流程回归即可）。

### 动作反馈发到哪（查证结论，2026-12-11）

- `fish_*` 工具的返回 `{ ok, message }` **只回给模型**（`API.md`「工具返回结构」）；模型回复投递目标是**当前会话绑定的 chat**（hub `deliverTurn`）。所以：QQ 会话里触发 → 回 QQ；主人/用户在 DSH 工作区**手动新开的会话**（`hub.isOwnedSession` 为 false、无 chat 绑定）里触发 → 回复只留在该会话内，QQ 侧看不到——这就是「反馈发到新会话」的根因。模块**改不了**这条路由，只能做**额外投递**。
- 因此反馈实现为（`feedbackMode` 四选，面板「反馈」tab）：`current` 保持现状；`owner`/`chat` 在**动作类工具成功**时额外 `api.sendText()` 投递一份（只读查询不投、infoOnly 返回不投、动作失败不投——失败原因由模型在调用会话里解释）；`session` 走**专用 DSH 会话**：`hub.runSystemTurn` 每条反馈开一轮（模块侧串行队列保序，busy「上一轮还没结束」自动隔 3 s 重试一次，失败只记日志不连累工具返回；`noTools` 确保她只回简短确认）。两种机制的边界：`sendText` 只认 QQ 会话（`system:*` 没有网关必失败，代码里直接按未配置跳过）；`runSystemTurn` 只认系统会话（`system:aquafish-feedback`），二者互不越界。

## 时序（按传输层区分）

| | 心跳 | ACK 超时 | 重连 |
|---|---|---|---|
| 串口 | 200 ms | 300 ms | 面板 `reconnectMs`（默认 5 s） |
| WS | 1000 ms | 1000 ms | 1/2/4/8/16/30/30… s，±20% 抖动；另加 WS 控制层 ping 20 s，连续 2 次无 pong 判链路断 |

## 离线降级

没有硬件时（现在就是）所有 `fish_*` 都会给出明确原因而不是抛异常，例如：

- 没填串口 → `机器鱼现在没连上（没有配置串口（面板「桌面机器鱼」里填 COM 口，例如 COM5））…`
- 没填 WS 地址 / 设备 ID → 同一句式，指明缺哪项
- 端口不存在 / 被占用 → 打不开串口的系统错误原文，并自动重连
- 服务器连不上 / 令牌错 → `鉴权失败（HTTP 401/403）：检查 deviceToken 是否正确`，或握手失败原因
- 链路开着但设备不回 → 状态转 `silent`，工具提示「设备没回应（固件没刷 / 波特率不对 / 线接反？）」
- `serialport` / `ws` 没装 → 提示去模块目录 `npm install serialport@13 ws`

自检（五套都能离线跑，不需要串口、不需要真硬件、不需要服务器）：

```powershell
cd "$env:USERPROFILE\.dsh\plugins-data\aurabot\modules\aquafish"
node test/protocol.test.mjs   # 协议层：帧编解码 / CRC / 解析 / WAV 分片 / 上行录音拼装
node test/offline.test.mjs    # 链路层：注入假传输层，验离线、超时重传、重连
node test/module.test.mjs     # 模块层：安全四道 + 离线工具行为 + 生命周期 + 反馈投递/专用会话 + 录音桥/按键对讲 + panel 编译守卫
node test/transport.test.mjs  # 传输层：本地起 WS 假设备跑全链路（连→AUTH→GET_VERSION→PING→收发）
node test/discovery.test.mjs  # 串口扫描/探测：假传输层三态（成功/无应答/占用）+ 芯片标注
npm test                      # 五套一起跑（当前 156 passed / 0 failed）
```

## 给其他模块 / 面板用的编程接口

`setup()` 返回：

- `status()` → `{ state, reason, stats, recording, events, lastLevel }`
- `playWav(buffer, { volume })` → 播一个 WAV（`Buffer`），返回 `{ ok, sent, chunks, volume, durationMs }`
- `playPcm(pcm, { rate, channels, bits, volume })` → 任意 PCM 包成 WAV 再播
- `link` / `dispose()`
- `record` → 录音桥（给语音模块用，协议层零改动）：`state()` / `start(ms)` / `stop()`（stop 带 `{ ok, message, record: { wav, path, durationMs, … } }`）+ `onVoiceNote(fn)`——**按键对讲通知**：设备 PTT 键（EVT_BUTTON key=0x02）之后的 0xA5 流自动起录（`source='button'`），松手停录、空闲 1.5s 自动收尾后经 `onVoiceNote` 推出 `{ wav, path, durationMs, bytes, reason }`（短于 300ms 的误触丢弃；返回解绑函数）。`fish_record` 工具录音 `source='tool'` 不触发该通知；EVT_BUTTON 未知 action（如 long_press=2）宽松忽略只记日志

**TTS 对接预留点**：下期 voice 模块产出 WAV/PCM 后直接调 `playWav` / `playPcm`，不需要动协议层，也不需要改 `fish_say`。

## 协议歧义（已裁定，见 ARCHITECTURE.md §5.4 与 §11）

原 `0xA5 AUDIO_REC_DATA` 载荷写成 `u16 seq, u8 len, PCM` 且 §4.5 曾写「3.2 KB 一帧」，与帧上限 1024 冲突。
**2026-12-08 已由架构师裁定（ARCHITECTURE.md §5.4 / §5.4.2 / §11 R1/R2），本模块已按裁定实现：**

- 载荷 = **`u16 seq, u16 len, PCM`**（小端）。`len` = 本片 PCM 字节数（1–512），
  **必须等于帧头 `LEN - 4`**；不等则该帧**整帧丢弃并累加错帧计数**（上行单向无 ACK，不回 NAK），
  计入 `Recorder.state().badFrames` 并在日志里 warn 一条；
- `seq` 是 u16 音频分片序号，跨片单调 +1、65536 回绕；帧头 `SEQ` 字段填 `seq & 0xFF`；
- R2：采集块 = **3.2 KB / 100 ms**，串口分片 **≤512 B/片**（每 100 ms 约 7 片）——两者不是同一个量，
  帧头上限 1024 说的是单片，`Recorder` 按分片序号拼包，不受影响。

## 目录

```
aquafish/
├── module.json      # id/version/api/platforms 必须与 index.mjs 字面一致
├── index.mjs        # 模块定义、安全四道、10 个工具、面板接口、生命周期
├── panel.js         # 自定义面板（胶囊 tab：连接/串口助手/反馈/关于；设置表单全迁此处），宿主 new Function 执行的函数体
├── lib/
│   ├── protocol.mjs # 帧编解码、CRC16-CCITT-FALSE、命令号、载荷读写（不含板型分支）
│   ├── board.mjs    # 板型识别唯一入口：parseVersion / capabilitiesOfBoard / describeBoard
│   ├── serial.mjs   # 链路层 FishLink（与物理层无关）：SEQ、ACK/重传、心跳、断线重连、离线降级
│   ├── discovery.mjs # 应用层串口扫描/探测（不碰协议层）：chipOf / scanPorts / probePort / probeAllPorts
│   ├── gestures.mjs # 语义动作 → 宏/舵机角度的映射
│   ├── audio.mjs    # WAV 解析/封装、512 B 分片、上行录音拼装
│   ├── build.mjs    # 构建独立运行包（esbuild 打包依赖树 + 原生 prebuilds + asr_local.py）
│   └── transport/   # 传输层（可插拔，createTransport 按配置装配）
│       ├── index.mjs  # 工厂：transport=serial/ws（tcp 本期留给 M4）
│       ├── serial.mjs # 轨 A：serialport 打开 USB-TTL，AA 55 分帧 → 'frame' 事件
│       └── ws.mjs     # 轨 B：ws 连哑管道 relay，一条 WS 二进制 message 即一帧
├── voice/             # 语音链路：录音、本地/云端 ASR、TTS、待机唤醒（lib/asr_local.py 随包发布）
├── docs/proto/aufish_proto.json # 命令号/错误码单一真源（与固件 aufish_proto.h 字面一致）
├── test/
│   ├── protocol.test.mjs   # 帧/CRC/解析/WAV/录音拼装单测
│   ├── offline.test.mjs    # 离线降级与重传路径（假传输层）
│   ├── module.test.mjs     # 安全四道与离线工具行为、反馈投递（含专用会话）、panel 编译守卫
│   ├── transport.test.mjs  # 传输层全链路（本地 WS 假设备：连→AUTH→GET_VERSION→PING→收发）
│   └── discovery.test.mjs  # 串口扫描/探测与芯片标注（假传输层三态）
```

## License

MIT
