/**
 * Full Merged End-to-End Test:
 *   Real Formula Video -> Real OpenBMB Vision (MiniCPM-V-4.7-1B + 35B-A3B)
 *   -> Real CoNest LAN Gateway (/lan/stream/formula + /lan/events/formula)
 *   -> Real CoNest Runtime (SQLite + Engine + Members + MasterAssessor + DshExecutor + PortalServer)
 *   -> Real OpenBMB LLM (MiniCPM5-15B-A2.5B) calling real registered CoNest Router/Worker tools
 *      (orchestrator_route + orchestrator_report) to perform feeding diagnosis & daily summary
 *   -> Verified via authenticated PortalServer HTTP (/t/<memberId>/api/formula/summary & /api/state)
 *      + cross-tenant isolation (Bob sees 0) + SQLite restart recovery!
 *
 * Reads ~/.config/conest/map.key strictly in memory; never logs or persists API keys.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Commands } from '../src/infra/commands.ts'
import {
  FormulaStreamSession,
  createOpenBmbFormulaProvider,
} from '../src/sources/formula.ts'

function arg(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined
}

const VIDEO = arg('--video')
if (!VIDEO) {
  console.error('Usage: node --experimental-transform-types scripts/formula-conest-e2e.mjs --video <path.mp4> [--map-key-file <path>]')
  process.exit(1)
}
const KEY_FILE = arg('--map-key-file') || process.env.CONEST_MAP_API_KEY_FILE || join(homedir(), '.config', 'conest', 'map.key')
const LLM_MODEL = arg('--llm-model') || 'MiniCPM5-15B-A2.5B'
const FPS = 2

assert(existsSync(VIDEO), `Video not found: ${VIDEO}`)
assert(existsSync(KEY_FILE), `OpenBMB MAP key file not found`)
const API_KEY = readFileSync(KEY_FILE, 'utf8').trim()

const WORK = mkdtempSync(join(tmpdir(), 'conest-formula-merged-e2e-'))
const STATE_DIR = join(WORK, 'state')
const FRAMES_DIR = join(WORK, 'frames')
const THUMBS_DIR = join(WORK, 'thumbs')
mkdirSync(STATE_DIR, { recursive: true })
mkdirSync(FRAMES_DIR, { recursive: true })
mkdirSync(THUMBS_DIR, { recursive: true })

// 1. Decode real user MP4 once at 2fps (448px) + 64x48 grayscale thumbnails for L0 motion score.
execFileSync('ffmpeg', [
  '-y', '-i', VIDEO, '-vf', `fps=${FPS},scale=448:-1`, '-q:v', '4',
  join(FRAMES_DIR, 'f_%04d.jpg'),
], { stdio: 'ignore' })
execFileSync('ffmpeg', [
  '-y', '-i', VIDEO, '-vf', `fps=${FPS},scale=64:48,format=gray`, '-f', 'image2', '-vcodec', 'rawvideo',
  join(THUMBS_DIR, 'g_%04d.raw'),
], { stdio: 'ignore' })

const allJpegs = readdirSync(FRAMES_DIR).sort().map(fn => readFileSync(join(FRAMES_DIR, fn)))
const allThumbs = readdirSync(THUMBS_DIR).sort().map(fn => readFileSync(join(THUMBS_DIR, fn)))
console.log(`Decoded real MP4: ${allJpegs.length} frames @ ${FPS}fps`)

function motionScore(prev, cur) {
  if (!prev || prev.length !== cur.length) return 100
  let s = 0
  for (let i = 0; i < cur.length; i++) s += Math.abs(cur[i] - prev[i])
  return Number(((s / cur.length) * (100 / 255)).toFixed(2))
}

function buildClip(rangesSec, startEpochMs) {
  const out = []
  let tCursor = 0
  let prev
  for (const [s0, s1] of rangesSec) {
    const i0 = Math.max(0, Math.round(s0 * FPS))
    const i1 = Math.min(allJpegs.length - 1, Math.round(s1 * FPS))
    for (let i = i0; i <= i1; i++) {
      const m = motionScore(prev, allThumbs[i])
      prev = allThumbs[i]
      out.push({ atMs: startEpochMs + Math.round(tCursor * 1000), jpeg: allJpegs[i], motion: m })
      tCursor += 1 / FPS
    }
  }
  return out
}

// 2. Real OpenBMB LLM driver (MiniCPM5-15B-A2.5B) calling CoNest's real registered Router & Worker tools.
async function callOpenBmbLlm(messages, tools) {
  const res = await fetch('https://api.modelbest.cn/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: LLM_MODEL,
      temperature: 0.1,
      max_tokens: 800,
      stream: false,
      messages,
      tools,
      tool_choice: 'required',
    }),
  })
  if (!res.ok) throw new Error(`OpenBMB LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  return json.choices?.[0]?.message
}

const ROUTER_TOOL_SPEC = [{
  type: 'function',
  function: {
    name: 'orchestrator_route',
    description: '将来自松果CAM 的冲奶事件受理为 CoNest 个人工单，交由后台执行诊断汇总和记录。',
    parameters: {
      type: 'object',
      properties: {
        decisions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['accept'] },
              trigger_id: { type: 'string' },
              title: { type: 'string', description: '简短中文工单标题，含时间与奶粉克数' },
              worktree_name: { type: 'string', description: '1-3个小写英文短词用连字符连接，例如 formula-log' },
              acknowledgement: { type: 'string', description: '一句简短中文确认' },
              turn_revision: { type: 'integer' },
            },
            required: ['kind', 'trigger_id', 'title', 'worktree_name', 'acknowledgement'],
          },
        },
      },
      required: ['decisions'],
    },
  },
}]

const WORKER_TOOL_SPEC = [{
  type: 'function',
  function: {
    name: 'orchestrator_report',
    description: '完成冲奶事件诊断汇总后向 CoNest 提交最终结构化报告并结单。',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['ready'] },
        summary: {
          type: 'string',
          description: '最终诊断汇总中文报告，必须明确写清：1) 冲奶日期时间；2) 本次冲奶克数(g)与勺数；3) 今日累计冲奶次数与总克数及距上次间隔；4) 数据质量诊断（置信度/视觉提示，严禁医疗或改配比建议）。',
        },
      },
      required: ['state', 'summary'],
    },
  },
}]

function bootRealRuntime(stateDir, provider) {
  const dbPath = join(stateDir, 'orchestrator.sqlite')
  if (!existsSync(dbPath)) {
    const seeded = new Store(dbPath)
    seeded.saveSettings(SettingsSchema.parse({
      ...seeded.settings(),
      sources: { github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} } },
    }))
    seeded.close()
  }

  const agents = new Map()
  const sessionTools = new Map()
  const llmCalls = []
  const pendingTurns = new Set()
  const ctx = new Context()
  const noop = () => () => {}

  async function runAgentTurn(sessionId, message) {
    const text = message.content.map(b => b.type === 'text' ? b.text : '').join('')
    const regTools = sessionTools.get(sessionId)
    if (!regTools) return
    const isWorker = regTools.has('orchestrator_report')

    if (!isWorker) {
      let card
      try { card = JSON.parse(text) } catch { return }
      if (card.kind !== 'candidate') return
      const turn = card.private_turn
      const triggerId = turn ? turn.messages.at(-1).trigger_id : card.trigger_id
      const rev = turn?.revision

      const t0 = Date.now()
      const reply = await callOpenBmbLlm([
        {
          role: 'system',
          content:
            '你是 CoNest 成员私密路由助手。收到松果CAM 发来的冲奶自主感知事件后，必须调用 orchestrator_route 将其 accept 为个人记录工单。' +
            `请严格填入 trigger_id="${triggerId}"` + (rev ? ` 和 turn_revision=${rev}` : '') + '，worktree_name 使用 formula-log。',
        },
        { role: 'user', content: text },
      ], ROUTER_TOOL_SPEC)
      llmCalls.push({ role: 'router', model: LLM_MODEL, ms: Date.now() - t0 })
      const tc = reply?.tool_calls?.[0]
      assert(tc && tc.function.name === 'orchestrator_route', `Router LLM did not call orchestrator_route: ${JSON.stringify(reply)}`)
      const args = JSON.parse(tc.function.arguments)
      for (const dec of args.decisions ?? []) {
        dec.trigger_id = triggerId
        if (rev) dec.turn_revision = rev
        if (!/^[a-z]+(?:-[a-z0-9]+){0,3}$/.test(dec.worktree_name || '')) dec.worktree_name = 'formula-log'
      }
      const routeTool = regTools.get('orchestrator_route')
      const out = await routeTool.execute(args, { signal: new AbortController().signal })
      console.log(`  [CoNest Router/${LLM_MODEL}] orchestrator_route ->`, JSON.stringify(out).slice(0, 180))
      return
    }

    // Worker session: diagnose & summarize the formula event with real OpenBMB LLM and call orchestrator_report!
    const t0 = Date.now()
    const reply = await callOpenBmbLlm([
      {
        role: 'system',
        content:
          '你是 CoNest 个人喂养记录与事件诊断汇总助手。请根据收到的松果CAM 冲奶事件与当日历史，调用 orchestrator_report(state="ready", summary=...) 完成正式记录。' +
          'summary 必须简洁清晰地包含：1) 冲奶日期时间；2) 本次冲奶克数(g)及对应勺数(每勺30g)；3) 当日累计冲奶次数、当日总克数与距上次间隔；4) 事件质量诊断（如置信度高/有视觉提示请说明）。严格只做客观记录与数据诊断，严禁给出医疗诊断或配比修改建议。',
      },
      { role: 'user', content: text },
    ], WORKER_TOOL_SPEC)
    llmCalls.push({ role: 'worker', model: LLM_MODEL, ms: Date.now() - t0 })
    const tc = reply?.tool_calls?.[0]
    assert(tc && tc.function.name === 'orchestrator_report', `Worker LLM did not call orchestrator_report: ${JSON.stringify(reply)}`)
    const args = JSON.parse(tc.function.arguments)
    const reportTool = regTools.get('orchestrator_report')
    const out = await reportTool.execute({ state: 'ready', summary: args.summary, human_action: null }, { signal: new AbortController().signal })
    console.log(`  [CoNest Worker/${LLM_MODEL}] orchestrator_report ->`, JSON.stringify(out).slice(0, 180))
    console.log(`  [诊断汇总正文] ${args.summary}`)
  }

  ctx.reflect.provide('agents', agents)
  ctx.reflect.provide('llm', { resolveCallConfig: async v => v })
  ctx.reflect.provide('sessionController', {
    create: async ({ sessionId, agentPreset }) => {
      if (agents.has(sessionId)) return
      const actx = new Context()
      const reg = new Map()
      sessionTools.set(sessionId, reg)
      actx.reflect.provide('tools', {
        register: t => { reg.set(t.name, t); return () => reg.delete(t.name) },
        get: () => undefined,
        restrict: noop,
        guard: noop,
      })
      actx.reflect.provide('skills', { register: noop })
      actx.reflect.provide('systemPrompt', { section: noop })

      const inbox = { nextTurn: [], nextStep: [] }
      const session = { id: sessionId, header: { agentPreset }, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} }
      let status = 'idle'
      const deliver = () => message => {
        const agent = agents.get(sessionId)
        status = 'running'
        ctx.emit('agent/status', { agent, status: 'running' })
        ctx.emit('agent/inbox/claimed', { agent, message, turn: 1 })
        ctx.emit('session/event', session, { type: 'user/message', data: message })
        const p = runAgentTurn(sessionId, message).catch(err => {
          console.error(`Turn error (${sessionId}):`, err)
          throw err
        }).finally(() => {
          status = 'idle'
          ctx.emit('agent/status', { agent, status: 'idle' })
          pendingTurns.delete(p)
        })
        pendingTurns.add(p)
      }
      agents.set(sessionId, {
        id: sessionId, ctx: actx, get status() { return status }, set status(v) { status = v },
        inbox, followup: deliver(), steer: deliver(), inject: () => {}, cancel: () => {},
        session, options: {}, model: { select: () => {} }, whenIdle: () => Promise.resolve(),
      })
    },
    selectModel: async () => {},
    resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
    rename: async () => {},
  })
  ctx.reflect.provide('sessionQuery', { observeSession: async () => ({ events: [], [Symbol.dispose]: () => {} }) })
  ctx.reflect.provide('sessionPersistence', { flush: async () => {}, open: async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }) })
  ctx.reflect.provide('workspaceRegistry', { create: async cwd => ({ id: cwd }) })
  ctx.reflect.provide('permissionPresets', { set: () => {} })
  ctx.reflect.provide('subprocess', { spawn: () => ({ done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } }) })
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port: 0, register: noop })
  ctx.reflect.provide('jobs', { list: () => [], wait: async () => ({}), kill: () => 'requested', events: { subscribe: noop } })
  ctx.reflect.provide('subagents', { waitForChildren: async () => ({}), list: () => [], spawn: async () => '' })
  Commands.prototype.gh = async () => ({})
  Commands.prototype.lark = async () => ({ users: [], has_more: false })

  const runtime = new Runtime(ctx, {
    stateDir,
    promptMaxChars: { get: () => 200_000, set: () => {} },
    admissionContextMaxPages: { get: () => 10, set: () => {} },
    admissionContextTimeoutMs: { get: () => 15_000, set: () => {} },
    requireFollowUpApproval: false,
    portal: { host: '127.0.0.1', port: 0 },
    lan: { host: '127.0.0.1', port: 0, advertise: false },
  }, () => {}, {
    privateTurnTiming: { quietMs: 0 },
    formulaProvider: provider,
  })

  async function drainAll() {
    for (let i = 0; i < 12; i++) {
      await runtime.pump()
      await runtime.idle()
      if (pendingTurns.size) {
        await Promise.all([...pendingTurns])
        continue
      }
      break
    }
  }
  return { runtime, drainAll, llmCalls }
}

async function loginPortal(origin, memberId, invite) {
  const res = await fetch(`${origin}/t/${memberId}/api/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-conest-request': '1', origin },
    body: JSON.stringify({ invite }),
  })
  assert.equal(res.status, 200)
  return (res.headers.get('set-cookie') ?? '').split(';')[0]
}

const visionProvider = createOpenBmbFormulaProvider({ apiKey: API_KEY })

try {
  // === BOOT 1: Full Merged Test (Event 1 via /lan/stream/formula + Event 2 via autonomous /lan/events/formula) ===
  const { runtime, drainAll, llmCalls } = bootRealRuntime(STATE_DIR, visionProvider)
  let alice
  let bobSum
  try {
    await runtime.ready
    assert(runtime.configured(), `Runtime setup not configured: ${JSON.stringify(runtime.setupProblem)}`)
    const lanPort = runtime.lanGateway.port
    const portalOrigin = runtime.portalServer.origin

    alice = runtime.portal.create('Alice')
    const bob = runtime.portal.create('Bob')
    const aliceCookie = await loginPortal(portalOrigin, alice.member.id, alice.invite)
    const bobCookie = await loginPortal(portalOrigin, bob.member.id, bob.invite)

    let paired
    const pairReq = runtime.devices.requestPairing({
      name: '育儿台松果CAM',
      surfaces: ['pineacam'],
      onPaired: r => { paired = r },
    })
    runtime.devices.claimForMember(alice.member.id, pairReq.code)

    const today = new Date()
    const morningMs = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 9, 15, 0).getTime()
    const noonMs = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12, 20, 0).getTime()

    // --- EVENT 1: Continuous 2fps stream of real 3-scoop MP4 -> /lan/stream/formula ---
    console.log('\n=== [1/2] 持续视频流推流 (真实3勺原片 09:15) -> CoNest /lan/stream/formula ===')
    const clip1 = buildClip([[0, 41]], morningMs)
    let ev1
    for (const frame of clip1) {
      const r = await fetch(`http://127.0.0.1:${lanPort}/lan/stream/formula`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${paired.token}`,
          'content-type': 'image/jpeg',
          'x-conest-timestamp-ms': String(frame.atMs),
          'x-conest-motion': String(frame.motion),
        },
        body: frame.jpeg,
      })
      assert.equal(r.status, 200)
      const d = await r.json()
      if (d.event) ev1 = d.event
    }
    const flush1 = await (await fetch(`http://127.0.0.1:${lanPort}/lan/stream/formula/flush`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${paired.token}` },
    })).json()
    if (flush1.event) ev1 = flush1.event
    assert(ev1 && ev1.formulaGrams === 90 && ev1.scoopCount === 3, `Expected 90g (3 scoops), got ${JSON.stringify(ev1)}`)
    console.log(`  CAM/OpenBMB 感知完成: ${ev1.localTime} · ${ev1.formulaGrams}g (${ev1.scoopCount}勺)`)
    await drainAll()

    // --- EVENT 2: Autonomous CAM perception on real 2-scoop clip -> /lan/events/formula ---
    console.log('\n=== [2/2] CAM 自主感知 (真实2勺片段 12:20) -> 主动上报 CoNest /lan/events/formula ===')
    let perceived2
    const camLocalSession = new FormulaStreamSession({
      deviceId: paired.deviceId,
      deviceName: '育儿台松果CAM',
      provider: visionProvider,
      gramsPerScoop: 30,
      onEvent: e => { perceived2 = e },
    })
    for (const frame of buildClip([[6, 20.5], [24, 32]], noonMs)) {
      await camLocalSession.pushFrame(frame)
    }
    await camLocalSession.flush()
    assert(perceived2 && perceived2.formulaGrams === 60 && perceived2.scoopCount === 2, `Expected 60g (2 scoops), got ${JSON.stringify(perceived2)}`)
    console.log(`  CAM 端自主感知完成: ${perceived2.localTime} · ${perceived2.formulaGrams}g (${perceived2.scoopCount}勺)，上报 CoNest...`)

    const push2 = await fetch(`http://127.0.0.1:${lanPort}/lan/events/formula`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${paired.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        eventId: perceived2.eventId,
        startedAt: perceived2.startedAt,
        endedAt: perceived2.endedAt,
        scoopCount: perceived2.scoopCount,
        gramsPerScoop: perceived2.gramsPerScoop,
        confidence: perceived2.confidence,
        audited: perceived2.audited,
        ...(perceived2.brandHint ? { brandHint: perceived2.brandHint } : {}),
        ...(perceived2.uncertaintyNote ? { uncertaintyNote: perceived2.uncertaintyNote } : {}),
        frameCount: perceived2.frameCount,
        scoops: perceived2.scoops,
      }),
    })
    assert.equal(push2.status, 202)
    const push2Json = await push2.json()
    assert.equal(push2Json.dailySummary.cumulativeCount, 2)
    assert.equal(push2Json.dailySummary.cumulativeGrams, 150)
    await drainAll()

    // --- VERIFY PORTAL API (Alice sees both completed diagnoses & 150g total; Bob sees 0) ---
    const aliceSum = await (await fetch(`${portalOrigin}/t/${alice.member.id}/api/formula/summary`, {
      headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
    })).json()
    const aliceState = await (await fetch(`${portalOrigin}/t/${alice.member.id}/api/state`, {
      headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
    })).json()
    bobSum = await (await fetch(`${portalOrigin}/t/${bob.member.id}/api/formula/summary`, {
      headers: { cookie: bobCookie, 'x-conest-request': '1', origin: portalOrigin },
    })).json()

    assert.equal(aliceSum.todayCount, 2)
    assert.equal(aliceSum.todayGrams, 150)
    assert.equal(aliceSum.events.length, 2)
    assert(aliceSum.events.every(e => e.ticketStage === 'completed' && e.diagnosisSummary && e.diagnosisSummary.length > 10),
      `Expected completed diagnosis summaries, got ${JSON.stringify(aliceSum.events)}`)
    assert.equal(aliceState.tasks.length, 2)
    assert(aliceState.tasks.every(t => t.ended === 'completed'))
    assert.equal(bobSum.totalEvents, 0)
    assert.equal(bobSum.events.length, 0)
  } finally {
    await runtime.stop()
  }

  // === BOOT 2: SQLite Restart Recovery Check ===
  const { runtime: runtime2 } = bootRealRuntime(STATE_DIR, visionProvider)
  let persisted
  try {
    await runtime2.ready
    persisted = runtime2.formulaIngress.memberSummary(alice.member.id)
    assert.equal(persisted.todayCount, 2)
    assert.equal(persisted.todayGrams, 150)
    assert(persisted.events.every(e => e.ticketStage === 'completed' && e.diagnosisSummary))
  } finally {
    await runtime2.stop()
  }

  console.log('\n=== MERGED CONEST + OPENBMB E2E REPORT ===')
  console.log(JSON.stringify({
    ok: true,
    visionModels: ['MiniCPM-V-4.7-1B', 'MiniCPM-V-4.7-35B-A3B'],
    conestLlmModel: LLM_MODEL,
    llmCalls,
    todayDate: persisted.todayDate,
    todayCount: persisted.todayCount,
    todayGrams: persisted.todayGrams,
    bobIsolatedCount: bobSum.totalEvents,
    restartRecovered: true,
    records: persisted.events.map(e => ({
      localTime: e.localTime,
      formulaGrams: e.formulaGrams,
      scoopCount: e.scoopCount,
      confidence: e.confidence,
      ticketStage: e.ticketStage,
      ticketTitle: e.ticketTitle,
      diagnosisSummary: e.diagnosisSummary,
    })),
  }, null, 2))
} finally {
  try { rmSync(WORK, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
}
