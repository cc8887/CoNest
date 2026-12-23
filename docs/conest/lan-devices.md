# CoNest 局域网设备发现、MCP 工具桥接与语音终端架构

本文档记录 CoNest 局域网设备子系统的解耦分层设计、已落地的代码模块边界、安全约束及网络前提。术语遵循根目录 [CONTEXT.md](../../CONTEXT.md)（**一位成员就是一个独立租户**）。

松果CAM 采用端侧全双工 O5 Harness + CoNest MCP 桥接及通用视觉事件入口集成，参见[O5 Harness 与 CoNest 集成说明](pineacam-o5-harness.md)及 [ADR 0002](../adr/0002-interaction-surface-and-identity.md)。

---

## 1. 模块解耦分层

为避免把 mDNS 发现和设备鉴权耦合进单一语音功能，局域网能力拆分为五层正交模块，使一台家庭局域网设备既能作为**交互入口（Surface）**、也能作为**智能体可调用的 MCP 工具（Agent Tool）**，或同时兼具两者：

| 模块路径 | 职责边界 |
| --- | --- |
| [`src/infra/lan-discovery.ts`](../../src/infra/lan-discovery.ts) | **纯网络发现底座（mDNS / DNS-SD）**：封装 `bonjour-service`，提供对称的 `publish()`（对外广播 `_conest._tcp.local.`）和 `watch()`（对内扫描 `_mcp._tcp`、`_home-assistant._tcp`、`_conest-device._tcp`），并在离线测试中可替换为零套接字的 `MemoryLanDiscovery` |
| [`src/app/devices/registry.ts`](../../src/app/devices/registry.ts) | **通用设备注册与多租户权限中心**：在现有 SQLite `Store`（`KV.devices.*`）中统一管理设备档案、5 分钟有效的 6 位配对码、SHA-256 令牌摘要、OpenClaw 式能力快照审批（`approvedTools` / `pendingTools`）、DHCP IP 漂移自动刷新与宿主级权限校验 |
| [`src/app/devices/ws-gateway.ts`](../../src/app/devices/ws-gateway.ts) & [`http-mcp-driver.ts`](../../src/app/devices/http-mcp-driver.ts) | **双模设备连接与 MCP 协议驱动**：独立于 `:3088` DSH 管理端的 `/lan/ws` 网关（多路复用配对握手、Bearer 认证、端侧 MCP JSON-RPC 2.0 `tools/list` / `tools/call` 与二进制 PCM 音频流），以及面向外部智能家居中枢（如 Home Assistant `mcp_server`）的 Streamable HTTP MCP 客户端 |
| [`src/app/tools/devices.ts`](../../src/app/tools/devices.ts) | **智能体工具桥接**：向成员私有前台（Router）与工单执行器（Worker）注入固定低开销的 `lan_device_list` 与 `lan_device_call` 两个网关工具，由宿主根据当前会话所属成员动态解析可见设备与可控能力 |
| [`src/sources/voice.ts`](../../src/sources/voice.ts) & [`voice-terminal/`](../../voice-terminal) | **全双工语音终端与 Android 客户端（v0.9）**：消费具备 `voice` 能力的配对终端会话，按 `SurfaceIdentityResolver` 统一区分个人专属（`member`）与共享房间（`public`）身份并运行全双工语音快回复；Android 客户端内置 `NsdManager` 自动发现、`PinnedTls` 自签证书指纹固定校验、大号像素 6 位配对码展示、播放回声门控、多轮自动恢复聆听、无音频字幕本机 `TextToSpeech` 回退与 5 项端侧 MCP 工具（含主动播报 `self.audio.speak`） |
| [`src/ingress/device-events.ts`](../../src/ingress/device-events.ts) & [`src/app/devices/event-ingress.ts`](../../src/app/devices/event-ingress.ts) | **通用设备/视觉事件层（独立于 HCI 语音/文字快回复）**：支持配对的 `vision` / `pineacam` 设备通过 `POST /lan/events` 与 `POST /lan/events/:eventType` 上报任意生活/照护事件（如 `water_prep`、`baby_food_prep`、`formula_prep` 等），自动拼装同类型与同分类当日时间线并提交 CoNest 诊断汇总 |

---

## 2. 发现与配对协议

### 2.1 mDNS 广播约定

`lanEnabled` 决定首次启动时是否启用网关，默认关闭。后台「局域网设备」可以在线启停网关并保存选择。网关开启时，`LanGatewayServer` 发布 `_conest._tcp.local.`。

同一个后台页面可单独启停语音，以及为配对终端开启现场多人模式。多人语音、访客取件和 N100 部署见 [现场多人语音与 GPT-Live](gpt-live-implementation-plan.md)。

- **TXT 元数据**（仅包含公开非敏感路由参数，严禁放入凭证或成员标识）：
  - `v=1`：协议版本
  - `sid=<serverId>`：持久化于 SQLite 的服务端稳定实例标识，供客户端在路由器重启 / DHCP 变更 IP 后静默找回同一台服务端
  - `path=/lan/ws`：WebSocket 接入路径
  - `tls=0|1`：是否启用 `wss://`
  - `fp=<sha256-prefix>`：启用 TLS 时的证书 DER SHA-256 指纹摘要

与此同时，`DeviceRegistry` 通过 `LanDiscovery.watch()` 监听局域网内的 `_mcp._tcp`、`_home-assistant._tcp` 与 `_conest-device._tcp` 服务。已按 `mdnsKey` 纳管的外部智能家居中枢发生 DHCP IP 或端口变更时，注册中心自动更新其最新目标地址。

### 2.2 6 位配对码与多租户权限边界

1. **配对期间零音频采集上传**：未持有有效令牌的终端连入 `/lan/ws` 后收到 `{"type":"hello","authRequired":true}`，进入「待配对」状态并发起 `pair_request`（携带所支持的 `surfaces` 与初始 MCP `tools` 描述），服务端分配 5 分钟有效的 6 位数字配对码（含频率限制）。配对完成前客户端不发送任何麦克风 PCM 帧。
2. **成员认领与管理员纳管**：
   - **个人专属设备（`scope: 'private'`）**：成员登录个人网页 `/t/<memberId>/` → `渠道连接` 输入 6 位配对码认领。数据库仅保存随机 Bearer Token 的 SHA-256 摘要，并记录该成员当前的凭据 `epoch`。仅该成员本人可将其用作语音入口，且仅该成员本人的前台/工单会话可调用其端侧 MCP 工具。
   - **家庭公共或共享设备（`scope: 'household'` / `'shared'`）**：平台管理员在管理后台 `局域网设备`（`/orchestrator/registration/devices`）通过配对码、mDNS 发现列表或 HTTP MCP URL 纳管，支持区分只读查询（`readOnly`）与动作控制权限。
3. **即时吊销**：当管理员停用某位成员（`epoch` 递增）或在网页解绑设备时，`DeviceRegistry.enforceActiveOwners()` 立即以 `4401` 状态码断开其在线 WebSocket 连接，旧令牌同步失效。

### 2.3 能力快照锁定（Capability Pinning）

借鉴 OpenClaw 的设备能力信任分离模型，防止局域网设备被篡改后通过修改 `tools/list` 描述进行提示词注入或权限提升：

- 宿主在接收 `tools/list` 时统一执行工具名校验、控制字符/双向覆盖符清洗、描述长度截断与 JSON Schema 白名单归一化；
- 首次认领时批准的工具快照存入 `approvedTools`；
- 设备后续重连若上报新增或修改的工具定义，变更部分仅存入 `pendingTools`，在成员或管理员于网页明确点击「批准工具变更」前，大模型无法看到或调用未批准工具。

---

## 3. 配置与网络前提

在 DSH profile 的 `dsh-superagent` 配置中可按需启用局域网网关（保持 `:3088` DSH 管理端严格仅监听 `127.0.0.1`）：

```yaml
lanEnabled: true
lanHost: "0.0.0.0"
lanPort: 18765
lanAdvertise: true
# 生产局域网建议配置 TLS 证书，使终端使用 wss:// 传输：
# lanTlsCertFile: "/data/certs/lan.crt"
# lanTlsKeyFile: "/data/certs/lan.key"
```

- **Linux Docker（`network_mode: host`）**：容器与宿主机共享物理网卡，非 root 用户可直接收发 `UDP 5353` mDNS 组播与 `:18765` WebSocket，需宿主机防火墙放行对应局域网端口。
- **Windows 11 + WSL2**：默认 NAT 模式会隔离局域网组播。需在 `%USERPROFILE%\.wslconfig` 配置 `networkingMode=mirrored` 并放行 Windows 防火墙局域网入站规则，手机和家电才能与 WSL2 内的 CoNest 互通 mDNS 与 WebSocket。
- **当前边界**：离线回归已通过 `MemoryLanNetwork`、真实本地 WebSocket 网关、模拟全双工语音上游、模拟 HTTP MCP 家电中枢与通用设备事件入口完成全链路验证；旧私有 `VAD → ASR → 文本 Router → TTS` 路径已移除（见 [ADR 0002](../adr/0002-interaction-surface-and-identity.md)）。N100 局域网多真机长时运行仍需现场接入与实测。

---

## 4. 后续演进与待落地技术需求（设计提案）

以下为当前已对齐但**尚未落地实现**的技术需求，落地前不得描述为现有能力：

### 4.1 手机 App（`voice-terminal`）复用松果端侧全双工 + CoNest MCP 桥接

- **目标**：让 Android / 后续 iOS 手机 App 与松果 CAM 共享同一套“端侧全双工语音快回复 + CoNest `/lan/mcp` 慢核桥接 + 统一前置身份”架构，解决现有 `/lan/ws` 播放期间依赖 240ms 回声门控、无法边播边说话自然打断的体验瓶颈。
- **服务端改动需求**：
  - 将 [HarnessMcpBridge](../../src/app/devices/harness-mcp.ts)（`/lan/mcp` 与 `/lan/tools/*`）的设备能力校验从仅限 `pineacam` 放宽为同时接受 `voice` 与 `pineacam` 终端（仍拒绝纯 `vision` 或未授权设备），使手机 App 与松果 CAM 无需区分硬件类型即可共用 MCP 桥接；
  - 复用 `SurfaceIdentityResolver` 的前置身份分级（个人空间配对的手机解析为 `member`，管理后台配对的共享平板/旧手机解析为 `public`），并保持共享物理终端的草稿确认安全护栏。
- **手机端改动需求**：
  - 保留 `voice-terminal` 现有的 `LanLocator`（mDNS `_conest._tcp.local.`）+ `PinnedTls` + 6 位配对码流程获取 CoNest `Bearer token`；
  - 语音快回复层改为直连全双工语音模型（如 OpenBMB O5 Realtime / GPT-Realtime），直接利用移动端系统级硬件回声消除（Android `AudioManager.MODE_IN_COMMUNICATION` + `AcousticEchoCanceler` / WebRTC AEC3，iOS `VoiceProcessingIO`）实现随时出声打断；
  - 任务升级时由全双工模型通过同一把 `Bearer token` 调用 CoNest `/lan/mcp`（草稿暂存或受权个人提交）；若手机端后续新增拍照/传感器事件采集，同样复用该 `Bearer token` 上报至通用 `POST /lan/events`。

### 4.2 局域网设备零配置发现与入网体验补齐（不引入重型底层协议）

- **mDNS TXT 路由字段补全**：在 `_conest._tcp.local.` 的公开 TXT 记录中补充 `mcp=/lan/mcp` 与 `events=/lan/events`（严禁包含凭证或成员标识），使端侧自动发现后一步获知全部接入端点。
- **松果 CAM 端自动配对引导**：补齐板端 mDNS 发现 `_conest._tcp.local.` → 连接 `/lan/ws` 申请 6 位配对码并在屏幕展示 → 接收 `paired` 自动持久化 `token` 与 `serverId`，彻底消除手工填 IP 与密钥。
- **带摄像头设备反向扫码配对（防 mDNS 丢包兜底）**：支持由个人空间（`private`）或管理后台（`household`）生成短时效二维码，包含局域网 URL、TLS 指纹 `fp` 与一次性配对令牌；CAM 或手机摄像头扫码即可一次完成服务发现、证书信任固定与个人/公共身份绑定，不受路由器组播隔离限制；无屏幕/无摄像头设备可补极轻量 UDP 局域网探索包兜底。
- **前端能力标签补全**：在个人空间与管理后台设备卡片上补充展示 `vision` 与 `pineacam` 能力标签。

### 4.3 第三方智能家电发现与双向事件桥接（借力 Home Assistant 生态）

- **边界原则**：不在 CoNest 核心中重造各厂商底层发现与控制协议（如米家 MiIO、Zigbee、BLE、Matter、ESPHome 原生协议），保持 N100 轻量化定位。
- **Home Assistant 双向桥接**：在已有的 `_home-assistant._tcp` mDNS 发现与 HA MCP 下行控制基础上，规划可选的 HA WebSocket 事件桥接，将用户勾选关注的 HA 传感器/家电状态变更（如恒温壶水温就绪、温湿度异常、门磁开关）转换为通用 `DeviceEventIngress` 事件，与松果 CAM 视觉事件汇入同一条个人空间时间线。
- **可选 HA MQTT Discovery 插件**：面向未部署完整 HA 但使用 Zigbee2MQTT / Tasmota / ESPHome 等开源硬件的家庭，后续可按插件方式支持订阅标准 `homeassistant/<component>/<id>/config` 发现主题，自动映射为 CoNest 可控设备与事件源。
