# CoNest 现场多人语音与 GPT-Live

CoNest 在 N100 上把已配对的语音终端和 GPT-Live 组合成一个独立 `voice` 来源。终端采集和播放，N100 判断谁在说话、是否在叫 Agent。现场可以有多人轮流发言，终端显示本次连接内的临时说话人编号。明确交办工作时，语音来源把请求送入 CoNest 原有的 Router、评估模型和 worker 队列。 [设计评估](gpt-live-evaluation.md)

## 模块边界

| 部署位置 | 模块 | 职责 |
| --- | --- | --- |
| Android 终端 | 终端应用 | 复用 mDNS、配对、16 kHz 单声道 PCM 和 MCP。显示发言人、接单状态和取件二维码。触控可打断正在播放的回答。 |
| N100 | 局域网网关 | `/lan/ws` 在已认证的连接上分别处理 PCM、语音控制和设备 MCP。 |
| N100 | `voice` 来源与声学子进程 | 用 VAD 拆段，在单独的 sherpa-onnx 进程里转写、分段及比较说话人嵌入。每轮只有一段通过寻址的音频可进入云端。 |
| OpenAI | `gpt-live-1.1` | 用主 WebSocket 实时返回语音和字幕。需要后台处理时发出客户端委托。 |
| N100 | Engine、Store、Router、worker 与取件页 | 写入访客归属和 `Trigger`，沿用原有评估、工单、追问和 outbox。取件页提供本单的进度、追问和结果。 |

主 WebSocket 只携带经过本地筛选的语音片段。首版用 VAD 分段后的转写识别点名，接受同一说话人对 Agent 刚发出问题的回答。分段重叠或说话人不确定时不转发。听到明确点名但无法分辨时，终端提示重说。声学编号和嵌入只在一次终端连接期间保留。 [共享寻址](../../src/ingress/group-address.ts) · [声学适配](../../src/sources/voice/sherpa-worker.ts) · [GPT-Live WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=live)

## 在 N100 上启用

1. 使用已启用成员隔离的 CoNest Runtime。保持个人服务的可信 HTTPS 入口可从访客手机访问，反向代理转发 `/g/`、`/t/` 和 `/assets/portal.js` 到个人服务。部署方法见[个人服务配置](weixin-runtime.md)。
2. 在 N100 上用 `OPENAI_API_KEY_FILE` 指向私有密钥文件，用 `CONEST_VOICE_MODELS` 指向声学模型目录的绝对路径。裸机仍兼容直接提供 `OPENAI_API_KEY`。Docker 使用[可选的只读挂载](docker.md#可选的-gpt-live-语音部署)。
3. 在模型目录安装 `sherpa-onnx-node@2.0.4`，并将下表的文件放在目录根部。原生包架构与实际运行环境一致，例如 N100 的 Linux x64。
4. 在 CoNest 后台打开**局域网设备**，开启网关并配对终端。对选中的设备点击**用于现场多人语音**。**访客对话**和**现场群聊发单**初始均开启。高级控制台的语音来源设置可编辑唤起名称和音色。
5. 在**提示词 → 共享人格**保存公开名字、角色、语言和语气。文字 Router 和下一次启动的 Live 会话都读取这一版本。唤起名称在语音来源设置中维护，默认是 `CoNest` 和 `共栖`。

| 模型目录中的名称 | 上游文件 |
| --- | --- |
| `sense-voice.onnx` | [SenseVoice 中文及多语种 int8 发布包](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2) 中的 `model.int8.onnx` |
| `tokens.txt` | 同一个 SenseVoice 发布包中的 `tokens.txt` |
| `segmentation.onnx` | [Pyannote 3.0 分段发布包](https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2) 中的 `model.int8.onnx` |
| `speaker.onnx` | [3D-Speaker 16 kHz 嵌入模型](https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx) |

安装原生包的命令如下，`CONEST_VOICE_MODELS` 取实际模型目录。

```sh
mkdir -p "$CONEST_VOICE_MODELS"
npm install --prefix "$CONEST_VOICE_MODELS" --no-audit --no-fund sherpa-onnx-node@2.0.4
```

## 启停与工单归属

- **预先放置密钥和模型**只提供运行所需的文件。网关、语音来源和访客对话都开启，且管理员把已配对设备设为现场多人语音终端后，语音来源才读取密钥。终端连接后按需启动本地声学进程。通过寻址的发言才建立 OpenAI 会话。密钥或模型配置失败时，由语音来源报告故障。
- **关闭语音**撤下现有终端连接的收音回调，停麦、清空待播和取件显示，结束当前 Live 轮次并忽略迟到的分析结果。终端的 WebSocket 和 MCP 继续使用。重新开启后沿同一连接恢复收音。旧个人语音终端仍可使用个人模式。
- **关闭局域网网关**停止监听和广播，断开局域网设备连接。设备记录、配对令牌和服务端 ID 保留，重开后允许用原令牌重连。后台开关跨 Runtime 重启保留，首次启动沿用部署设置中的 `lanEnabled`。端口占用只影响局域网网关。
- **访客首次委托时建立归属**。同一连接中已区分的发言者分别拥有访客主体。每个工单的取件码单独发放，30 分钟内可兑换一次，兑换后的浏览器可访问该单 7 天。Android 在两分钟内展示最近的取件码。页面只返回该单内容，工单和取件凭据在关闭语音或重启后仍可用。
- **开放任务直接进入评估**。宿主校验当前终端和定向发言，再发放持久授权。访客 Router 和 worker 使用公开人格及内置提示词，worker 在 `guest-work/` 下处理本次材料和已配置的公开资料。成员任务、日程和设备权限继续由个人身份控制。涉及成员资源时，发言人在已登录的个人空间确认并提交。

## 当前时序与延迟

```mermaid
sequenceDiagram
    participant T as 共享语音终端
    participant N as N100 语音来源与本地分析
    participant L as GPT-Live
    participant E as CoNest Store 与评估 Router
    participant W as 共享工单 worker
    T->>N: 连续上传 16 kHz PCM
    N->>N: VAD 收尾，转写、区分说话人、判断点名
    alt 背景发言或归属不明
        Note over N,L: 音频留在本地，明确被叫且听不清时提示重说
    else 发言明确面向 Agent
        N-->>T: 说话人编号和思考状态
        N->>L: session.start 与共享人格版本
        L-->>N: session.started
        N->>L: 流式发送放行片段和收尾静音
        par 普通对话
            L-->>N: 字幕与音频分片
            N-->>T: 逐片播放
        and 明确工作委托
            L-->>N: client delegation
            N->>E: 原子写入访客归属和 Trigger
            N-->>T: 已收到与单次取件二维码
            E->>E: 原评估模型路由并创建工单
            E-->>T: 已接单（若原轮仍在）
            E->>W: 按现有队列派工
            W-->>E: 保存进度、追问和结果
        end
    end
```

首版先确认完整的本地片段，再建 Live 会话并按采样速率发送。首音包含 VAD 收尾、声学推理、云端握手和放行音频重放时间。每个放行发言使用独立 Live 会话，前一轮委托无法归给后一位发言者。同一发言者接续回答时只带上刚才的问答。后台**性能**页提供语音寻址、首包、收件和受理的 P50/P95。前三项以 N100 收到本轮最后一个有声帧为起点，受理以请求写入时间为起点。首包记录服务端发送时间，扬声器真正出声还包含终端缓冲。 [语音实现](../../src/sources/voice/ambient.ts) · [委托协议](https://developers.openai.com/api/docs/guides/live-delegation)

## 验收范围

`pnpm test:offline` 通过真实本地 `/lan/ws`、Runtime、SQLite 和访客 HTTP，使用预设声学结果和模拟 OpenAI WebSocket。覆盖明确点名、背景沉默、重叠状态、同一说话人接续、访客隔离、委托重放、热启停、端口冲突及工单重启恢复。现有 10 租户、100 工单的共享队列回归一并运行。 [LAN 与语音离线回归](../../tests/offline-lan-devices.spec.ts) · [工单容量回归](../../tests/offline-personal.spec.ts)

`pnpm test:voice:mock` 额外启动编译后的 CoNest 和固定版本 DSH，以模拟终端走真实 `/lan/ws`，通过本机 WebSocket 和 SSE 提供合成模型响应。它使用临时 SQLite 和 HTTPS 取件服务，覆盖设备配对、PCM 双向传输、两位访客发单及重启后续接。这条用例可在开发机或 N100 的 Ubuntu WSL2 中执行，使用 Node 24、已安装的项目依赖和系统 `openssl`。先用 `npm ci --prefix containers/dsh --ignore-scripts` 安装固定 DSH CLI，已有 CLI 时可将 `CONEST_MOCK_DSH_BIN` 指向其 `lib/bin.js`。 [端到端脚本](../../scripts/mock-voice-runtime.mjs)

真机验收需在 N100 和实际声场测量误接话、漏接话、首音、首句有用回答及 CPU 和内存占用。重点验证三人轮流发言、近距离重叠、电视背景和扬声器回声。流式关键词唤起、现场说话人模型参数和更低延迟的音频转发留待这组数据决定。
