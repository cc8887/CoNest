
# CoNest 共栖

**面向家庭与小组的自托管多租户 AI Agent 协同中枢 —— 基于 DeepSeek Harness 构建。**

[English](README.md) | 简体中文

> [!NOTE]
> **预发布开发中（`v0.2.0-alpha.2`）**：CoNest（共栖）是基于 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 研究原型 [`dsh-superagent`](https://github.com/deepseek-ai/dsh-superagent-prototype) 的独立分支。当前已实现并本地验证网页成员注册、微信扫码自动绑定、独立个人空间、私有路由 Session、宿主强制工单权限隔离、共享队列与成员定时任务；家庭共享记忆与跨成员协作仍在开发中。本项目**并非** DeepSeek 或腾讯的官方产品。

---

## 项目简介

CoNest 面向约 10 人的家庭或小组自托管场景（支持多达 100 个未完成任务排队，搭配云端模型推理），目标运行在 Intel N100（Ubuntu WSL2 或 Linux Docker）等轻量主机上。

CoNest 坚持**提示词不能代替隔离**的原则：以 `dsh-superagent` 作为唯一的 `Ticket`、`Attention`、`Report` 与 `Outbox` 状态机，同时由宿主 `Members` 模块直接执行持久化成员身份绑定、私有路由 Session 以及严格的读写租户范围校验。

---

## 核心特性

- **宿主级多租户隔离** — 每位成员均为独立租户，拥有固定绑定的渠道身份、私有路由 Session 和宿主强制校验的工单访问边界。无论模型输出什么，跨租户读取、追加、停止或上报都会在运行时被拒绝。
- **零命令行网页注册与微信扫码绑定** — 管理员在 **CoNest 后台 → 成员与微信** 创建成员后，系统自动生成微信绑定二维码和一次性个人访问链接（24 小时有效，登录后通过 `HttpOnly` Cookie 维持 30 天会话）。扫码确认后自动持久化私有凭证并加入允许名单，无需手改配置或重启。
- **独立个人空间** — 每位成员拥有专属个人网页（默认监听 `127.0.0.1:3089`，支持 HTTPS 反向代理或局域网 TLS 直连），可提交任务、查看结果、回复追问、停止/重试工单以及管理渠道连接。
- **微信双模型前台 + 共享后台队列** — 每位成员在微信私聊中拥有持续上下文的私有前台会话（默认 `hy4-flash`），闲聊与简单问答直接回复；明确委托任务时交由共享后台 worker（默认单 `hy4` worker）执行，后台运行期间仍可在同一私聊继续对话。
- **多渠道扩展能力** — 沿用上游 `Source` 接口，支持微信私聊、GitHub、飞书 / Lark（支持无需 `@` 的智能群寻址）以及 QQ 机器人接入。
- **成员定时任务与持久化跟进授权** — 支持在绑定私聊和个人网页中通过自然语言创建与管理个人定时任务，并提供可配置的持久化主动跟进授权接口。
- **内置性能观测面板** — 管理后台按会话角色和模型统计近 24 小时 / 7 天的样本数、P50/P95 延迟及失败率（覆盖问答响应、首 Token、推理输出、模型重试、排队等待与渠道投递），且不存储聊天正文、提示词或成员标识。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Channels["成员接入渠道"]
    WX["微信私聊<br/>（固定绑定 Owner）"]
    WEB["个人网页空间<br/>(:3089)"]
    OTH["飞书 / QQ / GitHub<br/>（可选 Source）"]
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
  OTH --> MEM
  MEM --> RTR
  RTR -- "直接回复" --> ENG
  RTR -- "委托工单" --> ENG
  ENG --> WRK
  WRK -- "报告 / 追问" --> ENG
  ENG -- "按权限回传" --> Channels
```

> 为避免破坏 DeepSeek Harness 的插件加载机制，本仓库刻意保留上游包名 `dsh-superagent`、插件 ID 以及 `cordis.patch.yml`。

---

## 快速开始

### 方式一：Docker 部署（推荐，适用于 Linux / N100）

预构建的 `linux/amd64` 镜像已内置 Node.js、固定版本 DSH 与已构建的 CoNest，宿主机无需安装 Node.js 或 pnpm。

1. 从 [Releases](https://github.com/cc8887/CoNest/releases/tag/v0.2.0-alpha.2) 下载镜像归档、Compose 与校验文件（或本地构建），校验并导入镜像：

   ```bash
   sha256sum --check SHA256SUMS
   docker load --input conest-0.2.0-alpha.2-linux-amd64.docker.tar.gz
   ```

2. 在仓库外准备模型凭证文件：

   ```bash
   mkdir -p secrets && chmod 700 secrets
   cp model-test.env.example secrets/model-test.env
   chmod 600 secrets/model-test.env
   # 编辑 secrets/model-test.env，填入你的模型 API Key
   ```

3. 检查环境并启动服务：

   ```bash
   docker compose run --rm conest m0 doctor
   docker compose up -d
   docker compose logs -f conest
   ```

4. 打开启动日志中输出的带凭据管理地址（默认 `http://127.0.0.1:3088/?token=...`），进入 **CoNest 后台 → 成员与微信** 创建成员、微信扫码绑定，并将一次性个人链接（默认 `http://127.0.0.1:3089`）交给对应成员。

关于 HTTPS 反向代理、局域网 TLS 配置、数据卷升级及 GHCR 打包，请参阅 [Docker 部署指南](docs/conest/docker.md)。

### 方式二：源码运行

**环境要求**：Node.js `^22.19.0 || >=24.0.0`（见 `package.json`）与 pnpm `11.7.0`。

```bash
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile
pnpm check
```

初始化空的网页注册成员状态目录（默认禁用 GitHub/飞书，使用单 worker）：

```bash
pnpm weixin:setup --web --state-dir /absolute/path/to/state
```

随后按 [微信主 Runtime 部署文档](docs/conest/weixin-runtime.md) 安装固定版本 DSH CLI 并启动服务。如需兼容旧版单 owner（`--credentials-file` / `--members-file`）或配置上游 GitHub / 飞书流程，请参阅 [SETUP.md](SETUP.md)。

---

## 开发与验证

| 命令 | 说明 |
| --- | --- |
| `pnpm typecheck` | 执行 TypeScript 类型检查（`tsc --noEmit`）。 |
| `pnpm test` | 运行全部 Vitest 单元测试与集成回归（无需模型 API Key）。 |
| `pnpm build` | 使用 `tsdown` 构建全部产物。 |
| `pnpm check` | 依次执行类型检查、测试与构建。 |
| `pnpm test:offline` | 离线全链路验收：真实 HTTP + 临时 SQLite 验证个人空间、10 成员 / 100 工单排队中途重启恢复、群寻址（`@` / 引用 / 无 `@`）及飞书/微信/QQ 内存传输替身。 |
| `pnpm test:local-mock` | 启动真实本地 DSH Runtime 与 mock OpenAI SSE / mock iLink，验证网页注册 10 租户、100 张工单、重启恢复、后台运行期间前台 3 轮陪聊及跨租户拒绝。 |
| `pnpm m0` | 连接排查工具（`m0 doctor` / `m0 model` / `m0 login` / `m0 weixin`），不创建工单。 |

---

## 路线图与当前边界

以下清晰区分已落地能力与尚未实现的部分，不将设计中的内容当作已具备能力：

| 能力领域 | 当前状态 | 说明 |
| --- | --- | --- |
| 网页成员注册与微信扫码绑定 | 已实现 | 自动保存私有凭证、更新允许名单、签发一次性个人访问链接 |
| 私有路由 Session 与宿主工单隔离 | 已实现 | 由宿主 `Members` 模块执行授权，已通过 10 租户 / 100 工单本地验收 |
| 微信双模型前台 + 共享 Worker 队列 | 已实现 | 默认 `hy4-flash` 前台陪聊 + 单个 `hy4` 后台 worker |
| 成员定时任务（私聊 / 网页 / 飞书群） | 已实现 | 支持自然语言创建、查看与重启恢复 |
| 飞书智能群寻址与 QQ 机器人接入 | 已实现 | 支持多 Bot 配置与离线回归验收 |
| 持久化主动跟进授权接口 | 已实现 | 支持按配置持久化等待成员决定；尚未接入主动监听 |
| 默认私有的家庭记忆与显式共享 | 开发中 | [`src/family/index.ts`](src/family/index.ts) 领域骨架尚未接入插件 |
| 跨成员工单共享与成员群协作 | 规划中 | 尚未实现 |
| 带预算上限的自主后台长期目标 | 规划中 | 尚未实现 |
| 微信 / WeChat Claw / iLink 群聊 | 不在范围 | 官方群能力尚未核实，不实现也不承诺 |
| N100 真机与多真实微信账号现场验收 | 待验收 | 已完成 Linux/amd64 镜像与 mock 验收，真机多账号仍待实测 |

> [!WARNING]
> **安全边界提示**：成员模式在示例配置中仅开放受宿主范围检查的工单工具（不加载宿主 shell、文件或子 Agent 工具），但底层 DSH 权限预设仍为 `danger-full-access`，**不构成操作系统级沙箱**。将个人网页暴露到本机以外前，请务必阅读 [安全说明](SECURITY.md)。

---

## 文档导航

### CoNest 专项文档

| 文档 | 内容说明 |
| --- | --- |
| [架构决定](docs/conest/architecture.md) | 仓库边界、内核扩展点、[主动跟进授权接口](docs/conest/architecture.md#主动跟进授权接口)与[飞书智能寻址](docs/conest/architecture.md#智能寻址) |
| [微信主 Runtime 部署](docs/conest/weixin-runtime.md) | 源码部署、`hy4` / `hy4-flash` 配置、网页注册、个人空间、性能观测与恢复 |
| [Docker 部署指南](docs/conest/docker.md) | `linux/amd64` 镜像、数据卷、扫码绑定、反向代理与升级流程 |
| [成员定时任务](docs/conest/schedules.md) | 私聊与网页用法、飞书群接入、到期及恢复规则 |
| [QQ 机器人接入](docs/conest/octop-qq.md) | QQ 开放平台配置、群聊寻址、成员边界与离线回归 |
| [多用户开发方案](docs/conest/development-plan.md) | Windows / WSL2 部署方案、10 人与 100 任务设计及分阶段验收 |
| [M0 运行与验证](docs/conest/m0.md) | 微信扫码与 PIN 排查、本机私聊验证与真实 DSH 工具调用 |
| [N100 / WSL2 现场步骤](docs/conest/n100-wsl.md) | 已确认设备规格、私有工具链安装与构建检查 |
| [上游来源与更新方式](docs/conest/provenance.md) | 精确的上游仓库地址、提交记录与固定工具链版本 |
| [安全说明](SECURITY.md) | 继承的执行权限、成员权限边界与网页入口加固 |

### 上游 DSH SuperAgent 文档

编号文档 [000 Philosophy](docs/000-philosophy.md) 以及 [001 Domain](docs/001-domain.md) 至 [008 Cookbook](docs/008-cookbook.md) 与 [SETUP.md](SETUP.md) 记录了上游 `dsh-superagent` 的设计理念、领域模型与 GitHub/飞书使用方式，保留作为继承能力参考，不代表 CoNest 的产品承诺。

---

## 上游归属与许可

CoNest 基于 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 研究原型 [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 构建。

本仓库与上游代码保持一致，采用 [MIT License](LICENSE) 开源，保留原始版权声明（`DeepSeek Harness Team, 2026`），CoNest 新增文件同样遵循 MIT 协议。第三方组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
