# 松果 CAM · O5 Harness 与 CoNest 集成说明

2026-12-22 · MaixCAM2 · `modelbest-suite 1.1.13`（`o5-harness-rs`）· [局域网设备架构](lan-devices.md) · [ADR 0002](../adr/0002-interaction-surface-and-identity.md)

## 1. 架构分工

- **板端前台（O5 Harness `1.1.13`）**：运行官方闭源 Rust 程序 `/maixapp/modelbest/current/apps/map_omni_cam2/o5-harness-rs`，使用板端原生硬件参考链路（`echoMode: "swref_axfixed"`、`outputVolume: 14`、`o5-hwref-capture` / `o5-axera-capture`）直连 MAP `minicpm-o5-realtime`（协议 v5）处理实时语音、视频、回声消除与打断。
- **CoNest 局域网 MCP 桥接（[harness-mcp.ts](../../src/app/devices/harness-mcp.ts)）**：暴露受限、按设备鉴权的 **Streamable HTTP MCP** 入口（`POST /lan/mcp`，兼容 `o5-harness-rs` 的 `protocolVersion: 2025-06-18` 与 `Mcp-Session-Id`）及直接 JSON 工具入口（`POST /lan/tools/<name>`），通过可插拔 [endpoints.ts](../../src/app/devices/endpoints.ts) 契约挂载至 [LanGatewayServer](../../src/app/devices/ws-gateway.ts)、[PortalServer](../../src/app/portal-http.ts) 及 [Runtime](../../src/app/runtime.ts)，同时提供独立 Wi-Fi 桥接脚本 [o5-harness-bridge.mjs](../../scripts/o5-harness-bridge.mjs)（`pnpm pineacam:harness`）。

## 2. 安全边界与开放工具

1. **严格设备鉴权**：所有 `/lan/mcp` 与 `/lan/tools/*` 请求必须携带已配对 `pineacam` 设备的 `Authorization: Bearer <token>`，经 [DeviceRegistry](../../src/app/devices/registry.ts) 核验 SHA-256 摘要、启用状态及私密设备拥有者 `epoch`；未认证、非 `pineacam` 设备、已停用或已撤权设备立即返回 `401`/`403`。
2. **默认仅开放三个窄范围前台工具**（模型中工具名为 `mcp_conest_<name>`）：
   - `stage_candidate`：暂存未确认候选条目，支持 `restock`（补货清单）、`prep_note`（备餐记录）、`reminder`（个人提醒）和 `task`（个人任务）四类，支持 `mode="replace"`（默认覆盖最新一条，用于换物/更正）和 `mode="append"`（追加多条，单设备上限 10 条，15 分钟过期，版本号单调递增），**绝不直接建单或宣称已保存**；
   - `cancel_candidate`：撤销未确认候选，支持 `scope="latest"`（默认）、`draft_id`（精确撤销某一条）或 `scope="all"`（清空本设备全部待确认候选），并递增版本号使旧确认自动失效；
   - `session_status`：仅返回本设备连接状态和当前公开待确认列表（`pendingCount`、`items[]` 与最新一条 `pending`），**不泄露任何成员 ID、成员名、个人工单或历史报告**。
3. **可选的家庭公共家电控制（默认关闭）**：仅在显式开启 `allowHouseholdDevices: true`（独立桥接传 `--allow-household-devices` 或 `CONEST_HARNESS_HOUSEHOLD=1`）时，额外暴露 `household_device_list` 与 `household_device_call`；宿主侧经 `DeviceRegistry.callableHouseholdTools()` / `callHouseholdTool()` 强制限定为 `status === 'active'`、`access.scope === 'household'`、非 `pineacam` 且 `readers` 未受限的设备及管理员已批准工具（`allowControlForAll: false` 或限定 `controllers` 时仅允许 `readOnly: true` 工具），绝不暴露或调用任何成员 `private` / `shared` 设备及 `pendingTools`。
4. **成员个人空间确认闭环与网页卡片**：
   - 认证成员在个人空间网页（[src/portal/index.tsx](../../src/portal/index.tsx) **我的任务**页签，每 1.5 s 轮询 `/t/<memberId>/api/harness/drafts`）可直接看到其有 `control` 权限的松果 CAM 上实时暂存的候选卡片，点击 **确认提交**（携带精确 `draftId + revision` 调用 `POST .../confirm`）原子写入个人工单（命名空间 `harness:<requestId>`，幂等去重；旧版本或跨租户请求一律返回 `409`），或点击 **忽略**（`POST .../dismiss` 携带 `{ draftId, revision }` 仅移除该条，不影响同设备其他待确认候选）。
   - 板端共享设备上 `foregroundMemory.enabled` 默认关闭。

## 3. 本机部署与验收记录

- **板端 OTA 升级与三入口对照**：通过 `python3 /maixapp/modelbest/boot.py apply` 从 `1.0.6` 升级至 `1.1.13`，桌面同时提供三个隔离入口便于真机横评：
  1. **MiniCPM-O Harness**（`/maixapp/apps/map_omni_cam2`，`1.1.13`）：**100% 纯原版 O5 Harness**（已移除 `/root/o5_config.json`，直接读取官方 `config.example.json`，零 CoNest 提示词/MCP 改动）；
  2. **CoNest O5**（`/maixapp/apps/conest_o5/`，`0.2.0`，源码见 [o5-entry](../../pineacam-client/o5-entry/)）：采用 **CoNest 自研 640×480 触屏 UI**（[o5_ui.py](../../pineacam-client/o5-entry/o5_ui.py) + [main.py](../../pineacam-client/o5-entry/main.py)，提供首页视频/语音双入口、音量调节、实景视频/呼吸声波球、实时口播字幕、硬件消回声 dB 仪表、右侧 CoNest 暂存候选区与一键撤销、待确认候选页、本机倒计时与一键切换原版 O5），底层在通话时以 `--headless --mode omni|audio` 拉起同一官方 `o5-harness-rs` 硬件 AEC 引擎，并通过 `device.cameraFeederPath`（[conest_cam_feeder.py](../../pineacam-client/o5-entry/conest_cam_feeder.py)）零冲突双路输出摄像头画面（管道直供 Rust + tmpfs `/dev/shm` 原子帧供自研 UI 渲染），闲置待机时麦与镜头完全关闭；配置（`/root/o5_conest_config.json`）与日志（`/var/lib/conest-cam/o5_conest.log`）均与原版隔离；
  3. **CoNest 对话**（`/maixapp/apps/conest/`，`0.7.2`）：自研独立客户端（走 `wss://<LAN_HOST>:18766/lan/ws`），并在 **更多工具** 页提供 **原版 O5 Harness** / **CoNest O5 结合版** 一键切换按钮（退出并释放资源后调用 `maix.app.switch_app`）。
- **板端结合版配置**：`/root/o5_conest_config.json`（权限 `0600`），保留官方 `audio.echoMode = "swref_axfixed"` 与 `outputVolume = 14`，保留板端共享 MAP 绑定（`foreground.apiKey` 留空；已通过用户实测原版 `1.1.13` `session.created` 验证可用），关闭跨会话记忆（`foregroundMemory.enabled: false`），更新 `foreground.taskPrompt` 引导 `replace`/`append`/`task` 与撤销查询，并在 `tools.custom.mcp` 挂载 `conest`（指向 `http://<LAN_HOST>:18767/lan/mcp`，凭据直接读取板端 `/var/lib/conest-cam/device.token`）。
- **电脑端双服务共存与回环复核台**：
  - `pnpm pineacam:wifi`：`wss://<LAN_HOST>:18766/lan/ws`（服务 **CoNest 对话 0.7.2**）
  - `pnpm pineacam:harness`：`http://<LAN_HOST>:18767/lan/mcp`（服务 **CoNest O5**，`v2` 协议），并在本机严格回环地址 `http://127.0.0.1:18768/` 提供实时候选复核台（可传 `--no-ui` 关闭；校验 `Host: 127.0.0.1:18768`、CSP 与 `X-Conest-Review: 1` 头，零令牌暴露，支持实时查看/移除待确认候选与查看脱敏 MCP 事件），状态日志写入 `~/.config/conest/pineacam-usb-demo/wifi/harness-status.jsonl`（不含凭据和对话正文）。
- **自动化回归与联调验证（v2）**：
  - `pnpm typecheck` 与 `pnpm build` 通过（含 `lib/portal.js` 个人空间页面打包）；
  - `pnpm test:offline` **9 个测试文件、222 项全通过（18.77 s）**，其中 [offline-harness-mcp.spec.ts](../../tests/offline-harness-mcp.spec.ts)（5 项）完整覆盖 `2025-06-18` MCP 全握手、直调 HTTP 工具、多候选 `append`/`replace`/`task`/10 条上限/`draft_id` 与 `scope="all"` 撤销、个人空间独立确认与定向忽略、越权/停用/撤权拒绝、可选 `household` 家电工具的权限/只读/待审批/私密设备隔离、SQLite 重启持久化与配置合并；`tests/store.spec.ts` KV 键集中声明检查通过；
  - `CoNest O5 0.2.0` 自研触屏 UI 与无屏引擎测试 [test_conest_o5.py](../../pineacam-client/o5-entry/test_conest_o5.py)（6 项）在 Windows（0.086 s）与松果 CAM 真机（0.875 s）均全通过，板端同步验证 `/maixapp/share/font/SourceHanSansCN-Regular.otf` 字体加载与实连 `<LAN_HOST>:18767` 桥接在线；
  - 真机实测从松果 CAM 通过 Wi-Fi 访问 `http://<LAN_HOST>:18767/lan/mcp`：无令牌返回 `401`，完成 `initialize`（`2025-06-18` + `Mcp-Session-Id` + `serverInfo.version = 0.2.0`）→ `notifications/initialized`（`202`）→ `tools/list`（3 项）→ `stage_candidate`（`restock` + `append task` 两条）→ `session_status`（`pendingCount = 2`）；本机同时核验 `http://127.0.0.1:18768/` 返回 `200`、错误 `Host` 返回 `403`、缺 `X-Conest-Review: 1` 返回 `403`、`/api/state` 实时显示两条来自 Wi-Fi 的候选且无凭据泄露，并经复核台清理归零。
- **待现场验收项**：实际在板端打开 **CoNest O5** 后，由模型在真实全双工语音对话中触发多候选 `mcp_conest_stage_candidate` / `cancel_candidate` / `session_status` 的实测命中率，以及完整 CoNest Runtime 启动后成员个人空间网页的一键确认入队体验。

## 4. 持续视频流冲奶监控信源（OpenBMB 三级漏斗 → CoNest 事件触发）

- **模块分工**：
  - [src/sources/formula.ts](../../src/sources/formula.ts)：三级漏斗检测器 `FormulaStreamSession` 与 OpenBMB MAP 视觉适配器 `createOpenBmbFormulaProvider`——L0 内存环形帧缓存（最多 100 s / 220 帧）+ 运动门控（静止时 0 Token）→ L1 `MiniCPM-V-4.7-1B` 单帧三元状态机（`tin_visible && (lid_open || scooping)`，双帧防抖 + 最短 3 s 有效时长过滤 + 25 s 开盖停顿容错 + 10 s 冷却期 + 前置 6 s 回溯）→ L2 `MiniCPM-V-4.7-35B-A3B` 动作区间加权采样（最多 48 帧，448px 清晰度）+ 每勺 `has_powder`/`poured` 证据校验 + `1.8 s` 勺次时间去重（NMS）+ `powder_lifts` 交叉核对；仅在低/中置信度或计数冲突时自动触发 **二轮复核审计**（高置信一致场景 0 额外开销）。
  - **记录口径**：默认按 **每勺 `30g`** 换算（`DEFAULT_GRAMS_PER_SCOOP = 30`，可配置），以本地时区时间（`YYYY-MM-DD HH:mm`）+ 奶粉克数（如 `90g`）封装为 CoNest 个人 `Trigger`。
  - [src/app/devices/formula-ingress.ts](../../src/app/devices/formula-ingress.ts)：同时接入持续推流 `POST /lan/stream/formula`（+ `/flush`）与 **CAM 自主事件上报 `POST /lan/events/formula`**，仅允许已配对且启用的 `pineacam` 设备写入；写入 CoNest `Trigger` 时自动汇总**本租户当日历史记录**（今日累计次数、总克数、距上次间隔）供 CoNest 做事件诊断汇总，并按设备所有权（`private` 拥有者或显式授权的 `household` 订阅成员）以幂等请求号 `formula:<eventId>` 走统一 `Store` / `Engine` / 成员私密路由与工单链路（浏览器普通 `/tasks` 禁止伪造 `formula:` 前缀）。
  - **个人空间「冲奶记录与诊断汇总」**：[portal-http.ts](../../src/app/portal-http.ts) 新增认证接口 `GET /t/<memberId>/api/formula/summary`，[src/portal/index.tsx](../../src/portal/index.tsx) 在成员个人空间自动展示今日冲奶次数、今日总克数与逐条 CoNest 诊断汇总结果（关联 `Store` 中对应工单状态与报告）。
  - [pineacam-client/formula_pusher.py](../../pineacam-client/formula_pusher.py)（已部署至板端 `/maixapp/apps/conest_o5/formula_pusher.py`）：支持持续 2 fps（448×336）推流至 `/lan/stream/formula` 及自主事件上报 `post_autonomous_event` 至 `/lan/events/formula`。
  - [scripts/formula-replay.mjs](../../scripts/formula-replay.mjs) 与 [scripts/formula-conest-e2e.mjs](../../scripts/formula-conest-e2e.mjs)：分别用于单视频回放与完整「OpenBMB 视觉感知 + CoNest Runtime + `MiniCPM5-15B-A2.5B` 路由/工单诊断汇总 + 个人空间与重启恢复」联合合并验收。
- **验证结果**：
  - 离线回归 [tests/offline-formula-source.spec.ts](../../tests/offline-formula-source.spec.ts)（4 项）纳入 `pnpm test:offline`（**10 个测试文件、226 项全通过，18.51 s**），覆盖持续流运动门控、`tin_visible` 过滤、闪烁拦截、动作加权采样、1.8 s NMS、按需二轮复核、CAM 自主上报 `/lan/events/formula`、同日累计上下文注入、个人空间 `/api/formula/summary` 诊断联动、SQLite 重启持久与跨租户隔离。
  - 真实视频 6 组正/负样本实测（实连 OpenBMB `1B` + `35B-A3B`）：**6/6 全通过、误检率 0/4（0%）**——原片 3 勺 → `90g`（12.95 s）、剪去第 3 勺 → `60g`（7.01 s）、4 组负样本均 0 误报。
  - **完整联合合并测试（[scripts/formula-conest-e2e.mjs](../../scripts/formula-conest-e2e.mjs)，36 s，全真模型零模拟）**：第 1 次 09:15 原片 3 勺经 `/lan/stream/formula` 感知 `90g`，第 2 次 12:20 实拍 2 勺由 CAM 自主感知 `60g` 主动上报 `/lan/events/formula`；均由真实 CoNest `Runtime` 驱动 `MiniCPM5-15B-A2.5B` 调用真实 `orchestrator_route` 建单、调用 `orchestrator_report` 输出含日期时间、本次克数、今日累计 `2 次 / 150g`、间隔 `185 分钟` 与高置信度诊断的正式报告；Alice 个人空间 `/api/formula/summary` 与 `/api/state` 完整可见，Bob 可见数为 `0`，重开同一 SQLite 后完整恢复。
