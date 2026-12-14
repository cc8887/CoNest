# CoNest 共栖

**面向家庭与小组的自托管多租户 AI Agent 协同中枢 —— 基于 DeepSeek Harness 构建。**

[English](README.md) | 简体中文

[项目简介](#项目简介) · [核心能力](#核心能力) · [系统架构](#系统架构) · [快速开始](#快速开始) · [扩展与可选渠道](#扩展功能与可选接入) · [开发与验证](#开发与验证) · [路线图与边界](#路线图与当前边界) · [文档导航](#文档导航)

> [!NOTE]
> **预发布开发中（`v0.2.0-alpha.2`）**：CoNest（共栖）是基于 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 研究原型 [`dsh-superagent`](https://github.com/deepseek-ai/dsh-superagent-prototype) 的独立分支。当前已实现并本地验证网页成员注册、微信扫码自动绑定、独立个人空间、私有路由 Session、宿主强制工单权限隔离、共享队列与成员定时任务；家庭共享记忆与跨成员协作仍在开发中。本项目**并非** DeepSeek 或腾讯的官方产品。

---

## 项目简介

CoNest 面向约 10 人的家庭或小组自托管场景（支持多达 100 个未完成任务排队，搭配云端模型推理），目标运行在 Intel N100（Ubuntu WSL2 或 Linux Docker）等轻量主机上。

CoNest 围绕三项核心原则构建（术语定义见 [CONTEXT.md](CONTEXT.md)）：

- **一位成员就是一个独立租户**：每位成员都是自然人，拥有各自独立的租户空间（渠道绑定、私有路由 Session、工单与定时任务），不在租户内再划分家庭管理员，由平台管理员统一管理成员生命周期。
- **提示词不能代替隔离**：提示词不承担安全边界。宿主 `Members` 模块在每次上下文读取、工具调用和结果回传时直接校验固定身份、允许名单与工单归属。
- **单一状态机，共享执行资源**：以 `dsh-superagent` 作为唯一的 `Ticket`、`Attention`、`Report` 与 `Outbox` SQLite 状态机，为每位成员分配私有对话前台（`hy4-flash`），并共享后台 worker 执行队列（默认单 `hy4` worker）。

---

## 核心能力

- **宿主级多租户隔离** — 每位成员拥有固定绑定的身份、私有路由 Session 和宿主强制校验的工单访问边界。无论模型输出什么，跨租户读取、追加、停止或上报都会在运行时被拒绝。
- **零命令行网页注册与微信扫码绑定** — 平台管理员在 **CoNest 后台 → 成员与微信**（`127.0.0.1:3088`）创建成员后，系统自动生成微信绑定二维码与一次性个人访问链接（24 小时有效，登录后通过 `HttpOnly` / `SameSite=Strict` Cookie 维持 30 天会话）。扫码确认后原子保存凭证并更新允许名单，无需手改配置或重启。
- **独立个人空间** — 每位成员拥有专属个人网页 `/t/<memberId>/`（默认监听 `127.0.0.1:3089`，支持 HTTPS 反向代理或局域网 TLS 直连），可提交任务、查看结果、回复追问、停止/重试工单以及管理渠道绑定。
- **微信私聊前台 + 共享后台队列** — 每位成员在微信文本私聊中拥有持续上下文的私有前台会话（默认 `hy4-flash`），闲聊与简单问答直接回复；明确委托任务时交由共享后台 worker（默认单 `hy4` worker）执行，后台运行期间仍可在同一私聊继续对话。
- **个人定时任务与持久化跟进授权** — 支持在微信私聊与个人网页中通过自然语言创建与管理个人定时任务，并提供可配置的持久化主动跟进授权接口（`requireFollowUpApproval`）。
- **隐私友好的性能观测面板** — 管理后台按会话角色和模型统计近 24 小时 / 7 天的样本数、P50/P95 延迟及失败率（覆盖问答响应、首 Token、推理输出、模型重试、排队等待与渠道投递），且不存储聊天正文、提示词或成员标识。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Surfaces["主入口与可选扩展"]
    WX["微信文本私聊<br/>（固定绑定 Owner）"]
    WEB["个人网页空间<br/>(:3089 /t/memberId/)"]
    ADM["CoNest 后台与 DSH<br/>(:3088 仅回环)"]
    EXT["可选扩展渠道<br/>(飞书 · QQ · GitHub)"]
  end

  subgraph Host["CoNest 宿主隔离边界"]
    MEM["Members 模块<br/>身份绑定 · 允许名单 · 权限校验"]
    RTR["成员私有前台路由<br/>（默认：hy4-flash）"]
  end

  subgraph Core["DSH SuperAgent 核心（SQLite）"]
    ENG["Engine · Ticket · Attention · Outbox"]
    WRK["共享 Worker 队列<br/>（默认：1x hy4 worker）"]
  end

  WX --> MEM
  WEB --> MEM
  EXT -. "按需启用" .-> MEM
  ADM -. "注册与管理" .-> MEM
  MEM --> RTR
  RTR -- "直接回复" --> ENG
  RTR -- "委托工单" --> ENG
  ENG --> WRK
  WRK -- "报告 / 追问" --> ENG
  ENG -- "按权限回传" --> Surfaces
```

> 为保持与 DeepSeek Harness 插件加载机制的兼容，本仓库刻意保留上游包名 `dsh-superagent`、插件 ID 以及 [`cordis.patch.yml`](cordis.patch.yml)。

### 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/core/` | 上游 `Ticket`、`Engine`、`Attention`、`Report` 与 `Outbox` 核心状态机 |
| `src/app/` | CoNest 宿主扩展：`members.ts`、`portal.ts`、`portal-http.ts`、`schedules.ts`、`performance.ts`、`follow-up-authorization.ts` |
| `src/portal/` | 成员个人空间前端界面 |
| `src/sources/` | 主渠道（`weixin.ts`、`personal.ts`）及可选扩展渠道（`feishu.ts`、`octop-transport.ts`、`github.ts`）`Source` 适配器 |
| `src/m0/` | 独立连通性探针 CLI（`pnpm m0`），不创建工单 |
| `src/family/` | 尚未接入运行时的家庭共享记忆与跨成员授权领域骨架 |
| `sidecars/` | 可选外部桥接进程（如用于 QQ 机器人接入的 `octop-qq`） |
| `docs/conest/` | CoNest 架构决策、部署指南、扩展说明与发布验收记录 |

---

## 快速开始

### 方式一：Docker 部署（推荐，适用于 Linux / N100）

预构建的 `linux/amd64` 镜像已内置 Node.js、固定版本 DSH 与已构建的 CoNest，宿主机无需安装 Node.js 或 pnpm。

1. 从 [Releases](https://github.com/cc8887/CoNest/releases/tag/v0.2.0-alpha.2) 下载镜像归档、Compose 与校验文件（或本地 `docker build`），校验并导入镜像：

   ```bash
   sha256sum --check SHA256SUMS
   docker load --input conest-0.2.0-alpha.2-linux-amd64.docker.tar.gz
   ```

2. 在仓库外准备模型凭证文件（Release 附件中为 `model-test.env.example`，源码仓库中位于 [`containers/model-test.env.example`](containers/model-test.env.example)）：

   ```bash
   mkdir -p secrets && chmod 700 secrets
   cp model-test.env.example secrets/model-test.env   # 源码部署时使用 containers/model-test.env.example
   chmod 600 secrets/model-test.env
   # 编辑 secrets/model-test.env，填入 CONEST_TEST_API_KEY
   ```

3. 检查环境并启动服务：

   ```bash
   docker compose run --rm conest m0 doctor
   docker compose up -d
   docker compose logs -f conest
   ```

4. 打开启动日志中输出的带凭据管理地址（默认 `http://127.0.0.1:3088/?token=...`），进入 **CoNest 后台 → 成员与微信**（原 DSH 控制台仍可通过侧栏“高级控制台”`/index.html` 打开）。创建成员、扫码绑定，并将一次性个人访问链接（`http://127.0.0.1:3089/t/<memberId>/#invite=...`）交给对应成员。

关于 HTTPS 反向代理（`portalOrigin`）、局域网 TLS 配置、数据卷升级及 GHCR 镜像构建，请参阅 [Docker 部署指南](docs/conest/docker.md)。

### 方式二：源码运行

**环境要求**：Node.js `^24.22.3 || >=26.13.1`（见 [`package.json`](package.json)）与 pnpm `11.7.0`。

1. 安装依赖、执行检查并构建 `lib/`：

   ```bash
   corepack enable
   corepack prepare pnpm@11.7.0 --activate
   pnpm install --frozen-lockfile
   pnpm check
   ```

2. 初始化空的网页注册成员状态目录（默认配置单 worker 并禁用可选扩展渠道）：

   ```bash
   pnpm weixin:setup --web --state-dir /absolute/path/to/state
   ```

3. 安装固定版本 DSH CLI（`npm ci --prefix containers/dsh --ignore-scripts`），参照 [`examples/weixin.profile.cordis.patch.yml`](examples/weixin.profile.cordis.patch.yml) 配置 profile，并按 [微信主 Runtime 部署文档](docs/conest/weixin-runtime.md) 启动服务。

---

## 扩展功能与可选接入

在核心的 **个人网页空间 + 微信私聊** 之外，CoNest 基于上游 `Source` 接口提供可选的外部 IM 渠道、上游协作流及旧版命令行初始化方式。所有可选接入在启用后均共用同一套宿主成员隔离边界与 `SQLite` 工单队列。

| 扩展能力 | 状态 | 说明 | 相关文档 |
| --- | --- | --- | --- |
| **飞书 / Lark 接入** | 已实现（可选） | 支持自建应用订阅群事件，提供群聊主体识别（`identityOnly`）、群内个人定时任务（`groupSchedules`）以及无需 `@` 的智能群寻址（`listen: smart`）与多 Bot 职责路由。 | [飞书智能寻址](docs/conest/architecture.md#智能寻址) · [定时任务](docs/conest/schedules.md) |
| **QQ 机器人（Octop）** | 已实现（可选，仅源码） | 通过独立的 Python 桥接进程（`sidecars/octop-qq/bridge.py`）与腾讯云 Octop Gateway 对接 QQ 开放平台，支持私聊、群 `@`、引用回复与智能群寻址（发布镜像未预装该环境）。 | [QQ 机器人接入](docs/conest/octop-qq.md) |
| **局域网设备、MCP 家电工具与语音终端** | 已实现（可选，需启用 `lanEnabled`） | 基于 mDNS（`_conest._tcp`）双向发现、6 位配对码认领、能力快照锁定以及 WebSocket/HTTP 双模 MCP 工具桥接（`lan_device_list` / `lan_device_call`），并配套 Android 语音终端 `voice-terminal`（v0.8）。 | [局域网设备与语音终端](docs/conest/lan-devices.md) |
| **GitHub 上游工作流** | 已实现（继承，默认关闭） | 继承自上游 `dsh-superagent` 的仓库监听与 Issue/PR 执行流程；CoNest 默认成员部署中显式禁用。 | [SETUP.md](SETUP.md) |
| **兼容命令行初始化** | 已实现（兼容入口） | 面向非网页注册场景的 `--credentials-file`（单 owner）与 `--members-file` 静态清单初始化。 | [兼容命令行初始化](docs/conest/weixin-runtime.md#兼容命令行初始化) |

---

## 开发与验证

| 命令 | 说明 |
| --- | --- |
| `pnpm typecheck` | 执行 TypeScript 类型检查（`tsc --noEmit`）。 |
| `pnpm test` | 运行全部 Vitest 单元测试与集成回归（无需模型 API Key）。 |
| `pnpm build` | 使用 `tsdown` 将全部产物构建至 `lib/`。 |
| `pnpm check` | 依次执行类型检查、测试与构建。 |
| `pnpm test:offline` | 离线全链路验收：真实 HTTP + 临时 SQLite 验证个人空间、10 成员 / 100 工单排队中途重启恢复及内存 IM 传输测试。 |
| `pnpm test:local-mock` | 启动真实本地 DSH Runtime 与 mock OpenAI SSE / mock iLink，验证网页注册 10 租户、100 张工单、重启恢复、后台运行期间前台陪聊及跨租户拒绝。需先执行 `npm ci --prefix containers/dsh --ignore-scripts`（或设置 `CONEST_MOCK_DSH_BIN`）。 |
| `pnpm m0` | 连接排查工具（`m0 doctor` / `m0 model` / `m0 login` / `m0 weixin`），不创建工单（需先运行 `pnpm build`）。 |

---

## 路线图与当前边界

以下严格区分已落地能力与尚未实现的部分，不将设计中的内容当作已具备能力：

| 类别 | 能力领域 | 当前状态 | 说明 |
| --- | --- | --- | --- |
| **核心能力** | 网页成员注册与微信扫码绑定 | 已实现 | 自动保存私有凭证、更新允许名单、签发一次性个人访问链接 |
| **核心能力** | 私有路由 Session 与宿主工单隔离 | 已实现 | 由宿主 `Members` 模块执行授权，已通过 10 租户 / 100 工单本地验收 |
| **核心能力** | 微信双模型前台 + 共享 Worker 队列 | 已实现 | 默认 `hy4-flash` 前台陪聊 + 单个 `hy4` 后台 worker |
| **核心能力** | 成员定时任务与持久化跟进授权 | 已实现 | 自然语言调度 + 可配置的 `requireFollowUpApproval` 审批接口 |
| **扩展渠道** | 飞书群主体/智能寻址与 QQ 机器人桥接 | 已实现 | 可选 `Source` 适配器，已通过离线回归验收 |
| **规划中** | 默认私有的家庭记忆与显式共享 | 开发中 | [`src/family/index.ts`](src/family/index.ts) 领域骨架尚未接入运行时 |
| **规划中** | 跨成员工单共享与带预算自主目标 | 规划中 | 尚未实现 |
| **当前边界** | 微信 / WeChat Claw / iLink 群聊 | 不在范围 | 官方群能力尚未核实，不实现也不承诺 |
| **当前边界** | N100 真机与多真实微信账号现场验收 | 待验收 | 已完成 `linux/amd64` 镜像与 mock 验收，真机多账号仍待实测 |

> [!WARNING]
> **安全边界提示**：成员模式按工单检查工具权限。配置独立的 `DEEPSEEK_API_KEY` 后，个人工单执行器可搜索和读取公开网页。示例配置限制宿主 shell、文件和子 Agent 工具，但底层 DSH 权限预设仍为 `danger-full-access`，**不构成操作系统级沙箱**。将个人网页暴露到本机以外前，请务必阅读 [安全说明](SECURITY.md)。

---

## 文档导航

### 核心部署与架构

| 文档 | 内容说明 |
| --- | --- |
| [概念与术语表](CONTEXT.md) | 成员、租户、平台管理员、工单与定时任务的标准定义 |
| [架构决定](docs/conest/architecture.md) | 模块边界、内核扩展点与[主动跟进授权接口](docs/conest/architecture.md#主动跟进授权接口) |
| [微信主 Runtime 部署](docs/conest/weixin-runtime.md) | 源码部署、`hy4` / `hy4-flash` 配置、网页注册、个人空间、性能观测与恢复 |
| [Docker 部署指南](docs/conest/docker.md) | `linux/amd64` 镜像、数据卷、扫码绑定、反向代理与升级流程 |
| [成员定时任务](docs/conest/schedules.md) | 私聊与网页用法、到期及恢复规则 |
| [M0 运行与验证](docs/conest/m0.md) | 微信扫码与 PIN 排查、本机私聊验证与真实 DSH 工具调用 |
| [N100 / WSL2 现场步骤](docs/conest/n100-wsl.md) | 已确认设备规格、私有工具链安装与构建检查 |
| [安全说明](SECURITY.md) | 继承的执行权限、成员权限边界与网页入口加固 |

### 扩展接入、规划与上游参考

| 文档 | 内容说明 |
| --- | --- |
| [飞书智能寻址](docs/conest/architecture.md#智能寻址) | 群聊主体识别（`identityOnly`）、智能寻址（`listen: smart`）与多 Bot 协调 |
| [QQ 机器人接入](docs/conest/octop-qq.md) | 基于 Octop Gateway 的 QQ 开放平台配置、群聊寻址与离线回归 |
| [局域网设备与语音终端](docs/conest/lan-devices.md) | mDNS 发现底座、通用设备注册与多租户权限、MCP 工具桥接及 Android 语音终端 |
| [多用户开发方案](docs/conest/development-plan.md) | Windows / WSL2 部署方案、10 人与 100 任务设计及分阶段验收 |
| [上游来源与更新方式](docs/conest/provenance.md) | 精确的上游仓库地址、提交记录与固定工具链版本 |
| [上游 DSH 文档与 SETUP](SETUP.md) | 继承的 `dsh-superagent` 配置指南及编号文档（[000 Philosophy](docs/000-philosophy.md) – [008 Cookbook](docs/008-cookbook.md)），保留作参考而非 CoNest 产品承诺 |

---

## 上游归属与许可

CoNest 基于 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 研究原型 [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 构建。

本仓库与上游代码保持一致，采用 [MIT License](LICENSE) 开源，保留原始版权声明（`DeepSeek Harness Team, 2026`），CoNest 新增文件同样遵循 MIT 协议。第三方组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
