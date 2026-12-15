# CoNest Agent 在多人环境中的语音交互设计

2026-12-15 · 基于当前源码和官方文档的设计草案

部署步骤、实际时序和当前验收范围见 [CoNest 现场多人语音与 GPT-Live](gpt-live-implementation-plan.md)。本文记录接入前的评估和延迟目标。

**主场景是同一个物理空间里有多人说话，一台语音终端会听到多个人的声音。** 像处理群聊消息一样，CoNest 先判断每段话是谁说的、是否在对 Agent 说。旁人互相交谈时保持安静。有人直接呼叫 CoNest 或接续 Agent 的提问时，由 `gpt-live-1.1` 用同一个 Agent 的人格回应。多人现场发单默认开启，未注册说话者可用独立访客身份提交其权限范围内的任务，与成员共用工单和执行链路。 [GPT-Live-1.1](https://developers.openai.com/api/docs/models/gpt-live-1.1) · [客户端委托](https://developers.openai.com/api/docs/guides/live-delegation#configure-client-delegation)

## 部署位置

- **N100 上的 CoNest Runtime** 承载局域网语音来源。它接收已配对终端的音频，区分说话人、判断是否该接话并管理 Live 会话，持有 OpenAI 项目密钥，并按成员或访客归属将委托交给现有工单链路。
- **局域网语音终端** 发现并连接 N100，采集同一空间里的声音，播放 Agent 的回复，并提供字幕、本地回声处理和触控打断。
- **OpenAI 云端** 运行 `gpt-live-1.1`。模型以 CoNest Agent 的人格听说，将音频、字幕和任务委托事件发回 N100。 [Live 服务端 WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=live)

## 与当前 CoNest 的接口

- **设备接入。** 启用 `lanEnabled` 后，Android 终端通过 mDNS 自动发现 CoNest，再经 `/lan/ws` 配对和连接。终端可收发 16 kHz 单声道 PCM16LE。当前语音入口从私有设备绑定取得发起者，适用于个人终端。多人模式下，设备配对用于校验音频来源，发言归属另外判断。现有 `VoiceSpeechProvider` 按整段转写并返回文本，仓库的独立 USB 单轮脚本使用 `gpt-realtime-2.1`。多人模式需要说话人分析和 Live 双向流式适配。 [局域网设备](lan-devices.md) · [现有设备归属检查](../../src/app/devices/registry.ts#L469) · [语音提供方接口](../../src/sources/voice.ts#L21) · [Realtime 单轮脚本](../../voice-terminal/README.md#openai-realtime-单轮测试) · [Live 迁移](https://developers.openai.com/api/docs/guides/live-migration)
- **研判与执行。** Eval 负责候选消息的评估和决策记录。`settings.eval.model` 还用于成员的私有文本 Router，决定直接回复、建单或关联已有工单等，并为未单独配置模型的飞书和 QQ 群寻址提供后备。成员模式默认采用 `hy4-flash` 路由与一个 `hy4` worker 执行工单。更换研判模型会同时影响这些文字路径，语音前台用独立配置即可接入。 [会话模型选择](../../src/app/sessions.ts#L193) · [飞书寻址](architecture.md#智能寻址) · [QQ 寻址](../../src/app/qq-ingress.ts#L183) · [Eval 状态](../../src/core/evals.ts#L23) · [默认模型](model-routing.md)

## 模块化方案

首版在 N100 的 CoNest Runtime 内挂载可热启停的语音模块。设备网关和语音分别管理运行状态，语音 Source 保存启用状态、提供方和模型。终端通过同一条 `/lan/ws` 连接访问设备能力和语音，OpenAI 密钥由 N100 注入语音模型适配器。 [Runtime 接线](../../src/app/runtime.ts#L331) · [局域网配置](lan-devices.md#3-配置与网络前提)

```mermaid
flowchart LR
  People[同一空间里的多位说话人] <-->|收音与播放| Terminal[局域网语音终端]
  Terminal <-->|局域网 WebSocket| Device
  subgraph N100[N100 上的 CoNest Runtime]
    Device[设备网关与注册] <-->|已认证的设备连接| Voice[语音来源]
    Voice <-->|音频片段与发言归属| Speech[说话人区分与寻址]
    Voice <-->|面向 Agent 的对话| Adapter[GPT-Live 适配器]
    Voice <-->|成员与访客的委托和回执| Task[私有路由与工单核心]
  end
  Adapter <-->|Live API| Cloud[OpenAI 云端]
```

| 模块 | 接口与职责 |
| --- | --- |
| 设备接入 | 复用 mDNS、`DeviceRegistry` 和 `LanGatewayServer`。负责发现、配对、设备 MCP 工具与 WebSocket。通过 `subscribeVoice` 把已认证的 `LanVoiceSession` 交给语音前台。 [网关订阅](../../src/app/devices/ws-gateway.ts#L108) |
| 语音来源 | `VoiceSurface` 继续负责成员请求和回执。新增说话人区分和寻址，保留短时发言上下文并管理云连接与待播音频。面向 Agent 且清晰的发言进入 Live 对话。 [语音入口](../../src/sources/voice.ts#L116) |
| GPT-Live 适配器 | 处理 Live 的启动、音频封装、字幕、委托和关闭事件。向语音来源提供实时听说接口，现有的 `VoiceSpeechProvider` 继续处理分段转写和整段合成。 [现有语音提供方](../../src/sources/voice.ts#L21) |
| CoNest 核心 | 已验证成员的委托沿用 `personal` Trigger。访客委托由宿主绑定独立归属后进入同一个工单库和共享 worker 队列。成员在自己的空间收件，访客凭本单的取件凭据领结果。 [个人 Trigger](../../src/sources/personal.ts#L6) · [工单架构](architecture.md) |

设备连接、现场语音会话和工单分别拥有生命周期。设备上线和格式声明用于准备音频通道，终端进入收音状态后由 N100 本地判断发言。当有人呼叫 Agent 时按需建立 Live 会话，对话结束或空闲时释放云会话和待播放音频，已授权设备可继续在线。设备解绑或成员停用后移除对应的访问权限。云端故障由终端显示，已提交的工单在现有队列中继续执行。 [连接挂载](../../src/app/devices/ws-gateway.ts#L251) · [现有格式事件](../../src/app/devices/ws-gateway.ts#L395) · [设备撤权](../../src/app/devices/registry.ts#L398)

语音会话把同一次委托关联到一个稳定请求 ID，宿主在入口和回传时检查成员和设备归属。可在接收时立即反馈「已收到」，工单进入队列后再以宿主回执播报「已接单」。语音前台统一管理 Live 回复和后台回执的播放，打断时清理相关音频，迟到的音频按原会话丢弃。 [现有提交与回传](../../src/sources/voice.ts#L219)

## 热插拔要求

**管理员在运行中启停可选功能，CoNest 始终使用同一个 Runtime 和 SQLite 连接。** 成员登录、网页与其他已启用入口收件、正在运行的 worker 和工单调度持续工作。模块的配置描述持续注册，开关只改变它的运行实例及所持连接、订阅、定时器和缓存。

当前 `lanEnabled` 在 Runtime 构造时决定是否创建网关，启动核心前会等待网关监听。`subscribeVoice` 的注销函数清除订阅，而已连接终端的语音回调由各自的 WebSocket 持有。这两处需要按模块生命周期改造。部分既有来源的开关还走全局重启路径，纳入热插拔时需迁到各自的运行期启停。 [Runtime 构造](../../src/app/runtime.ts#L331) · [启动顺序](../../src/app/runtime.ts#L406) · [网关订阅](../../src/app/devices/ws-gateway.ts#L108) · [回调分派](../../src/app/devices/ws-gateway.ts#L296) · [来源设置重启条件](../../src/app/settings.ts#L214) · [设置检查字段](../../src/deployment.ts#L70)

| 操作 | 模块行为 |
| --- | --- |
| 开启语音 | 在现有网关上挂载新的语音会话处理。已配对的终端可以沿原连接开始新对话。密钥或连接异常记在语音模块状态，其他功能继续处理请求。 |
| 关闭语音 | 先关闭语音输入和委托，使本次启用的回调失效，再释放 Live 会话、临时音频和说话人标记、计时器与播放队列。已有工单继续执行，结果可在个人空间查询。设备 WebSocket 和 MCP 工具照常使用。 |
| 关闭局域网接入 | 关闭监听、mDNS 和依赖该网关的语音会话，保留设备绑定和凭据。重新开启后终端可用原凭据重连。对新发往该网关的工具调用返回不可用，在途调用按已知结果或连接中断结算。 |

开关按模块串行应用。保存的目标设置和实际运行状态分别显示，启动失败时清理已申请的资源。语音已启用且网关停用时显示等待网关，网关恢复后由发言者重新开启对话。停用时先撤下旧实例的输入和回传资格，提交语音委托前在工单入口核对当前实例和发起者的授权范围。关闭后迟到的音频和委托应丢弃，已经提交的请求沿稳定请求 ID 去重。 [现有原子提交](../../src/sources/voice.ts#L219)

现有 outbox 的消息投递一次处理一条。语音回执应尽快交给该会话的有界播放队列，由语音模块管理播放和云端等待。停用期间或原会话已结束时，按语音渠道不可用结算回执，后台报告继续保存在工单中。 [outbox 投递](../../src/app/outbox.ts#L25)

首版验收在同一个真实本地 Runtime 内进行，Live 上游使用模拟服务。让一个工单执行、另一个排队，在多人场景中触发 Agent 后关闭再开启语音。验证网页可以连续提交和查询，现有 worker 继续同一次执行，队列和工单 ID 连续，设备 MCP 正常，旧会话无法继续播报或建单，终端沿原连接开启新一轮。另测并发开关、上游握手失败，以及网关重开后终端持原凭据重连。关闭和开启时核对 Runtime 实例及重启回调，避免把同进程内的 Runtime 重建当作通过。 [现有离线 LAN 测试](../../tests/offline-lan-devices.spec.ts)

## 独立来源如何处理多人发言

**局域网语音**与微信、飞书并列，沿用已注册的 `voice` 标识。文字群聊已提供每条消息的发件人，现场语音需要从同一路麦克风的音频里推断说话人和接话对象。终端、N100 上的来源模块和 GPT-Live 一同提供 CoNest Agent 的语音交互。 [Source 接口](../../src/sources/kind.ts#L84) · [现有语音来源](../../src/sources/voice.ts#L89)

| 要判断的问题 | 处理方式 |
| --- | --- |
| **这一段是谁说的？** | N100 按时间分段，比较各段的声学特征，为同一个声音分配会话内一致的临时标签，例如「说话人 A」和「说话人 B」。同一人过几轮再开口也应沿用原标签。多人同时说话且无法清楚分辨时标为重叠或未知。 |
| **这句话是对谁说的？** | 参考点名、当前说话人和 Agent 上一轮追问。甲问乙时保持安静，乙喊 CoNest 时接话，乙回答 Agent 的追问时可继续该轮。第三人插话作为独立发言判断。对是否面向 Agent 拿不准时保持安静。明确叫了 Agent 但内容听不清时，请对方简短重复。寻址沿用群聊的原则，语音判断独立于现有 Eval 模型配置。 [共享寻址逻辑](../../src/ingress/group-address.ts#L44) |
| **这项请求归谁？** | 设备配对校验音频来源，临时说话人标签描述这次对话中的声音。发言者有独立核验过的身份时使用成员权限，否则可用独立访客身份提交开放范围内的任务。若以后需要用姓名识别常用成员，可另评估本人授权的声纹匹配，将匹配结果用于称呼和对话上下文。 [现有设备归属检查](../../src/app/devices/registry.ts#L469) · [现有个人提交](../../src/sources/voice.ts#L219) |

GPT-Live 的输入转写事件提供文字和时间区间。多个现场说话人的标签由独立的分析流程产生，N100 按音频时间对齐标签、文本和 Live 委托。说话人区分回答谁在哪一段说话。多个人声音已经混进同一条单声道音轨时，提取各自清晰语音还需要音频分离，效果须用当前终端实测。首版先验收轮流发言的区分和重叠时的保守处理。 [Live 转写事件](https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas) · [说话人分段接口示例](https://developers.openai.com/api/docs/guides/speech-to-text#speaker-diarization) · [终端单声道采集](../../voice-terminal/app/src/main/java/com/conest/voiceterminal/VoiceService.java#L467)

## 陌生人账户与默认权限

**启用并配好语音来源后，默认开放对话、陌生人发单和多人现场发单。** 这里的群聊发单指多人同处一地时可以向 Agent 交代任务。CoNest 确认委托面向自己且能归到一个发言者后，再送入工单流程。旁人互相聊天时保持安静，明确叫了 CoNest 但委托内容不清时先澄清。飞书和 QQ 的群策略继续使用各自来源配置。 [共享寻址逻辑](../../src/ingress/group-address.ts#L44) · [现有飞书群策略](architecture.md#群聊主动补答与接单)

未注册的人可以直接和 Agent 交流，只聊天时使用会话内的说话人标签。首次明确委托开放范围内的任务时，N100 为该说话人创建一个独立访客账户，同一段会话内可沿用，换人或重开会话时重新识别。访客可委托整理自己提供的内容、起草材料、查公开信息等任务，并跟进自己的单。要查询成员的工单、日程或使用成员授权的设备时，通过本人已登录的个人入口确认。 [现有成员权限](../../src/app/members.ts#L109) · [现有个人入口](../../src/app/portal.ts#L234)

受理后终端可提供仅限本单的取件码或二维码，访客凭它领取结果并回应追问，取件可以在任务运行期间办理。共享终端播报简短状态，结果交给持有本单凭据的人。访客账户的工单归属随受理记录保存，退出语音和关闭来源后，已受理工单继续执行。 [现有一次性凭据模式](../../src/app/portal.ts#L80) · [访客实现分工](gpt-live-implementation-plan.md#访客账户与默认权限)

## 首版接入与验收

1. **用一台终端验证现场多人输入。** N100 在启用收音时增量分析发言，临时缓存最近的音频和说话人标签。首版以明确呼叫 CoNest 和对 Agent 追问的同说话人续答作为接话依据。判定本轮面向 Agent 后，按需连接 `/v1/live/sessions`，携带公开人格并流式转发该轮的 16 kHz PCM。环境中其它发言在 N100 侧处理。 [Live WebSocket 音频格式](https://developers.openai.com/api/docs/guides/voice-websockets?api=live#choose-the-audio-format)
2. **把委托与实际发言对齐。** `session.delegation.created` 提供委托 ID 和时间偏移。N100 对照转写和说话人记录确定对应发言。开放范围内的请求以访客或已核验成员身份提交，涉及成员私有资源时先通过个人入口确认。重试沿用原请求 ID。终端可播简短回执，详细追问和结果由个人入口或访客取件凭据交付。语音会话关闭后，已受理的工单继续执行。 [委托与转写](https://developers.openai.com/api/docs/guides/live-delegation#keep-the-conversation-context-in-your-application) · [个人请求提交](../../src/app/portal.ts#L238)
3. **测说话人归属和误接话。** 回放交替发言、多人重叠、他人插话、背景电视、终端自己的播报声等样本。核对同一人的标记是否稳定、Agent 是否误把旁人的话当请求、多人重叠时是否能保持不确定状态，以及首次回应的延迟。并行采样 N100 的资源占用和后台工单进度。Android 当前在播报及回声尾段暂停上传麦克风，首版沿用触控打断，真机验证回声消除后再开放边播边听。 [Android 播放与麦克风门控](../../voice-terminal/app/src/main/java/com/conest/voiceterminal/VoiceSessionController.java#L564)

## 交互延迟与任务回执

语音来源和适配器都在 N100 的同一个 Runtime 内，模块间直接交接音频。现有分段流程通常在默认 700 毫秒静音后才开始转写，再交给 Router 处理并合成回复。明确叫 CoNest 时，语音来源在讲话中建立会话并上送本轮 16 kHz PCM，随后逐段播放 Live 的回复。现场问答直接由 Live 处理，私有查询和任务委托进入既有 Router。工单等待期间，Agent 可以继续接话。 [现有分段逻辑](../../src/sources/voice.ts#L28) · [Live 音频协议](https://developers.openai.com/api/docs/guides/voice-websockets?api=live#choose-the-audio-format) · [Live 委托与对话](https://developers.openai.com/api/docs/guides/live)

| 用户感受到的时间 | 设计与验收口径 |
| --- | --- |
| 按下或唤起到有反馈 | 终端当场显示「正在连接」或「正在听」，触控打断时当场清理播放。可以先把 100 毫秒内出现本地指示作为试点目标。 [终端打断逻辑](../../voice-terminal/app/src/main/java/com/conest/voiceterminal/VoiceSessionController.java#L580) |
| 说完到听见回复 | 热会话沿同一连接收发短 PCM 帧，按本轮寻址结果逐段播放。冷会话多出云端握手和 `session.started` 等待。确定面向 Agent 后并行建连和暂存句首，在活跃对话期间复用同一连接。以终端实际出声计时，分别记录首段可听反馈和首句有用回答。 [Live 建连与音频](https://developers.openai.com/api/docs/guides/voice-websockets?api=live) · [OpenAI 语音评估口径](https://developers.openai.com/cookbook/examples/audio/voice_agent_evaluation#metrics) |
| 委托到接单或完成 | 请求写入宿主后立即显示「已收到」。Router 做出决定且工单已持久化后显示「已接单」和实际队列状态。任务在共享 worker 中继续，终端仍可对话。通过 outbox 和个人空间交付结果，语音播报交给会话自己的有界队列。 [现有接收反馈](../../src/sources/voice.ts#L236) · [回执投递](../../src/app/outbox.ts#L23) |

首音受到说话人分析、寻址、会话启动、网络、模型接话时机和终端播放缓冲影响。明确点名后先反馈聆听状态，当前发言的分析与流式处理并行。旁人插话或声音重叠时，等本轮归属清楚再放行，避免串话和误接单。Android 当前在播报及 240 毫秒回声尾段抑制麦克风上传，首版优先用视觉状态和触控打断。 [共享寻址](../../src/ingress/group-address.ts#L44) · [终端回声门控](../../voice-terminal/app/src/main/java/com/conest/voiceterminal/VoiceSessionController.java#L565) · [应用控制播放](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live#control-playback-when-needed)

N100 真机采样时，用带说话人与寻址标注的语音回放确定用户末字，在终端侧测量从唤起到界面反馈、从末字到扬声器实际出声。在 N100 侧记录说话人分析、寻址、上游建连、收到首段音频、请求入库、工单受理和 worker 完成的各段耗时。按冷启动、热会话、多人交谈和 worker 忙碌分场景报告 P50、P95、误接话与漏接话次数。具体延迟待真机与真实 Live 会话测量。 [现有分位数指标](../../src/app/performance-types.ts#L1) · [Live 评估建议](https://developers.openai.com/cookbook/examples/audio/voice_agent_evaluation#metrics)

## 共享 Agent 人格

在 CoNest 现有的版本化提示词配置里新增共享人格段。平台管理员从 Agent 的沟通配置中整理名称、角色、称呼、语言习惯、表达风格和对话礼仪。成员 Router 在组装系统提示时读取这份资料，N100 在 `session.start` 时把同一版本放进 GPT-Live 的 `session.instructions`，另选适合的音色。会话建立时一次注入，后续语音轮次复用。人格变更在下一次会话启动时生效。 [CoNest 提示词版本](../../src/app/prompts.ts#L131) · [Router 提示词组装](../../src/app/sessions.ts#L310) · [Live 人格提示](https://developers.openai.com/api/docs/guides/live-prompting#personality) · [Live 会话配置](https://developers.openai.com/api/docs/guides/live-conversations#configuration-fields)

Agent 在多人现场使用自己的统一名称和公开人格资料。个人会话可加上该成员授权的称呼或语言偏好。执行流程、技能和访问权限留在 CoNest，Live 接收经选定的对话和简短的委托说明。同一人格版本可用文本闲聊、现场语音和任务回执做对照，查看名称、语气和承诺的口径是否一致。 [GPT-Live 迁移中的提示分工](https://developers.openai.com/api/docs/guides/live-migration#split-conversation-and-backend-instructions)

## 时序图

甲和乙在同一个物理空间里说话。N100 先区分各段发言，再判断当前的话是否面向 CoNest。图中的乙可直接以访客身份发工单，凭本单的取件凭据领结果。涉及成员的私有资源时，发起者通过自己的个人入口确认。

```mermaid
sequenceDiagram
    actor A as 发言者甲
    actor B as 发言者乙
    participant T as 共享语音终端
    participant N as N100 语音来源
    participant L as GPT-Live（CoNest Agent 的声音）
    participant R as CoNest 工单核心

    A->>B: 当面问乙一个问题
    B->>A: 当面回复甲
    T->>N: 从同一麦克风送来两人的语音
    N->>N: 标记说话人 A 和 B，判定两人在互相交流
    Note over T,N: 旁人交谈在本地判断，Agent 保持安静

    B->>T: 点名 CoNest 并提出请求
    T->>N: 发送当前发言的 PCM
    N->>N: 对齐本轮说话人和寻址
    alt 明确面向 Agent 且发言可辨
        N-->>T: 显示正在听
        opt 尚无活跃 Live 会话
            N->>L: session.start 携带公开的 Agent 人格
            L-->>N: session.started
        end
        N->>L: 流式转发本轮发言
        alt 普通问答
            L-->>N: Agent 的流式回复音频
            N-->>T: 播放现场可听的回答
        else 委托工作
            L-->>N: 转写片段和委托事件
            alt 未注册且在访客权限内
                N->>N: 绑定该说话人的访客身份
                N->>R: 以访客身份提交这条请求
            else 涉及成员权限
                N-->>T: 提示从个人入口确认
                B->>N: 以本人登录会话确认这条请求
                N->>R: 以已验证成员身份提交给私有 Router
            end
            R-->>N: 请求已写入
            N-->>T: 反馈已收到
            opt 工单受理
                R-->>N: 工单已入队
                N-->>T: 反馈已接单
                opt 访客工单
                    N-->>T: 提供仅限本单的取件凭据
                end
                R->>R: 共享 worker 执行并保存报告或追问
                R-->>B: 通过访客取件或个人空间交付结果
            end
        end
    else 已明确呼叫但声音重叠
        N-->>T: 请发起者再说一遍
    else 这句话仍是对旁人说
        Note over T,N: 继续区分发言，保持安静
    end
    opt 结束活跃对话或关闭语音来源
        N->>L: session.close
        N-->>T: 停止播报并清理旧音频
        Note over T,R: 已入队工单继续执行
    end
```

## 成本与验收

局域网设备可以保持在线，云端语音会话按与 Agent 的实际交互开启、空闲关闭。`gpt-live-1.1` 按活跃时长计费，每分钟 0.05 美元，含保持推理的静音和等待时间。WebRTC 暂停推理时为每分钟 0.02 美元，后台模型用量另算。按每天总计 10 分钟活跃 Live 会话、每月 30 天算，语音约 15 美元。 [Live 定价](https://developers.openai.com/api/docs/pricing#live-session-duration) · [语音会话计费](https://developers.openai.com/api/docs/guides/voice-latency-cost?api=live#voice-session-costs)

部署前核对 OpenAI API 支持地区和项目的 Live 并发配额。中国大陆目前在官方 API 支持范围之外。语音并发按项目额度和真机测量核算，CoNest 的约 100 张未完成工单按排队容量核算。 [API 支持地区](https://developers.openai.com/api/docs/supported-countries) · [Live 模型配额](https://developers.openai.com/api/docs/models/gpt-live-1.1#rate-limits)

本次在 Node `v24.22.3` 下运行 `pnpm test:offline`，7 个文件共 163 项通过，耗时 6.22 秒，覆盖模拟 mDNS 发现、配对、合成 PCM 与模拟语音提供方、工单队列恢复及租户隔离。GPT-Live 的真实调用、N100 语音延迟、回声消除和实际费用待现场验证。 [局域网离线测试](../../tests/offline-lan-devices.spec.ts) · [个人工单离线测试](../../tests/offline-personal.spec.ts)
