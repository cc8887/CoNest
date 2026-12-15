# CoNest 共栖

**Self-hosted multi-tenant AI agent hub for families and small groups — built on DeepSeek Harness.**

English | [简体中文](README.zh-CN.md)

[Overview](#overview) · [Core Capabilities](#core-capabilities) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Extensions & Channels](#extensions--optional-channels) · [Development](#development--verification) · [Roadmap](#roadmap--current-boundaries) · [Docs](#documentation)

> [!NOTE]
> **Active Pre-Release (`v0.2.0-alpha.2`)**: CoNest is an independent research fork of [DeepSeek Harness](https://www.deepseek.com/en/harness/) [`dsh-superagent`](https://github.com/deepseek-ai/dsh-superagent-prototype). Multi-tenant web enrollment, Weixin QR binding, personal portals, private routing sessions, host-enforced ticket isolation, shared queuing, and member schedules are implemented and verified locally. Shared family memory and cross-member collaboration remain under development. CoNest is **not** an official DeepSeek or Tencent product.

---

## Overview

CoNest brings a single self-hosted AI agent runtime to households and small teams (~10 members, up to 100 queued tasks) on modest hardware such as an Intel N100 (Ubuntu WSL2 or Linux Docker) with cloud model inference.

Rather than relying on prompts to separate users, CoNest follows three core design principles (see [CONTEXT.md](CONTEXT.md)):

- **One Member = One Tenant**: Every member is a natural person with an isolated tenant space containing their own channel bindings, private router session, tickets, and schedules. There is no shared family tier inside a tenant; platform admins manage member lifecycle.
- **Host-Enforced Boundaries**: Prompts are never treated as security boundaries. The host `Members` module verifies identity pins, allowlists, and ticket ownership on every context read, tool call, and outbound delivery.
- **Single State Machine, Shared Execution**: CoNest keeps `dsh-superagent` as the sole `Ticket`, `Attention`, `Report`, and `Outbox` SQLite state machine, pairing per-member conversational routers (`hy4-flash`) with a shared background worker queue (`1x hy4` by default).

---

## Core Capabilities

- **Host-Enforced Multi-Tenant Isolation** — Every member gets pinned identities, a private routing session, and host-verified ticket access. Cross-tenant reads, attachments, stops, and reports are rejected at runtime regardless of model output.
- **Zero-CLI Web Enrollment & Weixin QR Binding** — Platform admins create members in **CoNest Admin → Members & Weixin** (`127.0.0.1:3088`), generating a Weixin QR code and a one-time personal access link (24-hour TTL, 30-day `HttpOnly` / `SameSite=Strict` session cookie). Confirmed bindings save credentials and allowlists atomically without config edits or restarts.
- **Dedicated Personal Member Portal** — Each member gets an isolated web portal at `/t/<memberId>/` (`127.0.0.1:3089` by default, ready for HTTPS reverse proxies or TLS-enabled LAN access) to submit tasks, track progress, answer follow-up questions, stop/retry tickets, and manage channel bindings.
- **Weixin DM Frontstage + Shared Worker Queue** — Each member's Weixin text DM runs a persistent private frontstage session (`hy4-flash` by default) for casual chat and quick answers while delegating explicit tasks to a shared background worker (`hy4` by default). Members can keep chatting while tickets execute.
- **Personal Schedules & Follow-Up Authorization** — Create and manage personal scheduled tasks in natural language via Weixin DM or the web portal, with a configurable durable authorization policy (`requireFollowUpApproval`) for proactive follow-ups.
- **Privacy-Preserving Performance Telemetry** — Built-in admin telemetry tracks 24h / 7d sample counts, P50/P95 latency, and failure rates across chat response, TTFT, reasoning, model retries, queue wait, and delivery—without storing chat text, prompts, or member IDs.

---

## Architecture

```mermaid
flowchart LR
  subgraph Surfaces["Primary Surfaces & Extensions"]
    WX["Weixin Text DM<br/>(Pinned Owner)"]
    WEB["Personal Portal<br/>(:3089 /t/memberId/)"]
    ADM["CoNest Admin & DSH<br/>(:3088 Loopback Only)"]
    EXT["Optional Extensions<br/>(Feishu · QQ · GitHub)"]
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
  EXT -. "If enabled" .-> MEM
  ADM -. "Enroll & manage" .-> MEM
  MEM --> RTR
  RTR -- "Direct reply" --> ENG
  RTR -- "Delegate task" --> ENG
  ENG --> WRK
  WRK -- "Report / Attention" --> ENG
  ENG -- "Scoped delivery" --> Surfaces
```

> To stay compatible with the DeepSeek Harness loader, this repository intentionally preserves the upstream package name (`dsh-superagent`), plugin ID, and [`cordis.patch.yml`](cordis.patch.yml).

### Repository Layout

| Path | Purpose |
| --- | --- |
| `src/core/` | Upstream `Ticket`, `Engine`, `Attention`, `Report`, and `Outbox` state machine |
| `src/app/` | CoNest host extensions: `members.ts`, `portal.ts`, `portal-http.ts`, `schedules.ts`, `performance.ts`, `follow-up-authorization.ts` |
| `src/portal/` | Personal member portal web UI |
| `src/sources/` | Primary (`weixin.ts`, `personal.ts`) and optional (`feishu.ts`, `octop-transport.ts`, `github.ts`) channel `Source` adapters |
| `src/m0/` | Standalone connectivity probe CLI (`pnpm m0`) that never creates tickets |
| `src/family/` | Unwired domain skeleton for future shared family memory and cross-member authorization |
| `sidecars/` | Optional external bridge processes (e.g., `octop-qq` for QQ Bot integration) |
| `docs/conest/` | CoNest architecture notes, deployment runbooks, extension guides, and release verification logs |

---

## Quick Start

### Option 1: Docker (Recommended for Linux / N100)

Pre-built `linux/amd64` images bundle Node.js, the pinned DSH runtime, and CoNest—no host Node.js or pnpm installation required.

1. Download the release bundle from [Releases](https://github.com/cc8887/CoNest/releases/tag/v0.2.0-alpha.2) (or build locally with `docker build`), then verify and load the image:

   ```bash
   sha256sum --check SHA256SUMS
   docker load --input conest-0.2.0-alpha.2-linux-amd64.docker.tar.gz
   ```

2. Prepare your model credentials outside the repository (`model-test.env.example` in a release bundle, or [`containers/model-test.env.example`](containers/model-test.env.example) in a source checkout):

   ```bash
   mkdir -p secrets && chmod 700 secrets
   cp model-test.env.example secrets/model-test.env   # or containers/model-test.env.example from source
   chmod 600 secrets/model-test.env
   # Edit secrets/model-test.env and set CONEST_TEST_API_KEY
   ```

3. Verify the runtime and start CoNest:

   ```bash
   docker compose run --rm conest m0 doctor
   docker compose up -d
   docker compose logs -f conest
   ```

4. Open the signed admin URL printed in the logs (`http://127.0.0.1:3088/?token=...`) to open **CoNest Admin → Members & Weixin** (the upstream DSH UI remains available via **Advanced Console** at `/index.html`). Create a member, scan the QR code, and share the one-time personal portal link (`http://127.0.0.1:3089/t/<memberId>/#invite=...`).

See the [Docker Deployment Guide](docs/conest/docker.md) for HTTPS reverse-proxy setup (`portalOrigin`), LAN TLS binding, data volume upgrades, and GHCR builds.

### Option 2: From Source

**Prerequisites**: Node.js `^24.22.3 || >=26.13.1` and pnpm `11.7.0`.

1. Install dependencies, verify, and build `lib/`:

   ```bash
   corepack enable
   corepack prepare pnpm@11.7.0 --activate
   pnpm install --frozen-lockfile
   pnpm check
   ```

2. Initialize an empty web-enrolled member state directory (uses 1 shared worker and disables optional channels by default):

   ```bash
   pnpm weixin:setup --web --state-dir /absolute/path/to/state
   ```

3. Install the pinned DSH runtime (`npm ci --prefix containers/dsh --ignore-scripts`), configure your profile from [`examples/weixin.profile.cordis.patch.yml`](examples/weixin.profile.cordis.patch.yml), and start the runtime following the [Weixin Main Runtime Guide](docs/conest/weixin-runtime.md).

---

## Extensions & Optional Channels

Beyond the core **Personal Portal + Weixin DM** deployment, CoNest builds on the upstream `Source` interface to support optional IM channels, upstream workflows, and legacy CLI provisioning. All optional sources respect the same host-enforced member isolation and shared `SQLite` queue when enabled.

| Extension | Status | What It Adds | Guide |
| --- | --- | --- | --- |
| **Feishu / Lark** | Available (Optional) | Self-built app integration supporting group member identity verification (`identityOnly`), in-group personal schedules (`groupSchedules`), and smart group addressing (`listen: smart`) with multi-bot routing without `@`. | [Architecture: Feishu Addressing](docs/conest/architecture.md#智能寻址) · [Schedules](docs/conest/schedules.md) |
| **QQ Bot (Octop)** | Available (Optional, Source Only) | Connects to QQ Open Platform via a Python sidecar (`sidecars/octop-qq/bridge.py`) running Tencent Cloud Octop Gateway. Supports C2C DMs, group `@`, reply quoting, and smart group addressing (not pre-installed in the Docker image). | [QQ Bot Guide](docs/conest/octop-qq.md) |
| **LAN Devices, MCP Tools & Voice Terminal** | Available (Optional, `lanEnabled`) | mDNS discovery, 6-digit pairing, capability pinning, WebSocket/HTTP MCP, and the Android voice terminal. | [LAN Devices & Voice Terminal](docs/conest/lan-devices.md) |
| **Shared-room GPT-Live** | Pilot | Local speaker distinction and address gating on N100, independently switched voice, and guest tickets with single-ticket pickup. | [GPT-Live setup and sequence](docs/conest/gpt-live-implementation-plan.md) |
| **GitHub Source** | Available (Inherited, Disabled by Default) | Upstream `dsh-superagent` workflow for watching a GitHub repository and executing issue/PR tickets. Explicitly disabled in default CoNest member setups. | [SETUP.md](SETUP.md) |
| **Legacy CLI Provisioning** | Available (Compatibility) | Static `--credentials-file` (single owner) and `--members-file` initialization for non-web deployments. | [Legacy CLI Init](docs/conest/weixin-runtime.md#兼容命令行初始化) |

---

## Development & Verification

| Command | Description |
| --- | --- |
| `pnpm typecheck` | Run TypeScript type checks (`tsc --noEmit`). |
| `pnpm test` | Run the full Vitest unit & integration suite (no API keys required). |
| `pnpm build` | Build all bundles into `lib/` via `tsdown`. |
| `pnpm check` | Run `typecheck`, `test`, and `build` sequentially. |
| `pnpm test:offline` | Offline acceptance suite covering personal portals (real HTTP + SQLite), 10 members / 100 queued tickets with mid-queue restart, and in-memory IM transport tests. |
| `pnpm test:local-mock` | Spins up a real local DSH runtime with mock OpenAI SSE + mock iLink I/O to verify web enrollment of 10 tenants, 100 tickets, restart recovery, concurrent frontstage chat, and cross-tenant rejection. Requires `npm ci --prefix containers/dsh --ignore-scripts` (or `CONEST_MOCK_DSH_BIN`). |
| `pnpm test:voice:mock` | Starts the real CoNest and DSH processes with a headless voice terminal, loopback model endpoints and a temporary HTTPS pickup service. Requires the pinned DSH CLI and `openssl`. |
| `pnpm m0` | Diagnostic CLI (`m0 doctor`, `m0 model`, `m0 login`, `m0 weixin`) for verifying connectivity without creating tickets (run `pnpm build` first). |

---

## Roadmap & Current Boundaries

CoNest strictly distinguishes verified runtime behavior from planned capabilities:

| Category | Area | Status | Notes |
| --- | --- | --- | --- |
| **Core** | Multi-tenant web enrollment & Weixin QR binding | Available | Automated credential storage, allowlists, and one-time portal links |
| **Core** | Private routing sessions & host-enforced ticket isolation | Available | Enforced in host `Members` module; tested across 10 tenants / 100 tickets |
| **Core** | Dual-model Weixin frontstage + shared worker queue | Available | `hy4-flash` frontstage + single `hy4` background worker |
| **Core** | Member scheduled tasks & follow-up authorization | Available | Natural-language schedules + configurable `requireFollowUpApproval` |
| **Extensions** | Feishu identity / smart addressing & QQ Bot sidecar | Available | Optional `Source` adapters; verified via offline regression suites |
| **Planned** | Family shared memory & explicit sharing controls | In Progress | Domain skeleton in [`src/family/index.ts`](src/family/index.ts) not yet wired to runtime |
| **Planned** | Cross-member ticket sharing & autonomous background goals | Planned | Not yet implemented |
| **Boundaries** | Weixin / WeChat Claw / iLink group chats | Out of Scope | Official group capabilities unverified; not implemented or promised |
| **Boundaries** | On-device N100 & multi-account real Weixin acceptance | Pending | Verified on `linux/amd64` with mock I/O; field verification ongoing |

> [!WARNING]
> **Security Boundary**: The host checks tool access per ticket. With a separate `DEEPSEEK_API_KEY`, personal ticket workers can search and read public web pages. The sample profile excludes host shell, file and subagent tools. The underlying DSH permission preset remains `danger-full-access` and does **not** constitute an OS sandbox. Review [SECURITY.md](SECURITY.md) before exposing portals beyond localhost.

---

## Documentation

### Core Deployment & Architecture

| Document | Topic |
| --- | --- |
| [Context & Terminology](CONTEXT.md) | Canonical definitions for Member, Tenant, Platform Admin, Ticket, and Schedule |
| [Architecture Decisions](docs/conest/architecture.md) | Module boundaries, kernel extension points, and [Follow-Up Authorization](docs/conest/architecture.md#主动跟进授权接口) |
| [Weixin Main Runtime](docs/conest/weixin-runtime.md) | Source deployment, `hy4` / `hy4-flash` setup, web enrollment, personal portals, telemetry, and recovery |
| [Docker Deployment](docs/conest/docker.md) | `linux/amd64` container images, volumes, QR onboarding, reverse proxy, and upgrades |
| [Member Schedules](docs/conest/schedules.md) | Personal DM/web schedules, expiration, and recovery |
| [M0 Runbook](docs/conest/m0.md) | Weixin QR/PIN diagnostics, real DSH tool call checks, and troubleshooting |
| [N100 / WSL2 Field Notes](docs/conest/n100-wsl.md) | Confirmed hardware specs, private Node/pnpm toolchain installation, and build checks |
| [Security Policy](SECURITY.md) | Inherited execution permissions, tenant boundaries, and portal hardening |

### Extensions, Planning & Upstream Reference

| Document | Topic |
| --- | --- |
| [Feishu Smart Addressing](docs/conest/architecture.md#智能寻址) | Group identity verification (`identityOnly`), smart routing (`listen: smart`), and multi-bot coordination |
| [QQ Bot Integration](docs/conest/octop-qq.md) | QQ Open Platform setup via Octop Gateway, group addressing, and offline tests |
| [LAN Devices & Voice Terminal](docs/conest/lan-devices.md) | mDNS discovery, multi-tenant device registry, MCP tool bridge, and Android voice terminal |
| [Development Plan](docs/conest/development-plan.md) | Windows/WSL2 deployment plan, 10-member / 100-task design, and phased acceptance |
| [Upstream Provenance](docs/conest/provenance.md) | Exact upstream repository, commit history, and pinned toolchain versions |
| [Upstream DSH Docs & SETUP](SETUP.md) | Inherited `dsh-superagent` setup and numbered architecture guides ([000 Philosophy](docs/000-philosophy.md) – [008 Cookbook](docs/008-cookbook.md)), preserved as reference rather than CoNest commitments |

---

## Upstream Attribution & License

CoNest is built on [DeepSeek Harness](https://www.deepseek.com/en/harness/) [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype).

This repository remains licensed under the [MIT License](LICENSE), retaining the original copyright notice (`DeepSeek Harness Team, 2026`). All CoNest additions are released under the same MIT License. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party notices.
