# # CoNest 共栖

**Self-hosted multi-tenant AI agent hub for families and small groups — built on DeepSeek Harness.**

English | [简体中文](README.zh-CN.md)

> [!NOTE]
> **Active Pre-Release (`v0.2.0-alpha.2`)**: CoNest is an independent research fork of [DeepSeek Harness](https://www.deepseek.com/en/harness/) [`dsh-superagent`](https://github.com/deepseek-ai/dsh-superagent-prototype). Multi-tenant web enrollment, Weixin QR binding, personal portals, private routing sessions, host-enforced ticket isolation, shared queuing, and member schedules are implemented and verified locally. Shared family memory and cross-member collaboration remain under development. CoNest is **not** an official DeepSeek or Tencent product.

---

## Overview

CoNest brings a single self-hosted AI agent runtime to households and small teams (~10 members, up to 100 queued tasks) on modest hardware such as an Intel N100 (Ubuntu WSL2 / Linux Docker) with cloud model inference.

Rather than relying on prompts to separate users, CoNest keeps `dsh-superagent` as the sole `Ticket`, `Attention`, `Report`, and `Outbox` state machine while enforcing persistent member identities, private routing sessions, and strict read/write tenant boundaries directly in the host `Members` module.

---

## Key Features

- **Host-Enforced Multi-Tenant Isolation** — Every member is an isolated tenant with pinned channel identities, a private routing session, and host-verified ticket access. Cross-tenant reads, attachments, stops, and reports are rejected at runtime regardless of model output.
- **Zero-CLI Web Enrollment & Weixin QR Binding** — Admins create members in **CoNest Admin → Members & Weixin**, generating a Weixin QR code and a one-time personal access link (valid for 24 hours, persistent 30-day `HttpOnly` session). Credentials and allowlists are saved automatically without editing config files or restarting.
- **Personal Member Portal** — Each member gets a dedicated web portal (`127.0.0.1:3089` by default, ready for HTTPS reverse proxies or TLS-enabled LAN access) to submit tasks, track progress, answer follow-up questions, stop/retry tickets, and bind channels.
- **Dual-Model Frontstage + Shared Worker Queue** — Each member's Weixin DM runs a responsive private frontstage session (`hy4-flash` by default) for everyday chat while delegating explicit work to a shared background worker (`hy4` by default). Members can keep chatting while background tickets execute.
- **Multi-Channel Extensibility** — Built on the upstream `Source` interface: supports Weixin DMs, GitHub, Feishu / Lark (including smart group addressing without `@`), and QQ Bot integration.
- **Member Schedules & Durable Follow-Up Authorization** — Create and manage personal scheduled tasks in natural language via DM or the web portal, with configurable persistent authorization policies for follow-up actions.
- **Built-In Performance Telemetry** — Admin dashboard tracks 24h / 7d sample counts, P50/P95 latency, and failure rates across chat response, TTFT, reasoning, model retries, queue wait, and delivery—without storing chat text, prompts, or member IDs.

---

## Architecture

```mermaid
flowchart LR
  subgraph Channels["Member Channels"]
    WX["Weixin DM<br/>(Pinned Owner)"]
    WEB["Personal Web Portal<br/>(:3089)"]
    OTH["Feishu / QQ / GitHub<br/>(Optional Sources)"]
  end

  subgraph Host["CoNest Host Boundary"]
    MEM["Members Module<br/>Identity · Allowlist · Scope Check"]
    RTR["Per-Member Private Router<br/>(Default: hy4-flash)"]
  end

  subgraph Core["DSH SuperAgent Core (SQLite)"]
    ENG["Engine · Ticket · Attention · Outbox"]
    WRK["Shared Worker Queue<br/>(Default: 1x hy4 worker)"]
  end

  WX --> MEM
  WEB --> MEM
  OTH --> MEM
  MEM --> RTR
  RTR -- "Direct reply" --> ENG
  RTR -- "Delegate task" --> ENG
  ENG --> WRK
  WRK -- "Report / Attention" --> ENG
  ENG -- "Scoped delivery" --> Channels
```

> To maintain full compatibility with the DeepSeek Harness loader, this repository intentionally preserves the upstream package name (`dsh-superagent`), plugin ID, and `cordis.patch.yml`.

---

## Quick Start

### Option 1: Docker (Recommended for Linux / N100)

Pre-built `linux/amd64` images bundle Node.js, the pinned DSH runtime, and CoNest—no host Node.js or pnpm installation required.

1. Download the release archive and compose assets from [Releases](https://github.com/cc8887/CoNest/releases/tag/v0.2.0-alpha.2) (or build locally), then verify and load the image:

   ```bash
   sha256sum --check SHA256SUMS
   docker load --input conest-0.2.0-alpha.2-linux-amd64.docker.tar.gz
   ```

2. Configure your model provider credentials outside the repository:

   ```bash
   mkdir -p secrets && chmod 700 secrets
   cp model-test.env.example secrets/model-test.env
   chmod 600 secrets/model-test.env
   # Edit secrets/model-test.env with your API key
   ```

3. Verify the runtime and start CoNest:

   ```bash
   docker compose run --rm conest m0 doctor
   docker compose up -d
   docker compose logs -f conest
   ```

4. Open the signed admin URL printed in the logs (`http://127.0.0.1:3088/?token=...`) to enter **CoNest Admin → Members & Weixin**, create a member, scan the QR code, and share the one-time personal portal link (`http://127.0.0.1:3089`).

See the full [Docker Deployment Guide](docs/conest/docker.md) for HTTPS reverse-proxy setup, TLS LAN binding, upgrades, and GHCR builds.

### Option 2: From Source

**Prerequisites**: Node.js `^22.19.0 || >=24.0.0` and pnpm `11.7.0`.

```bash
corepack enable
corepack prepare pnpm@11.7.0 --activate
pnpm install --frozen-lockfile
pnpm check
```

Initialize an empty member-mode state directory (disables GitHub/Feishu by default, uses 1 shared worker):

```bash
pnpm weixin:setup --web --state-dir /absolute/path/to/state
```

Then install the pinned DSH CLI and start the runtime following the [Weixin Main Runtime Guide](docs/conest/weixin-runtime.md). For single-owner legacy initialization (`--credentials-file` / `--members-file`) or upstream GitHub/Feishu setup, see [SETUP.md](SETUP.md).

---

## Development & Verification

| Command | Description |
| --- | --- |
| `pnpm typecheck` | Run TypeScript type checks (`tsc --noEmit`). |
| `pnpm test` | Run the full Vitest unit & integration suite (no API keys required). |
| `pnpm build` | Build all bundles via `tsdown`. |
| `pnpm check` | Run `typecheck`, `test`, and `build` sequentially. |
| `pnpm test:offline` | Offline acceptance suite covering personal portals (real HTTP + SQLite), 10 members / 100 queued tickets with mid-queue restart, group addressing, and in-memory Feishu / Weixin / QQ transports. |
| `pnpm test:local-mock` | Spins up a real local DSH runtime with mock OpenAI SSE + mock iLink I/O to verify web enrollment of 10 tenants, 100 tickets, restart recovery, concurrent frontstage chat, and cross-tenant rejection. |
| `pnpm m0` | Diagnostic CLI (`m0 doctor`, `m0 model`, `m0 login`, `m0 weixin`) for verifying connectivity without creating tickets. |

---

## Roadmap & Current Boundaries

CoNest strictly distinguishes verified runtime behavior from planned capabilities:

| Area | Status | Notes |
| --- | --- | --- |
| Multi-tenant web enrollment & Weixin QR binding | Available | Automated credential storage, allowlists, and one-time portal links |
| Private routing sessions & host-enforced ticket isolation | Available | Enforced in host `Members` module; tested across 10 tenants / 100 tickets |
| Dual-model Weixin frontstage + shared worker queue | Available | `hy4-flash` frontstage + single `hy4` background worker |
| Member scheduled tasks (DM, Web, Feishu group) | Available | Natural-language scheduling with restart recovery |
| Feishu smart group addressing & QQ Bot | Available | Offline-verified; configurable multi-bot addressing |
| Durable follow-up authorization interface | Available | Configurable persistent approval; proactive listeners not yet wired |
| Family shared memory & explicit sharing controls | Planned | Domain skeleton in [`src/family/index.ts`](src/family/index.ts) not yet wired to plugins |
| Cross-member ticket sharing & group collaboration | Planned | Not yet implemented |
| Autonomous background goals with budgets | Planned | Not yet implemented |
| Weixin / WeChat Claw / iLink group chats | Out of scope | Official group capabilities unverified; not implemented or promised |
| On-device N100 & multi-account real Weixin acceptance | Pending | Verified on Linux/amd64 with mock I/O; field verification ongoing |

> [!WARNING]
> **Security Boundary**: Member mode restricts agents to host-checked ticket tools and excludes host shell/file/subagent tools in the sample profile, but the underlying DSH permission preset remains `danger-full-access` and does **not** constitute an OS sandbox. Review [SECURITY.md](SECURITY.md) before exposing portals beyond localhost.

---

## Documentation

### CoNest Guides

| Document | Topic |
| --- | --- |
| [Architecture Decisions](docs/conest/architecture.md) | Repo boundaries, kernel extension points, [Follow-Up Authorization](docs/conest/architecture.md#主动跟进授权接口), and [Feishu Smart Addressing](docs/conest/architecture.md#智能寻址) |
| [Weixin Main Runtime](docs/conest/weixin-runtime.md) | Source deployment, `hy4` / `hy4-flash` setup, web enrollment, personal portals, telemetry, and recovery |
| [Docker Deployment](docs/conest/docker.md) | `linux/amd64` container images, volumes, QR onboarding, reverse proxy, and upgrades |
| [Member Schedules](docs/conest/schedules.md) | Personal DM/web schedules, Feishu group integration, expiration, and recovery |
| [QQ Bot Integration](docs/conest/octop-qq.md) | QQ Open Platform setup, group addressing, member boundaries, and offline tests |
| [Development Plan](docs/conest/development-plan.md) | Windows/WSL2 deployment plan, 10-member / 100-task design, and phased acceptance |
| [M0 Runbook](docs/conest/m0.md) | Weixin QR/PIN diagnostics, real DSH tool call checks, and troubleshooting |
| [N100 / WSL2 Field Notes](docs/conest/n100-wsl.md) | Confirmed hardware specs, private Node/pnpm toolchain installation, and build checks |
| [Upstream Provenance](docs/conest/provenance.md) | Exact upstream repository, commit history, and pinned toolchain versions |
| [Security Policy](SECURITY.md) | Inherited execution permissions, tenant boundaries, and portal hardening |

### Upstream DSH SuperAgent Docs

The numbered guides ([000 Philosophy](docs/000-philosophy.md), [001 Domain](docs/001-domain.md) through [008 Cookbook](docs/008-cookbook.md)) and [SETUP.md](SETUP.md) document the upstream `dsh-superagent` architecture and GitHub/Feishu workflows. They are preserved as reference for inherited capabilities rather than rewritten as CoNest product commitments.

---

## Upstream Attribution & License

CoNest is built on [DeepSeek Harness](https://www.deepseek.com/en/harness/) [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype).

This repository remains licensed under the [MIT License](LICENSE), retaining the original copyright notice (`DeepSeek Harness Team, 2026`). All CoNest additions are released under the same MIT License. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party notices.
