# CoNest 局域网设备发现、MCP 工具桥接与语音终端架构

本文档记录 CoNest 局域网设备子系统的解耦分层设计、已落地的代码模块边界、安全约束及网络前提。术语遵循根目录 [CONTEXT.md](../../CONTEXT.md)（**一位成员就是一个独立租户**）。

松果CAM 通过专用 TLS 网关支持按次授权的实时音视频对话，参见[安装、通话与验收记录](pineacam-live.md)、[分阶段开发方案](pineacam-implementation-plan.md)及[早期模型评估](pineacam-evaluation.md)。

---

## 1. 模块解耦分层

为避免把 mDNS 发现和设备鉴权耦合进单一语音功能，局域网能力拆分为五层正交模块，使一台家庭局域网设备既能作为**交互入口（Surface）**、也能作为**智能体可调用的 MCP 工具（Agent Tool）**，或同时兼具两者：

| 模块路径 | 职责边界 |
| --- | --- |
| [`src/infra/lan-discovery.ts`](../../src/infra/lan-discovery.ts) | **纯网络发现底座（mDNS / DNS-SD）**：封装 `bonjour-service`，提供对称的 `publish()`（对外广播 `_conest._tcp.local.`）和 `watch()`（对内扫描 `_mcp._tcp`、`_home-assistant._tcp`、`_conest-device._tcp`），并在离线测试中可替换为零套接字的 `MemoryLanDiscovery` |
| [`src/app/devices/registry.ts`](../../src/app/devices/registry.ts) | **通用设备注册与多租户权限中心**：在现有 SQLite `Store`（`KV.devices.*`）中统一管理设备档案、5 分钟有效的 6 位配对码、SHA-256 令牌摘要、OpenClaw 式能力快照审批（`approvedTools` / `pendingTools`）、DHCP IP 漂移自动刷新与宿主级权限校验 |
| [`src/app/devices/ws-gateway.ts`](../../src/app/devices/ws-gateway.ts) & [`http-mcp-driver.ts`](../../src/app/devices/http-mcp-driver.ts) | **双模设备连接与 MCP 协议驱动**：独立于 `:3088` DSH 管理端的 `/lan/ws` 网关（多路复用配对握手、Bearer 认证、端侧 MCP JSON-RPC 2.0 `tools/list` / `tools/call` 与二进制 PCM 音频流），以及面向外部智能家居中枢（如 Home Assistant `mcp_server`）的 Streamable HTTP MCP 客户端 |
| [`src/app/tools/devices.ts`](../../src/app/tools/devices.ts) | **智能体工具桥接**：向成员私有前台（Router）与工单执行器（Worker）注入固定低开销的 `lan_device_list` 与 `lan_device_call` 两个网关工具，由宿主根据当前会话所属成员动态解析可见设备与可控能力 |
| [`src/sources/voice.ts`](../../src/sources/voice.ts) & [`voice-terminal/`](../../voice-terminal) | **语音终端渠道与 Android 客户端（v0.8）**：消费具备 `voice` 能力的个人专属设备会话，将语音分段转写送入该成员私有路由与共享工单队列，并回传 `voice_state`、`tool_progress`、`subtitle` 与 16 kHz PCM 音频；Android 客户端内置 `NsdManager` 自动发现、`PinnedTls` 自签证书指纹固定校验、大号像素 6 位配对码展示、播放回声门控、多轮自动恢复聆听、无音频字幕本机 `TextToSpeech` 16 kHz PCM 回退与 5 项端侧 MCP 工具（含主动播报 `self.audio.speak`） |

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
- **当前边界**：离线回归已通过 `MemoryLanNetwork`、真实本地 WebSocket 网关、模拟 HTTP MCP 家电中枢与合成语音提供方完成全链路验证；真实云端/本地语音转写合成（`VoiceSpeechProvider` 生产模型绑定）及 N100 局域网多真机长时运行仍需现场接入与实测。
