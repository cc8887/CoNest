# CoNest 语音终端（v0.9）

原生 Android 客户端 + 本机 WebSocket 联调服务。全界面采用极简像素终端（Pixel Cyber-Terminal）视觉风格，由扫描线背景、量化像素轨道环（包裹 APK 内的 Dither Orb）、右上角极简 `[▪ 设置]` 按钮以及底部可展开/收起的像素终端对话区组成，仅聚焦实时语音对话交互：
- **核心专注态（默认收起）**：突出中央像素语音核心与科技感轨道脉冲动画，下方预留精简的 `> 终端对话` 舱位展示最新字幕或状态提示；
- **终端对话态（点击底部 `展开 ▲`）**：上方核心平滑收缩（无需重载 WebView），下方展开对话终端列表，按轮记录对话文本与语音时长信息（兼容可选的 `transcript` / `user_subtitle` 语音文本帧）。

轻触底部 `展开 ▲` / `收起 ▼` 即可平滑切换并记忆形态；轻触语音核心开启聆听，可在思考/回复阶段随时打断，也可在待配对阶段刷新 6 位配对码；长按语音核心暂停或恢复麦克风采集；轻触右上角 `[▪ 设置]` 打开连接设置，可启用「局域网自动发现 (mDNS `_conest._tcp`)」和「屏幕常亮」，也可在那里或通知栏结束会话。屏幕默认遵循系统的自动熄屏时间，不会开机自启，进程被系统终止后需手动重新开启聆听。

## CoNest 局域网自动发现、6 位配对码、多轮语音与端侧 MCP 工具

在 CoNest 后台将已配对的终端设为现场多人语音后，终端显示临时说话人编号。访客发单后点击「扫码取件」查看本单二维码。后台关闭语音时，终端暂停录音并清空语音播放队列，设备连接继续承载 MCP。 [N100 启用步骤](../docs/conest/gpt-live-implementation-plan.md)

当同一局域网内的 CoNest 服务端开启 `lanEnabled: true` 时，服务端会广播 `_conest._tcp.local.`（默认监听 `:18765/lan/ws`）：

1. **零配置发现与 `wss://` 指纹校验 (`LanLocator` + `PinnedTls`)**：客户端使用 Android 原生 `NsdManager` 在发起连接或断线重连时临时申请 3 秒 `MulticastLock`，自动发现局域网中的 CoNest 服务并在路由器 DHCP 换 IP 后按 `sid` 自动找回新地址。当服务端启用局域网自签 TLS（mDNS TXT `tls=1` 且携带 32 位证书 DER SHA-256 指纹前缀 `fp`）时，客户端按指纹固定校验服务端证书，无需在手机上手动安装自签根证书。
2. **6 位配对码高亮展示与配对前零上传**：首次连入未认证的 CoNest 网关时，终端进入「待配对」状态（配对完成前**绝不上传任何麦克风 PCM 音频**；兼容无握手的纯 PCM 旧版测试 Bridge 需经过 1.5s 静默探测窗口），并在首页中央高亮显示大号像素 6 位数字配对码（支持轻触语音球刷新）。成员登录自己的个人空间 `/t/<memberId>/` → `渠道连接` 输入该 6 位码后，终端自动保存设备专属 Bearer Token 并立即进入「聆听中」。若管理员停用成员或在网页解绑，服务端返回 `4401` 撤销凭证，终端自动清除旧令牌。
3. **多轮自动续接、播放回声门控与本机 TTS 回退 (`VoiceSessionController` + `LocalTtsSpeaker`)**：
   - 每轮回复播报完毕经历短暂「本轮结束」过渡后自动回到「聆听中」，语音球继续实时响应麦克风音量；
   - 终端扬声器播放回复（及结束后 240ms 室内混响尾音窗口）期间自动门控暂停上传麦克风帧，防止服务端 VAD 把助手自己的声音误识别为新一轮提问；轻触语音球打断则立即清空播放缓冲、发送 `interrupt` 并瞬间恢复聆听；
   - 当服务端仅下发文本 `subtitle` + `turn_complete`（未配置云端 TTS 二进制音频流）时，终端在保留屏幕字幕的同时自动调用 Android 系统 `TextToSpeech` 合成临时 WAV 并经 `WavPcmConverter` 重采样送入同一 16 kHz `AudioTrack` 队列（语音球同样随播报音量跳动、同样支持轻触打断，临时文件读完即删不落盘）。
4. **端侧 MCP 工具暴露 (`DeviceMcpResponder`)**：在同一条 WebSocket 上支持标准 `{"type":"mcp","payload":{"jsonrpc":"2.0",...}}`（`tools/list` 与 `tools/call`），向所属成员的 CoNest 智能体安全暴露 5 项本机能力：
   - `self.status.get`（只读状态查询）
   - `self.screen.show_notice`（在像素终端底部展示定时通知/提醒文本）
   - `self.screen.clear_notice`（清除屏幕通知）
   - `self.audio.set_muted`（远程静音或恢复麦克风）
   - `self.audio.speak`（远程触发终端主动语音播报并显示字幕，适用于定时任务提醒等场景）

## 熄屏聆听

在首页开启聆听后，可以自然熄屏或按电源键锁屏。会话由带通知的麦克风前台服务维持，结束会话时释放唤醒锁和网络资源。断线期间仍然收音，但仅在连通时发送音频。Wi-Fi 恢复后会自动重新连接。

长时间熄屏时，可从连接设置打开「电池优化设置」，找到 CoNest 语音终端并允许它忽略电池优化。这样 Android 进入 Doze 后，该应用仍可使用网络和部分唤醒锁。若华为系统仍会结束前台服务，可查看系统的「应用启动管理」并为 CoNest 允许后台活动。持续收音和传输会增加耗电，停用终端时请结束会话。

用 Wi-Fi 验证时，把客户端地址设为手机能访问的测试 Bridge 地址。锁屏后查看 Bridge 的每 5 秒音频统计，确认帧数持续更新且说话时 RMS 或峰值有响应。可临时断开并恢复 Wi-Fi，确认出现新的连接、格式消息和音频帧。USB 反向转发可以验证熄屏收音，Wi-Fi 验证需要使用实际的网络地址。

## 协议

客户端连接后先发送 JSON 文本：`{"type":"format","encoding":"pcm_s16le","rate":16000,"channels":1}`。之后发送 WebSocket 二进制消息，内容为 16 kHz、单声道、16 位小端 PCM，通常每包 640 字节（20 毫秒）。服务端发送同格式的二进制帧时客户端尝试播放。连接中断后每 3 秒重试；断开期间的音频不会缓存。客户端尝试启用系统回声消除和噪声抑制，实际支持情况以日志和听测为准。

测试服务只输出连接事件和每 5 秒的帧数、字节数、RMS、峰值，不保存音频，不执行识别，也不提供语音助手功能。

连接成功且麦克风就绪后，球体动画跟随麦克风音量。Bridge 可以发送 `{"type":"voice_state","state":"thinking"}` 表示已收完这一轮输入、正在等待回答，也可以发送 `connecting`、`listening`、`turn_complete` 或 `error`。手机播放回复时球体随播放音量变化。Bridge 可发送 `{"type":"tool_progress","text":"检索日程中…"}` 或 `{"type":"subtitle","text":"欢迎使用 CoNest。"}`，文案分别在思考和回复阶段显示。Realtime 测试 Bridge 会随回复音频发送字幕。打断会清空本机播放缓冲，并向 Bridge 发送 `{"type":"interrupt"}`，以结束本轮对话。只传 PCM 的 Bridge 仍可连接。

## USB 测试

1. 在 `bridge` 目录执行 `npm ci`：
   - 运行 `node conest-dev-bridge.js` 可完整模拟 CoNest `/lan/ws` 多轮协议（自动发放并在 3.5 秒后确认 6 位配对码、校验 Bearer Token、调用终端 `self.screen.show_notice` MCP 工具、多轮 VAD 分段回复与打断；加上 `--text-only` 参数可专门测试无服务端音频时的 Android 本机 TTS 回退）；
   - 运行 `node server.js` 则启动最简纯 PCM 统计服务（默认只监听 `127.0.0.1:18765`）。
2. 使用 Android SDK 的 `adb reverse tcp:18765 tcp:18765`。
3. 打开手机上的“CoNest 语音终端”，轻触右上角方形连接灯，确认地址为 `ws://127.0.0.1:18765`。轻触球体开启聆听，允许麦克风权限。
4. 在连接设置中选择“结束会话”，或在通知栏点击“停止”。移除转发可执行 `adb reverse --remove tcp:18765`。

USB 反向转发依赖 ADB 连接，拔掉数据线后无法工作。连接其他 Bridge 时，先确认网络可达和协议兼容，在界面中填入该服务地址；远程传输应使用 `wss://` 和可信服务端。该原型没有身份认证和端到端加密机制，不应把本机测试服务暴露到公共网络。

## OpenAI Realtime 单轮测试

先停止占用 18765 端口的本机测试 Bridge，保持 USB 反向转发和手机端采集运行。在 `bridge` 目录运行 `node realtime-test.js`；按提示在终端中输入 API 密钥并回车（输入不回显），或在启动前为该进程设置 `OPENAI_API_KEY`。不要将密钥写进代码或提交到版本库。

当出现 `READY_SPEAK` 时，对着手机说一句话并停顿。程序将 16 kHz 手机音频转换为 24 kHz PCM，发送给 `gpt-realtime-2.1`，然后将回复转换回 16 kHz 并发给手机播放。一次回复结束或超时后自动退出。音频和密钥不会由该脚本保存到磁盘；音频会发送至 OpenAI，使用 API 可能产生费用。测试仅验证单轮对话，不能证明持续对话、打断或远场表现。

如需恢复本机统计服务，再运行 `node server.js`。手机端前台服务不会随着 Realtime 测试退出而停止采集。可在连接设置中选择“结束会话”，或在通知栏点击“停止”。

## 构建与测试

需要 JDK 17、Android SDK 35、build-tools 35.0.0 和 Gradle 8.9。在此目录执行 `gradle testDebugUnitTest assembleDebug`，运行全部 JVM 协议/状态机/WAV 重采样/自签 TLS 指纹单测并产出 `app/build/outputs/apk/debug/app-debug.apk`。测试 APK 使用 Android 调试签名，不适合发布。

改动 Orb 网页后，在 `orb-web` 目录运行 `npm ci` 和 `npm run build`，再构建 APK。原版组件及其状态辅助代码来自 [VoiceOrbs 固定提交](https://github.com/amunozdev/voiceorbs/tree/8b2799917734f52c9293a489e08982ca5b0187e9)。终端将点阵颗粒设为 4px 并按会话状态切换赛博荧光色板。打包使用兼容的 Paper Shaders 0.0.77，第三方许可随 APK 一起打包。

终端界面统一使用 [Fusion Pixel 12px 等宽简体 2026.11.10](https://github.com/TakWolf/fusion-pixel-font/releases/tag/2026.11.10)，Android 最小宽度达到 600dp 时自动切换桌面大屏像素排版。字体许可位于 `app/src/main/assets/licenses`。
