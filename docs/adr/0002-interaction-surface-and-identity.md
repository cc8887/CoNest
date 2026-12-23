# ADR 0002: 人机交互界面层（HCI Surface）与统一前置身份校验

- 状态：已采纳（2026-12-23）
- 关联代码：[src/ingress/identity.ts](../../src/ingress/identity.ts)、[src/ingress/surface.ts](../../src/ingress/surface.ts)、[src/app/surface-identity.ts](../../src/app/surface-identity.ts)、[src/sources/voice.ts](../../src/sources/voice.ts)、[src/app/devices/harness-mcp.ts](../../src/app/devices/harness-mcp.ts)

## 背景

随着 CoNest 从微信私聊、飞书群聊、QQ、个人网页扩展到松果 CAM 实时语音终端与视觉事件监控，入口层逐渐暴露出三个架构混杂问题：

1. **语音交互曾并存“慢拼接”与“全双工”两套机制**：旧的私有语音路径（`VAD → ASR → 文本 Router → TTS`）用文字快回复硬撑实时语音，延迟高、打断僵硬，与全双工语音模型（O5 Realtime / GPT-Live）理念冲突。
2. **被动视觉感知与人机对话界面耦合**：冲奶监控等环境感知属于“事件信源”，没有人机对话快回复诉求，不应与语音/文字交互界面混为一谈。
3. **身份校验规则分散在各 Source 中**：微信/个人页/QQ 各自查绑定，飞书群有独立群身份回退，LAN 语音设备又有另一套 `voiceSurfaceMember` 与 `VoiceGuests` 逻辑，缺少统一的“已绑定成员 vs 默认公共/群聊账号 vs 拒绝”模型。

## 决策

### 1. 抽象「人机交互界面层（HCI Interaction Surface）」，并按模态固化快回复引擎

CoNest 的对话入口统一为 **交互层（Fast Surface）↔ 权威慢核（Single Store + Engine + Worker）**：

| 交互模态 | 涵盖界面 | 快回复引擎 | 慢核与结果归宿 |
| --- | --- | --- | --- |
| `text` | 微信私聊、飞书群/私聊、QQ、个人空间网页 | **快速文本 LLM**（`eval.model` / `PrivateTurns` / 群快慢评） | 唯一 SQLite `Store` / `Engine` / Worker；结果回到原对话或个人空间 |
| `voice` | 松果 CAM（O5 Harness）、局域网全双工语音终端（GPT-Live） | **全双工语音模型**（`full_duplex_voice`，含端侧 AEC / 实时打断） | 语音仅在拿到 Core 回执后口头播报；长结果落盘到个人空间或取件页，不上喇叭 |

- **强制不变量**：[SurfaceRegistry](../../src/ingress/surface.ts) 要求 `text` 只能配 `llm`，`voice` 只能配 `full_duplex_voice`。
- **删除旧私有语音拼接路径**：彻底移除 `VoiceSurface` 中的 `VoiceSpeechProvider`（`transcribe` / `synthesize`）、`voiceChannel`、`liveDevices`、`submitUtterance`、`onUtteranceText` 与旧 TTS 流式回传。
- **剥离视觉感知**：视觉/设备感知管道明确位于 HCI `SurfaceRegistry` 之外，作为独立通用事件层按需触发 CoNest 工单。

### 2. 通用设备/视觉事件层（非冲奶专用）

为了承载松果 CAM 等硬件未来可能识别的任意生活与照护事件（如 `water_prep` 准备水、`baby_food_prep` 准备辅食、`formula_prep` 冲奶、用药、家居环境告警等），视觉事件入口统一抽象为 [device-events.ts](../../src/ingress/device-events.ts) + [event-ingress.ts](../../src/app/devices/event-ingress.ts)：

- **独立设备能力标识**：`DeviceSurface` 扩展为 `'voice' | 'vision' | 'pineacam'`，支持纯视觉传感器设备独立配对（同时向后兼容已有 `pineacam` 设备）。
- **统一事件入口与契约**：提供 `POST /lan/events` 与 `POST /lan/events/:eventType`，接受包含 `eventType`、`category`、`summary`、`payload`/`metrics`、`evidence` 的清洗后通用事件信封，无需为新事件类型新增服务端端点或单独工单表。
- **跨事件当日时间线**：自动按 `eventType` 与 `category`（如同属 `feeding` 的“准备水 → 冲奶 → 准备辅食”）拼装当日关联历史和事件间隔注入 Trigger，交由 CoNest 慢核做跨事件诊断与汇总，并在个人空间通过 `GET /t/<memberId>/api/events` 统一展示与过滤。
- **向后兼容**：既有冲奶专用端点 `/lan/events/formula` 与流式检测 `/lan/stream/formula` 保留为特化适配器，并将落盘记录自动镜像至通用 `deviceEvents` 时间线。

### 3. 统一前置身份校验模型（`SurfacePrincipal` + `IdentityFallbackPolicy`）

在任何快回复引擎或慢核升级执行前，宿主通过 [SurfaceIdentityResolver](../../src/app/surface-identity.ts) 将传输层凭据统一解析为三类主体：

1. **`member`（已验证个人租户主体）**
   - 验证方式：`account_binding`（微信 bot/owner、飞书 `conest-bind`、QQ 绑定、后续抖音等账号绑定）、`portal_session`（个人空间 Cookie）、`device_owner`（`private` 私有配对设备且 `ownerEpoch` 有效）、`delegated_confirmation`（共享设备草稿经个人空间二次确认）。
   - 能力：支持快回复、受限读取本人状态、直接建单/挂单/建日程（物理开放麦场景如 O5 CAM 可叠加 `requirePhysicalConfirmation` 保留草稿确认防旁人误触发）。
2. **`public`（默认公共账号 / 群聊共享主体）**
   - 触发条件：渠道策略为 `fallback_public` 且当前未选择或未绑定具体成员（例如客厅 `household`/`shared` 语音终端、未绑定成员的群聊对话、或终端显式启用 `preferPublic` 公共模式）。
   - 能力边界（安全红线）：
     - 允许无私有状态的快回复（全双工口语问答、群聊公开事实补答）；
     - **零私有数据直读、零私有租户直写**；
     - 升级慢任务时仅允许走有界公共通路：`staged_confirmation`（待成员确认草稿）、`guest_pickup`（一次性取件码与隔离 `guest-work` 目录）或 `group_observation`（群内观察认领窗）。
3. **`denied`（失败即关闭）**
   - 严格私有渠道（`require_member`：微信私聊、个人网页、QQ 私聊）在未绑定或停用时直接拒绝，绝不回落公共账号；
   - 任何设备禁用、成员停用（`epoch` 旋转）或 surface 不匹配立即拒绝。

## 后果与演进

- **语音层完全收敛**：私有配对的局域网语音终端与客厅共享语音终端统一运行全双工语音模型，只在前置身份解析与升级策略上分化（`member` 直达个人空间，`public` 走取件码或草稿确认）。
- **新增渠道成本大幅下降**：后续接入抖音、钉钉或新语音硬件时，只需声明 `SurfaceDescriptor` 并接入 `SurfaceIdentityResolver`，无需重复发明身份判定与公共回退逻辑。
- **后续可选演进**：
  - 若未来需要在共享物理终端上做“对话前动态认人”（如本地声纹识别、NFC/扫码临时切换身份、或端侧成员选择），只需在 `SurfaceIdentityResolver` 增加一种新的 `IdentityVerification` 来源，并在无法确认身份时继续默认回落 `public`，不改动慢核与隔离不变量。
  - 手机 App（`voice-terminal`）复用松果端侧全双工 + `/lan/mcp` 桥接、mDNS/扫码零配置入网以及 Home Assistant 双向事件桥接的待落地技术需求，统一记录于 [lan-devices.md](../conest/lan-devices.md#4-后续演进与待落地技术需求设计提案)。
