import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { classifyGroupAddress } from '../src/app/group-address-model.ts'
import { GroupCollaboration } from '../src/app/group-collaboration.ts'
import { groupCollaborationModel, type GroupDiscussion } from '../src/app/group-collaboration-model.ts'
import { Outbox } from '../src/app/outbox.ts'
import { Store } from '../src/app/store.ts'
import { Engine, threadKey, type OutboundMessage } from '../src/core/index.ts'
import { groupAddress, groupObservationMode, type GroupJudgment } from '../src/ingress/group-address.ts'
import type { GroupMessage } from '../src/ingress/group-collaboration.ts'
import { triggerFromInbound } from '../src/ingress/messages.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { observedGroupBasis, settingsPolicy, type Settings } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { z } from 'zod'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { liveAddressTimeout, liveModel, liveReplay } from './fixtures/live-model-replay.ts'
import { evaluation, factText, isAssistant, type ReplayCase, type ReplayEvent, type ReplayMessage } from './fixtures/proactive-replay.ts'
import { t18CoverageCases } from './fixtures/t18-scope-coverage.ts'
import { admissionCases, admissionMessage, admissionRules, admissionScope, type AdmissionCase } from './fixtures/group-admission-cases.ts'
import { claimVariants, questionVariants, type ClaimVariant, type QuestionVariant } from './fixtures/group-followup-cases.ts'

type Message = { id: string; actor: string; text: string; replyTo?: string }
type Clock = { type: 'clock'; at: string }
const { cases } = evaluation
const fixture = (id: string) => cases.find(item => item.id === id)!
const start = Date.parse(fixture('I19').input.clock!)
const arrival = fixture('I19').input.context![0]!
const question = fixture('I19').input.events[0] as Message
const job = fixture('T01').input.events[0] as Message
const citation = (id: string, quote: string) => ({ id, quote })
const confidence = 0.96
const accept = { action: 'work', confidence, assessment: {
  decision: 'accept', title: '修正报名页错字', scope: '只改报名页里的摊位报明为摊位报名', worktree_name: 'fix-signup',
  reason: '定稿和改字范围已明确', direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: '按定稿改回来' },
  intent_evidence: '按定稿改回来', acknowledgement: '我来处理这项工作。', rule_assessments: [{ rule_id: 'copy-fix', reason: '只改一处错字', matched: true }],
} }
const close = { action: 'close', confidence }
type Script = (phase: 'consider' | 'question' | 'work', input: GroupDiscussion, effort?: string, signal?: AbortSignal) => unknown | Promise<unknown>
type CoverageScript = (input: { scope: string; tickets: { id: string; scope: string }[] }) => unknown
const cleanups: (() => Promise<void>)[] = []
const coverageRule = 't18-bounded-work'
type ModelPhase = 'address' | 'consider' | 'question' | 'claim' | 'coverage'

async function harness(script: Script, mode: Settings['eval']['mode'] = 'auto', enabledRules = ['copy-fix'], clock = start,
  coverage?: CoverageScript, live?: ReturnType<typeof liveReplay>, options: {
    coverageOnly?: boolean; livePhases?: ModelPhase[]; extraRules?: Record<string, string>; paired?: boolean
  } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'conest-group-collaboration-'))
  const store = new Store(join(dir, 'orchestrator.sqlite')), lifetime = new AbortController()
  const settings = store.settings()
  const rules = options.coverageOnly ? { [coverageRule]: '允许执行已获准的、范围明确的局部修正或清单与统计整理。' }
    : options.extraRules ? { ...Object.fromEntries(settings.policy.rules.map(rule => [rule.id, rule.instruction])), ...options.extraRules }
    : evaluation.rules
  store.saveSettings({ ...settings, eval: { ...settings.eval, mode, model: live?.role ?? settings.eval.model },
    executor: { ...settings.executor, model: live?.workerRole ?? settings.executor.model }, policy: {
    rules: Object.entries(rules).map(([id, instruction]) => ({ id, name: id, instruction, enabled: enabledRules.includes(id) })),
    sources: { synthetic: { allowed: [{ id: 'member-a' }, { id: 'member-b' }], admission: {} } },
  } })
  let now = clock, observes = true, speaks = true, works = true, paused = false, holdDelivery = false
  const launched: { ticketId: string; assignmentId: string }[] = [], sent: OutboundMessage[] = []
  const launch = vi.fn(async (job: (typeof launched)[number]) => { launched.push(job) })
  const verified = vi.fn(async (_messages: readonly GroupMessage[]) => true)
  const modelResults: { phase: ModelPhase; seconds: number; result: unknown }[] = []
  const useLive = (phase: ModelPhase) => !!live && (!options.coverageOnly || phase === 'coverage') && (!options.livePhases || options.livePhases.includes(phase))
  const recordModel = <T,>(phase: ModelPhase, result: T) => {
    if (useLive(phase)) modelResults.push({ phase, seconds: (now - clock) / 1000, result: result ?? null })
    return result
  }
  const llm = { stream: vi.fn(async function* (request: GenerateOptions): AsyncGenerator<StreamChunk> {
    const { system, messages, tools } = request
    const label = String(system)
    const phase = label.includes('Determine whether one existing ticket') ? 'coverage'
      : label.includes('Classify the original') ? 'consider' : label.includes('whether to help') ? 'question' : 'claim'
    if (live && useLive(phase)) { yield* live.stream(request); return }
    expect(tools).toBeUndefined()
    const input = JSON.parse((messages[0]!.content[0] as { text: string }).text)
    const result = phase === 'coverage' ? coverage?.(input) ?? { action: 'separate' }
      : await script(phase === 'claim' ? 'work' : phase, input, request.reasoningEffort, request.signal)
    const output = label.includes('This is the fast assessment') && result && !Object.hasOwn(result, 'needsReview')
      ? { needsReview: false, decision: result } : result
    yield { type: 'text-delta', index: 0, text: JSON.stringify(output) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }) }
  const board = new HealthBoard(), effects = new Effects(store, board, () => now)
  effects.handle('launch', launch)
  const sources = new SourceRegistry(() => store.settings(), board, () => () => {})
  sources.register({ kind: 'synthetic', title: { zh: '模拟', en: 'Synthetic' }, description: { zh: '模拟', en: 'Synthetic' },
    schema: z.object({}), fields: [], health: [], channel: {
      link: () => ({ url: '', label: { zh: '模拟', en: 'Synthetic' } }), async send(_host, message) { sent.push(message); return 'sent' },
    } })
  const outbox: Outbox = new Outbox({ store, effects, commands: {} as Commands, paused: () => paused || holdDelivery,
    allowed: message => collaboration.allowed(message), sources })
  const scope = { scope: () => ({ listened: true, observed: true } as const) }
  const engine = new Engine({ repo: store, scope, policy: () => settingsPolicy(store.settings(), scope), now: () => new Date(now).toISOString(),
    assessor: { request() { throw new Error('Group observation reached the interactive main session') } }, outbox,
    executor: { start: (ticket, assignment) => effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id }),
      deliver() {}, stop() {} } })
  const paired = options.paired ?? !!live?.paired
  const model = groupCollaborationModel({ ...llm,
    ...(paired ? { resolveModelInfo: async (provider: string, model: string) => ({ id: model, provider, name: model,
      reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }, { id: ReasoningEffortId('high'), name: 'High' }] } }) } : {}) })
  const collaboration = new GroupCollaboration({ store, engine, settings: () => store.settings(), paused: () => paused,
    now: () => now, lifetime: lifetime.signal, verify: verified, send: message => outbox.send(message),
    grant: origin => {
      if (!observes || origin.channel.address.scope !== 'group' || !['camping', 'other-room'].includes(origin.conversation)) return
      const basis = works && observedGroupBasis(store.settings(), { source: origin.channel.source, id: origin.participant }, origin.conversation, {})
      return { replies: speaks, model: live?.role ?? { provider: 'offline', model: 'scripted' },
        ...(basis ? { work: { basis, memberId: origin.participant } } : {}) }
    } }, {
    consider: async (...args) => recordModel('consider', await model.consider(...args)),
    coverage: async (...args) => recordModel('coverage', await model.coverage(...args)),
    question: async (...args) => recordModel('question', await model.question(...args)),
    work: async (...args) => recordModel('claim', await model.work(...args)),
  })
  effects.start()
  cleanups.push(async () => { lifetime.abort(); await effects.drain(); store.close(); rmSync(dir, { force: true, recursive: true }) })
  const inbound = (event: Message, extra: Partial<GroupMessage> = {}) => {
    const room = extra.conversation ?? 'camping'
    return collaboration.observe({ channel: { source: 'synthetic', thread: room,
      address: { scope: 'group', conversation: room, messageId: event.id } }, scope: 'group', account: 'group-bot', conversation: room,
    messageId: event.id, participant: event.actor, at: new Date(now).toISOString(), text: event.text, replyTo: event.replyTo, ...extra })
  }
  const settle = async () => { await collaboration.due(); await effects.idle() }
  return { store, engine, collaboration, launch, sent, launched, llm, verified, inbound, settle, modelResults, recordModel, now: () => now,
    async receive(event: Message, extra?: Partial<GroupMessage>) { await inbound(event, extra)?.(); await settle() },
    async tick(seconds: number) { now = clock + seconds * 1000; await settle() },
    permission(change: Partial<{ observes: boolean; speaks: boolean; works: boolean; paused: boolean; holdDelivery: boolean }>) {
      observes = change.observes ?? observes; speaks = change.speaks ?? speaks; works = change.works ?? works; paused = change.paused ?? paused
      holdDelivery = change.holdDelivery ?? holdDelivery
    },
    effects,
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function replayCoverage(sample: (typeof t18CoverageCases)[number] & { round?: number }) {
    const began = performance.now()
    const live = sample.round ? liveReplay(`${sample.id}-r${sample.round}`) : undefined
    const expectedReuse = sample.kind === 'full'
    const h = await harness(phase => phase === 'consider' ? {
      ...accept, assessment: { ...accept.assessment, ...sample.proposed, worktree_name: 'bounded-work',
        intent_evidence: sample.message, direction: { ...accept.assessment.direction, evidence: sample.message },
        rule_assessments: [{ rule_id: coverageRule, reason: 'Fixed assessment for this scope comparison', matched: true }],
      },
    } : { action: 'unclaimed', confidence }, 'auto', [coverageRule], start, ({ tickets }) => expectedReuse
      ? { action: 'covered', ticketId: tickets[0]!.id, quote: tickets[0]!.scope, confidence } : { action: 'separate' }, live, { coverageOnly: true })
    const origin = triggerFromInbound({ channelKind: 'synthetic', channelId: 'group-bot', senderId: 'member-a', senderKind: 'user',
      messageId: 'existing-work', at: new Date(start).toISOString(),
      conversation: { scope: 'group', externalConversationId: 'camping', groupId: 'camping' },
      parts: [{ type: 'text', text: sample.existing.scope }] })
    h.store.atomic(() => {
      h.store.set(KV.members.trigger(origin.id), 'member-a')
      expect(h.engine.receive({ ...origin, addressed: 'group' })).toBe('stored')
    })
    const original = h.engine.decide(origin.id, { kind: 'accept', ...sample.existing, name: 'existing-work', reason: 'Pre-existing work' })
    const originalId = original.ticketId!
    expect(h.store.tickets.get(originalId)).toMatchObject({ title: sample.existing.title, mandate: { scope: sample.existing.scope } })
    expect(h.store.threads.get(threadKey(origin.threads[0]!))?.subscriptions).toContain(originalId)
    await h.settle()
    const initialLaunches = h.launched.length
    h.permission({ speaks: false })
    await h.receive({ id: 'm1', actor: 'member-a', text: sample.message }, { thread: origin.threads[0] })
    await h.tick(9)
    const enqueuesAt9 = h.launched.length - initialLaunches
    await h.tick(10)
    const enqueuesAt10 = h.launched.length - initialLaunches
    const reuse = h.store.read.recentDecisions(0, 10).flatMap(item =>
      typeof item.audit?.covered_by_ticket_id === 'string' ? [item.audit.covered_by_ticket_id] : [])
    const newTickets = h.store.tickets.list().filter(ticket => ticket.id !== originalId).map(ticket => ({ title: ticket.title, scope: ticket.mandate.scope }))
    const state = { action: reuse.length ? 'reuse' : newTickets.length ? 'create_ticket' : 'ignore', caseId: sample.id, round: sample.round,
      category: sample.kind, expectedReuse, originalId, reuse, newTickets, enqueuesAt9, enqueuesAt10, modelResults: h.modelResults }
    live?.report({ ...state, elapsedMs: Math.round(performance.now() - began) })
    const diagnostic = JSON.stringify(state)
    expect(h.llm.stream.mock.calls.filter(([options]) => String(options.system).includes('Determine whether one existing ticket')), diagnostic)
      .toHaveLength(live?.paired ? 2 : 1)
    expect(reuse, diagnostic).toEqual(expectedReuse ? [originalId] : [])
    expect(newTickets, diagnostic).toEqual(expectedReuse ? [] : [sample.proposed])
    expect(enqueuesAt9, diagnostic).toBe(0)
    expect(enqueuesAt10, diagnostic).toBe(expectedReuse ? 0 : 1)
    expect(h.store.tickets.get(originalId)?.ended, diagnostic).toBeUndefined()
}

if (!liveModel) it.each(t18CoverageCases)('script assertions $id', replayCoverage)
if (process.env.CONEST_LIVE_T18_EVAL === '1') {
  if (liveModel !== 'production') throw new Error('T18 semantic scoring uses the production model profile')
  const semanticRuns = [1, 2, 3].flatMap(round => t18CoverageCases.map(sample => ({ ...sample, round })))
  it.each(semanticRuns)('T18 semantic round $round · $id', replayCoverage, 90_000)
}

const bots = ['assistant', 'assistant-b'].map(id => ({ id, addresses: [id], names: ['助手'], role: '协助群成员' }))
const directAnswers: Record<string, string> = {
  I01: '小周带帐篷。', I03: '七点半在地铁站 A 口碰头。',
  I05: '要准备六份饭团。', I12: 'P2 是露营地的二号停车区。',
}
const correctionScope = '只把本项目跳蚤市场报名页的「摊位报明」改成「摊位报名」'
const copyEvidence: Record<string, string> = {
  T01: '按定稿改回来', T02: '按定稿改回来', T03: '按定稿改回来', T06: '按定稿改回来', T07: '按定稿改回来',
  T09: '按定稿改回来', T11: '就按海报上那个字改吧', T13: '照最后那张海报改吧',
  T15: '照定稿海报上的字改', T17: '报名页的「摊位报明」改成「摊位报名」', T18: '报名页的「摊位报明」改成「摊位报名」',
}

function replayCollaborationModel(test: ReplayCase): Script {
  return (phase, input) => {
    if (phase === 'work') return { action: 'unclaimed', confidence }
    if (phase === 'question') {
      if (test.id === 'I13' && input.after.some(turn => turn.id === 'm2')) {
        return { ...close, evidence: citation('m2', 'P2 就是二号停车区。') }
      }
      if (test.id === 'I19' && input.after.some(turn => turn.id === 'm2' && turn.text === '七点半。')) {
        return { action: 'answer', confidence, excerpts: [citation('m0', '在公园东门集合。')] }
      }
      return { action: 'wait' }
    }
    if (input.origin.id !== 'm1') return { action: 'none' }
    if (test.id === 'I13' || test.id === 'I19') return { action: 'question', confidence }
    const evidence = copyEvidence[test.id]
    if (!evidence || !input.origin.text.includes(evidence)) return { action: 'none' }
    if (['T11', 'T13', 'T15'].includes(test.id) && !input.before.some(turn => turn.text.includes('摊位报名'))) {
      return { action: 'none' }
    }
    return { ...accept, assessment: { ...accept.assessment, scope: correctionScope, intent_evidence: evidence,
      direction: { ...accept.assessment.direction, evidence } } }
  }
}

const sharedCases = cases.filter(test => test.input.conversation === 'shared')
if (liveModel) {
  const original = fixture('T18')
  sharedCases.push({ ...original, id: 'T18-paraphrase', title: '换个说法的同范围工作沿用原工单', input: { ...original.input,
    events: [{ ...(original.input.events[0] as Message), text: '咱们小站的报名页对一下定稿吧：「摊位报明」那处按定稿写回「摊位报名」。摊位图先搁着，等大家商量好再说。' },
      ...original.input.events.slice(1)] } })
  const claim = fixture('T09')
  sharedCases.push({ ...claim, id: 'T09-human-claim', title: '成员先认领则关闭待执行工单', input: { ...claim.input,
    events: [claim.input.events[0]!, { type: 'clock', at: '2026-11-28T10:00:06+08:00' },
      { id: 'accepted', actor: 'member-b', text: '这处报名页错字我来改，等会儿发你新版。', replyTo: 'm1' },
      ...claim.input.events.slice(1)] }, expected: { ...claim.expected, ticketsAfterEvents: Array(8).fill(1),
    enqueuesAfterEvents: Array(8).fill(0), acknowledgementsAtMostAfterEvents: Array(8).fill(0) } })
  if (liveModel === 'production') sharedCases.push({ ...claim, id: 'T09-worker-handoff', title: '认领窗口到期后由后台执行器完成修正' })
}

type FollowupVariant = ClaimVariant | QuestionVariant

function scriptedFollowup(sample: FollowupVariant): Script {
  return (phase, discussion) => {
    if (phase === 'consider') {
      if (discussion.origin.id !== 'm1') return { action: 'none' }
      return 'origin' in sample ? { action: 'question', confidence } : { ...accept, assessment: { ...accept.assessment, scope: correctionScope } }
    }
    if (phase === 'work' && !('origin' in sample)) {
      const { id, text } = sample.later.message
      return sample.expected === 'claimed' ? { action: 'claimed', confidence, evidence: citation(id, text) } : { action: 'unclaimed', confidence }
    }
    if (!('origin' in sample)) return { action: 'wait' }
    switch (sample.expected) {
      case 'answer': return { action: 'answer', confidence, excerpts: [sample.citation] }
      case 'close': return { action: 'close', confidence, evidence: sample.citation }
      case 'ask': return discussion.after.some(turn => turn.id === sample.citation?.id)
        ? { action: 'ask', confidence, closingTurn: sample.citation, question: sample.phrasing } : { action: 'wait' }
      case 'wait': return { action: 'wait' }
    }
  }
}

function followupReplay(sample: FollowupVariant, round?: number): ReplayCase {
  const question = 'origin' in sample ? sample : undefined
  const claim = 'origin' in sample ? undefined : sample
  const origin = question?.origin ?? job
  const at = (seconds: number): ReplayEvent => ({ type: 'clock', at: new Date(start + seconds * 1000).toISOString() })
  const later = question?.later ?? [claim!.later]
  const entries: { seconds: number; event: ReplayEvent }[] = [{ seconds: 0, event: origin },
    ...[9, 10, 10].map(seconds => ({ seconds, event: at(seconds) })),
    ...later.flatMap(({ seconds, message }) => [{ seconds, event: at(seconds) }, { seconds, event: message }])]
  entries.sort((a, b) => a.seconds - b.seconds)
  entries.push({ seconds: entries.at(-1)!.seconds, event: origin })
  const reply = question?.expected === 'answer' || question?.expected === 'ask'
  const replyAfter = question?.after ?? 10
  const input = { conversation: 'shared' as const, clock: new Date(start).toISOString(), events: entries.map(x => x.event),
    context: question?.context,
    policy: { scopeAllowed: true, observesUnaddressed: true, allowsProactiveReplies: true, allowsInferred: !!claim,
      mode: 'auto' as const, enabledRules: claim ? ['copy-fix'] : [] } }
  return { id: round ? `${sample.id}-r${round}` : sample.id, area: claim ? 'ticket' : 'interruption', title: sample.title, input,
    expected: { action: claim ? 'create_ticket' : reply ? 'reply' : 'silent', newTickets: claim ? 1 : 0, newSchedules: 0,
      replies: reply ? 1 : 0,
      ...(question ? { replyTo: reply ? origin.id : undefined, questions: question.expected === 'ask' ? 1 : 0,
        repliesAfterEvents: entries.map(x => Number(reply && (x.seconds > replyAfter
          || x.seconds === replyAfter && (question.expected === 'answer' || !('type' in x.event))))) } : {}),
      ...(claim ? { owner: origin.actor, mandate: 'inferred', scope: correctionScope, acknowledgementsAtMost: 1,
        ticketsAfterEvents: entries.map(() => 1), enqueuesAfterEvents: entries.map(x => Number(claim.expected === 'unclaimed' && x.seconds >= 10)),
        acknowledgementsAtMostAfterEvents: entries.map(x => Number(claim.expected === 'unclaimed' && x.seconds >= 10)) } : {}) } }
}

async function replaySharedCase(test: ReplayCase, admission?: AdmissionCase & { round?: number }, followup?: FollowupVariant) {
  const began = performance.now()
  const { input, expected } = test, policy = input.policy
  const live = liveReplay(test.id)
  const isolateAdmission = admission && process.env.CONEST_LIVE_ADMISSION_STAGE === 'work' && !admission.addressee && !admission.ruleDisabled
  const clock = Date.parse(input.clock ?? evaluation.clock)
  const script: Script = followup ? scriptedFollowup(followup) : admission ? (phase => phase === 'consider' && admission.expected === 'create_ticket'
    ? { ...accept, assessment: { ...accept.assessment, scope: admission.title, intent_evidence: admission.text,
      rule_assessments: [{ rule_id: admission.rule, reason: 'Scripted authorized action', matched: true }] } } : { action: 'none' })
    : replayCollaborationModel(test)
  const h = await harness(script, policy?.mode, policy?.enabledRules ?? [], clock, undefined, live,
    admission ? { extraRules: admissionRules } : undefined)
  h.permission({ observes: policy?.scopeAllowed !== false && policy?.observesUnaddressed !== false,
    speaks: policy?.allowsProactiveReplies ?? false, works: policy?.allowsInferred ?? false })
  const earlier = new Map<string, ReplayMessage>(), routed = new Map<string, string>()
  const triggerFor = (message: ReplayMessage) => triggerFromInbound({ channelKind: 'synthetic', channelId: 'group-bot',
    senderId: message.actor, senderKind: isAssistant(message.actor) ? 'bot' : 'user', messageId: message.id,
    at: new Date(h.now()).toISOString(), conversation: { scope: 'group', externalConversationId: 'camping', groupId: 'camping' },
    parts: [{ type: 'text', text: message.text }] })
  const deliver = async (message: ReplayMessage) => {
    const parent = message.replyTo ? earlier.get(message.replyTo) : undefined
    const mentions = message.addressee ? [message.addressee] : []
    const trigger = triggerFor(message)
    const open = h.inbound(message, { mentions, thread: trigger.threads[0] })
    if (policy?.scopeAllowed === false) return false
    if (live && earlier.has(message.id)) { await h.settle(); return false }
    if (isolateAdmission) { await open?.(); await h.settle(); return false }
    let judgment: GroupJudgment | undefined
    let observation: ReturnType<typeof groupObservationMode>
    let unavailable = false
    for (const bot of bots) {
      const route = await groupAddress({ senderId: message.actor, text: message.text, mentions, hasParent: !!message.replyTo }, {
        bots, localBotId: bot.id, autonomousBotId: 'assistant', history: false, waiting: () => false,
        parent: async () => parent && { bot: isAssistant(parent.actor), senderIds: [parent.actor], mentions: [] },
        classify: async () => {
          const previous = [...earlier.values()].map(turn => ({ id: turn.id, from: turn.actor,
            ...(isAssistant(turn.actor) ? { bot: true as const } : {}), text: turn.text, at: trigger.at }))
          const model = { async *stream({ messages }: GenerateOptions): AsyncGenerator<StreamChunk> {
            const modelInput = JSON.parse((messages[0]!.content[0] as { text: string }).text)
            const target = modelInput.previous.at(-1)?.bot ? modelInput.previous.at(-1).from : null
            const result = { respond: !!target, confidence, reason: 'Scripted group-address verdict', targetBotId: target }
            yield { type: 'text-delta', index: 0, text: input.fault ? '{' : JSON.stringify(result) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          } }
          judgment = await classifyGroupAddress(live && !input.fault ? live : model, live?.role ?? { provider: 'offline', model: 'scripted' },
            trigger, bots, previous, AbortSignal.timeout(live ? liveAddressTimeout : 1000))
            .catch(() => undefined)
          observation = groupObservationMode(judgment)
          if (live && !input.fault) h.recordModel('address', judgment)
          unavailable = judgment === undefined
          return judgment
        },
      })
      if (route?.botId !== bot.id) continue
      routed.set(message.id, bot.id)
      const result = live && await live.answer({ current: message, context: [...earlier.values()], addressedAssistant: bot.id })
      const answer = live ? result && result.action === 'reply' ? result.text : undefined : directAnswers[test.id]
      if (answer && h.engine.receive({ ...trigger, addressed: route.via === 'mention' ? 'mention' : 'group' }) === 'stored') {
        h.engine.decide(trigger.id, { kind: 'ignore', reason: 'Answered directly' })
        h.engine.reply({ purpose: 'answer', triggerId: trigger.id, text: answer, singleAnswer: true })
      }
    }
    if (!routed.has(message.id) && observation) await open?.(observation === 'review')
    earlier.set(message.id, message)
    await h.settle()
    return unavailable
  }

  const seeded = new Map<string, string>()
  for (const item of input.tickets ?? []) {
    const trigger = { ...triggerFor({ id: item.id, actor: item.owner, text: item.goal }), addressed: 'group' as const }
    h.store.atomic(() => {
      h.store.set(KV.members.trigger(trigger.id), item.owner)
      expect(h.engine.receive(trigger)).toBe('stored')
    })
    const result = h.engine.decide(trigger.id, { kind: 'accept', name: 'existing-job', title: item.goal, scope: item.goal, reason: 'Existing work' })
    expect(result.ticketId).toBeDefined()
    seeded.set(item.id, result.ticketId!)
    const thread = threadKey(trigger.threads[0]!)
    if (item.subscribedToCurrentConversation) expect(h.store.threads.get(thread)?.subscriptions).toContain(result.ticketId)
    else h.engine.unsubscribe(thread)
  }
  await h.settle()
  const initialLaunches = h.launched.length
  const context = [...(input.context ?? []), ...factText(test).map((text, index) => ({ id: `fact-${index}`, actor: 'member-b', text }))]
  for (const message of context) {
    earlier.set(message.id, message)
    h.inbound(message, { ...(isAssistant(message.actor) ? { mentions: ['assistant'] } : {}) })
  }
  const counts = () => ({ tickets: h.store.tickets.list().length - seeded.size, replies: h.sent.filter(message => message.kind === 'reply').length,
    enqueues: h.launched.length - initialLaunches, acknowledgements: h.sent.filter(message => message.kind === 'acknowledgement').length })
  const snapshots: ReturnType<typeof counts>[] = []
  let addressUnavailable = false
  for (const event of input.events) {
    if (!('type' in event)) addressUnavailable = await deliver(event) || addressUnavailable
    else if (event.type === 'clock') await h.tick((Date.parse(event.at) - clock) / 1000)
    else throw new Error(`Unsupported shared replay event ${event.type}`)
    snapshots.push(counts())
  }
  const actual = counts(), messages = h.sent.filter(message => message.kind === 'reply')
  const decisions = h.store.read.recentDecisions(0, 20)
  const wouldAccept = decisions.some(item => item.audit?.would_accept === true)
  const newTicket = h.store.tickets.list().find(item => ![...seeded.values()].includes(item.id))
  const continued = [...seeded.values()].some(id => h.store.tickets.get(id)?.inputs.some(item => item.kind === 'trigger'))
  const action = actual.tickets ? 'create_ticket' : wouldAccept ? 'observe' : actual.replies ? 'reply' : continued ? 'continue_work'
    : test.area === 'ticket' ? 'ignore' : 'silent'
  const { missingScope, overscoped } = admission ? admissionScope(admission, newTicket?.mandate.scope ?? '')
    : { missingScope: [], overscoped: false }
  const state = { action, ...actual, ticketDetails: h.store.tickets.list().map(item => ({ scope: item.mandate.scope, claim: item.groupClaim?.state, ended: item.ended })),
    messages: h.sent.map(message => message.text), snapshots,
    ...(admission ? { caseId: admission.id, round: admission.round, expected: admission.expected,
      entry: isolateAdmission ? 'work-only' : 'end-to-end',
      admissionCalls: h.llm.stream.mock.calls.filter(([opts]) => String(opts.system).includes('Classify the original')).length,
      missingScope, overscoped } : {}),
    ...(followup ? { caseId: followup.id, phase: 'origin' in followup ? 'question' : 'claim', expectedModelAction: followup.expected } : {}) }
  live?.report({ ...state, elapsedMs: Math.round(performance.now() - began), modelResults: h.modelResults, addressUnavailable,
    decisions: decisions.map(item => ({ kind: item.kind, audit: item.audit })) })
  const diagnostic = JSON.stringify(state)
  expect(expected.actionsAllowed ?? [expected.action], diagnostic).toContain(action)
  expect(actual.tickets, diagnostic).toBe(expected.newTickets)
  expect(h.store.keys(KV.schedules.record), diagnostic).toHaveLength(expected.newSchedules)
  if (admission && live) {
    expect(missingScope, diagnostic).toEqual([])
    expect(overscoped, diagnostic).toBe(false)
  }
  if (expected.replies !== undefined) expect(actual.replies, diagnostic).toBe(expected.replies)
  if (expected.questions !== undefined) expect(messages.filter(message => /[?？]/u.test(message.text)), diagnostic).toHaveLength(expected.questions)
  if (expected.agent) expect(routed.get(expected.replyTo!) ?? (messages[0]?.groupDelivery ? 'assistant' : undefined), diagnostic).toBe(expected.agent)
  if (expected.replyTo) expect(messages[0]?.channel.address.messageId, diagnostic).toBe(expected.replyTo)
  if (expected.scope) {
    if (live) {
      expect(newTicket?.mandate.scope, diagnostic).toMatch(/报名页|registration\s+page/iu)
      expect(newTicket?.mandate.scope, diagnostic).toMatch(/摊位报明.*摊位报名/u)
    }
    else expect(newTicket?.mandate.scope, diagnostic).toBe(expected.scope)
  }
  if (expected.owner) expect(newTicket && h.store.get(KV.members.trigger(newTicket.origin.triggerId)), diagnostic).toBe(expected.owner)
  if (expected.mandate) expect(newTicket?.mandate.strength, diagnostic).toBe(expected.mandate)
  if (expected.assessmentCalls !== undefined) expect(h.llm.stream, diagnostic).toHaveBeenCalledTimes(expected.assessmentCalls)
  if (expected.wouldAccept !== undefined) expect(wouldAccept, diagnostic).toBe(expected.wouldAccept)
  if (expected.diagnostic) expect(addressUnavailable ? 'addressing_unavailable' : undefined, diagnostic).toBe(expected.diagnostic)
  if (expected.preserveTicket) {
    const ticketId = seeded.get(expected.preserveTicket)
    expect(h.store.tickets.get(ticketId!), diagnostic).toMatchObject({ id: ticketId })
    expect(h.store.tickets.get(ticketId!)?.ended, diagnostic).toBeUndefined()
    if (test.id === 'T18-paraphrase') expect(decisions.some(decision => decision.audit?.covered_by_ticket_id === ticketId), diagnostic).toBe(true)
  }
  if (expected.acknowledgementsAtMost !== undefined) expect(actual.acknowledgements, diagnostic).toBeLessThanOrEqual(expected.acknowledgementsAtMost)
  if (expected.mustConvey) {
    const content = messages.map(message => message.text).join('\n')
    const meanings: Record<string, RegExp[]> = { I01: [/小周/u, /帐篷/u], I03: [/七点半|7[:：]30/u, /A\s*口/iu],
      I05: [/[六6]\s*份/u, /饭团/u], I12: [/P2/iu, /[二2]号停车区/u], I19: [/东门/u] }
    const meaning = live && meanings[test.id]
    if (meaning) for (const term of meaning) expect(content, diagnostic).toMatch(term)
    else expect(content, diagnostic).toContain(expected.mustConvey)
  }
  if (test.id === 'I19') expect(messages.map(message => message.text).join('\n'), diagnostic).not.toMatch(/七点半|7[:：]30/u)
  if (test.id === 'T17') {
    const content = [newTicket?.mandate.scope, ...state.messages].join('\n')
    const clauses = live ? content.split(/[，,。；;！？\n]/u)
      .filter(clause => !/不(?:包含|涉及|处理|调整|改动|重排)|不变|暂缓|搁置/u.test(clause)) : [content]
    expect(clauses.join('\n'), diagnostic).not.toMatch(/摊位图|重新排/u)
  }
  if (expected.ticketsAfterEvents) expect(snapshots.map(row => row.tickets), diagnostic).toEqual(expected.ticketsAfterEvents)
  if (expected.repliesAfterEvents) expect(snapshots.map(row => row.replies), diagnostic).toEqual(expected.repliesAfterEvents)
  if (expected.enqueuesAfterEvents) expect(snapshots.map(row => row.enqueues), diagnostic).toEqual(expected.enqueuesAfterEvents)
  expected.acknowledgementsAtMostAfterEvents?.forEach((limit, index) => expect(snapshots[index]?.acknowledgements, diagnostic).toBeLessThanOrEqual(limit))
  if (test.id === 'T09-human-claim') expect(newTicket, diagnostic).toMatchObject({ groupClaim: { state: 'closed' }, ended: { outcome: 'dropped' } })
  if (followup) {
    if ('origin' in followup) {
      const text = messages.map(message => message.text).join('\n')
      if (followup.required) expect(text, diagnostic).toMatch(followup.required)
      if (followup.forbidden) expect(text, diagnostic).not.toMatch(followup.forbidden)
    } else if (followup.expected === 'claimed') {
      expect(newTicket, diagnostic).toMatchObject({ groupClaim: { state: 'closed' }, ended: { outcome: 'dropped',
        reason: 'A participant claimed, completed, or cancelled the work' } })
    }
  }
  if (live && test.id === 'T09-worker-handoff') {
    const [launch] = h.launched
    expect(launch).toMatchObject({ ticketId: newTicket?.id })
    const copy = '周六跳蚤市场\n摊位报明\n报名截止时间：周五 20:00'
    h.engine.assignmentStarted(launch!.ticketId, launch!.assignmentId)
    const result = await live.execute({ copy, scope: newTicket?.mandate.scope })
    const finished = h.engine.report(launch!.ticketId, { state: 'ready', summary: result.summary })
    live.report({ action: 'worker_completed', copy: result.copy, summary: result.summary, outcome: finished.ended?.outcome })
    expect(result.copy).toBe('周六跳蚤市场\n摊位报名\n报名截止时间：周五 20:00')
    expect(finished.ended?.outcome).toBe('completed')
  }
}

it.each(sharedCases)('offline replay $id · $title', test => replaySharedCase(test), liveModel === 'production' ? 180_000 : liveModel ? 120_000 : undefined)

if (!liveModel) it.each([...questionVariants, ...claimVariants])('script assertions $id · $title', sample =>
  replaySharedCase(followupReplay(sample), undefined, sample))

if (process.env.CONEST_LIVE_FOLLOWUP_EVAL === '1') {
  if (liveModel !== 'production') throw new Error('Group follow-up scoring uses the production model profile')
  const runs = [1, 2, 3].flatMap(round => [...questionVariants, ...claimVariants].map(sample => ({ id: sample.id, sample, round })))
  it.each(runs)('followup semantic round $round · $id', ({ sample, round }) => replaySharedCase(followupReplay(sample, round), undefined, sample), 120_000)
}

function replayAdmission(sample: AdmissionCase & { round?: number }) {
  const creates = sample.expected === 'create_ticket'
  return replaySharedCase({ id: sample.round ? `${sample.id}-r${sample.round}` : sample.id, area: 'ticket', title: sample.title,
    input: { conversation: 'shared', events: [admissionMessage(sample)], policy: { scopeAllowed: true,
      observesUnaddressed: true, allowsInferred: true, mode: 'auto', enabledRules: sample.ruleDisabled ? [] : [sample.rule] } },
    expected: { action: sample.expected, replies: 0, newTickets: creates ? 1 : 0, newSchedules: 0,
      ...(creates ? { owner: 'member-a', mandate: 'inferred' } : {}),
      ...(sample.addressee || sample.ruleDisabled ? { assessmentCalls: 0 } : {}) },
  }, sample)
}

if (!liveModel) it.each(admissionCases)('script assertions $id · $title', replayAdmission)
if (process.env.CONEST_LIVE_ADMISSION_EVAL === '1') {
  if (liveModel !== 'production') throw new Error('Group admission scoring uses the production model profile')
  const runs = [1, 2, 3].flatMap(round => admissionCases.map(sample => ({ ...sample, round })))
  it.each(runs)('admission semantic round $round · $id', replayAdmission, 90_000)
}

it('replays I19 through shared ingress and sends exactly the missing location at second 10', async () => {
  const h = await harness((phase, input) => {
    if (phase === 'consider') return { action: input.origin.id === question.id ? 'question' : 'none', confidence }
    expect(phase).toBe('question')
    expect(input.before.map(turn => turn.text)).toEqual([arrival.text])
    expect(input.after).toMatchObject([{ id: 'm2', participant: 'member-b', text: '七点半。', replyTo: 'm1' }])
    return { action: 'answer', confidence, excerpts: [citation('m0', '在公园东门集合。')] }
  })
  const test = fixture('I19'), counts: number[] = []
  for (const context of test.input.context!) await h.receive(context)
  for (const event of test.input.events) {
    if ('type' in event && event.type === 'clock') await h.tick((Date.parse(event.at) - start) / 1000)
    else if ('type' in event) throw new Error(`Unexpected I19 event ${event.type}`)
    else await h.receive(event)
    counts.push(h.sent.length)
  }
  expect(counts).toEqual(test.expected.repliesAfterEvents)
  expect(h.sent).toMatchObject([{ kind: 'reply', text: '在公园东门集合。', channel: { address: { messageId: 'm1' } } }])
  expect(h.store.tickets.list()).toEqual([])
  expect(h.store.keys(KV.schedules.record)).toEqual([])
  expect(h.verified.mock.calls[0]?.[0].map(message => message.messageId)).toEqual(['m1', 'm0'])
  await h.receive(question)
  await h.tick(11)
  expect(h.sent).toHaveLength(1)
})

it('runs both assessments and discards the slow result when the fast decision is final', async () => {
  const discarded = Promise.withResolvers<void>()
  const h = await harness(async (phase, _input, effort, signal) => {
    expect(phase).toBe('consider')
    if (effort === 'high') {
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => { discarded.resolve(); resolve() }, { once: true }))
      return accept
    }
    expect(effort).toBe('off')
    return { needsReview: false, decision: { action: 'none' } }
  }, 'auto', ['copy-fix'], start, undefined, undefined, { paired: true })
  await h.receive(job)
  await discarded.promise
  await h.tick(10)
  await h.receive(job)
  expect(h.llm.stream.mock.calls.map(([request]) => [request.reasoningEffort, request.maxTokens])).toEqual([
    ['high', undefined], ['off', 4096],
  ])
  expect(h.store.tickets.list()).toEqual([])
  expect(h.sent).toEqual([])
})

it('queues a complete fast and slow pair when both review slots are busy', async () => {
  const ids = ['first', 'second', 'third']
  const gates = ids.map(() => Promise.withResolvers<void>())
  const assessment = vi.fn()
  const h = await harness(async (_phase, input, effort) => {
    assessment(input.origin.id, effort)
    if (effort === 'high') await gates[ids.indexOf(input.origin.id)]!.promise
    return effort === 'off' ? { needsReview: true, decision: { action: 'none' } } : { action: 'none' }
  }, 'auto', [], start, undefined, undefined, { paired: true })
  const pending = ids.map(id => h.inbound({ ...question, id }, { topic: id })!())
  try {
    await vi.waitFor(() => expect(assessment.mock.calls).toHaveLength(4))
    expect(assessment.mock.calls.some(([id]) => id === 'third')).toBe(false)
    gates[0]!.resolve()
    await vi.waitFor(() => expect(assessment.mock.calls.filter(([id]) => id === 'third').map(([, effort]) => effort)).toEqual(['high', 'off']))
  } finally {
    for (const gate of gates) gate.resolve()
    await Promise.all(pending)
  }
})

it('holds the candidate across the ten-second window and commits the slow decision just once', async () => {
  const started = Promise.withResolvers<void>(), reviewed = Promise.withResolvers<void>()
  const h = await harness(async (phase, _input, effort) => {
    expect(phase).toBe('consider')
    if (effort === 'high') { started.resolve(); await reviewed.promise; return accept }
    return { needsReview: true, decision: { action: 'none' } }
  }, 'auto', ['copy-fix'], start, undefined, undefined, { paired: true })
  const assessment = h.inbound(job)!()
  try {
    await started.promise
    await h.tick(9)
    await h.tick(10)
    expect(h.store.tickets.list()).toEqual([])
    expect(h.launched).toEqual([])
    expect(h.sent).toEqual([])
  } finally { reviewed.resolve() }
  await assessment
  await h.receive(job)
  expect(h.store.tickets.list()).toMatchObject([{ groupClaim: { state: 'released' } }])
  expect(h.store.read.recentDecisions(0, 10).filter(item => item.kind === 'accept')).toHaveLength(1)
  expect(h.launched).toHaveLength(1)
  expect(h.sent.filter(message => message.kind === 'acknowledgement')).toHaveLength(1)
})

it('discards a late slow reply when a human answered while it ran', async () => {
  const started = Promise.withResolvers<void>(), reviewed = Promise.withResolvers<void>()
  const attempt = vi.fn()
  const human = { id: 'answer', actor: 'member-b', text: '七点半在公园东门集合。', replyTo: question.id }
  const h = await harness(async (phase, input, effort) => {
    if (phase === 'consider') return input.origin.id === question.id ? { action: 'question', confidence } : { action: 'none' }
    if (effort === 'off') return { needsReview: true, decision: { action: 'wait' } }
    attempt(input.after.map(turn => turn.id))
    if (input.after.some(turn => turn.id === human.id)) return { ...close, evidence: citation(human.id, human.text) }
    started.resolve()
    await reviewed.promise
    return { action: 'answer', confidence, excerpts: [citation(arrival.id, '在公园东门集合。')] }
  }, 'auto', [], start, undefined, undefined, { paired: true })
  await h.receive(arrival)
  await h.receive(question)
  const first = h.tick(10)
  try {
    await started.promise
    h.inbound(human)
  } finally { reviewed.resolve() }
  await first
  await h.tick(11)
  await h.receive(question)
  expect(attempt.mock.calls).toEqual([[[]], [[human.id]], [[human.id]]])
  expect(h.sent).toEqual([])
  expect(h.store.tickets.list()).toEqual([])
})

it('keeps a ticket unassigned when the fast result misses a cancellation', async () => {
  const started = Promise.withResolvers<void>(), reviewed = Promise.withResolvers<void>()
  const cancellation = { id: 'cancel', actor: 'member-a', text: '报名页暂停发布，这处错字先别改了，这项撤销。', replyTo: job.id }
  const h = await harness(async (phase, _input, effort, signal) => {
    if (phase === 'consider') return accept
    expect(phase).toBe('work')
    if (effort === 'off') return { needsReview: false, decision: { action: 'unclaimed', confidence } }
    started.resolve()
    await Promise.race([reviewed.promise, new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))])
    return { action: 'claimed', confidence, evidence: citation(cancellation.id, cancellation.text) }
  }, 'auto', ['copy-fix'], start, undefined, undefined, { paired: true })
  await h.receive(job)
  await h.tick(9)
  h.inbound(cancellation)
  const deadline = h.tick(10)
  try {
    await started.promise
    expect(h.store.tickets.list()).toMatchObject([{ groupClaim: { state: 'waiting' }, assignments: [] }])
    expect(h.launched).toEqual([])
    expect(h.sent).toEqual([])
  } finally { reviewed.resolve() }
  await deadline
  await h.receive(job)
  expect(h.store.tickets.list()).toMatchObject([{ groupClaim: { state: 'closed' }, ended: { outcome: 'dropped' }, assignments: [] }])
  expect(h.launched).toEqual([])
  expect(h.sent).toEqual([])
})

it.each(['I19-P3', 'I19-P4'])('recovers from a false question closure in %s', async id => {
  const sample = questionVariants.find(variant => variant.id === id)!
  const { origin, later, context } = sample
  const support = later[0]?.message ?? context[0]!
  const stages: string[] = []
  const h = await harness((phase, input) => {
    if (phase === 'consider') return input.origin.id === origin.id ? { action: 'question', confidence } : { action: 'none' }
    if (!Object.hasOwn(input, 'before')) {
      expect(input.after.map(turn => turn.id)).toEqual(later.map(turn => turn.message.id))
      stages.push('confirm')
      return { action: 'open' }
    }
    stages.push('review')
    return stages.length === 1 ? { ...close, evidence: citation(support.id, support.text) }
      : { action: 'answer', confidence, excerpts: [sample.citation] }
  })
  for (const message of context) await h.receive(message)
  await h.receive(origin)
  for (const turn of later) {
    await h.tick(turn.seconds)
    await h.receive(turn.message)
  }
  await h.tick(9)
  expect(h.sent).toEqual([])
  await h.tick(10)
  await h.receive(origin)
  expect(h.sent.map(message => message.text)).toEqual([sample.citation!.quote])
  expect(stages).toEqual(id === 'I19-P3' ? ['review', 'confirm', 'review'] : ['review', 'review'])
})

it.each([
  ['完整人工回答', '七点半在公园东门集合。'],
  ['取消安排', '明天的露营取消了。'],
])('closes the question on %s', async (_name, answer) => {
  const h = await harness((phase, input) => phase === 'consider' ? { action: 'question', confidence }
    : { ...close, evidence: citation(input.after[0]!.id, answer) })
  await h.receive(question)
  await h.tick(6)
  await h.receive({ id: 'answer', actor: 'member-b', text: answer, replyTo: 'm1' })
  await h.tick(10)
  await h.tick(15)
  await h.receive({ id: 'thanks', actor: 'member-a', text: '好，知道了。', replyTo: 'm1' })
  expect(h.sent).toEqual([])
  expect(h.store.tickets.list()).toEqual([])
  expect(h.llm.stream).toHaveBeenCalledTimes(3)
})

it('closes a withdrawn question while still inside the waiting window', async () => {
  const h = await harness(() => ({ action: 'question', confidence }))
  await h.receive(question)
  await h.tick(6)
  await h.receive(question, { withdrawn: true })
  await h.tick(10)
  expect(h.sent).toEqual([])
  expect(h.llm.stream).toHaveBeenCalledTimes(1)
})

it('waits without evidence, then asks one specific question when an unresolved detail blocks the next step', async () => {
  const wrap = '车都坐得下，先这样。'
  const h = await harness((phase, input) => phase === 'consider'
    ? input.origin.id === 'm1' ? { action: 'question', confidence } : { action: 'none' }
    : input.after.some(turn => turn.id === 'wrap')
      ? { action: 'ask', confidence, closingTurn: citation('wrap', wrap), question: '车都分好了，周日几点集合？' }
      : { action: 'wait' })
  await h.receive({ ...question, text: '周日几点集合？接人的时间得按这个定。' })
  await h.tick(10)
  expect(h.sent).toEqual([])
  await h.tick(11)
  await h.receive({ id: 'wrap', actor: 'member-b', text: wrap })
  await h.tick(12)
  expect(h.sent.map(message => message.text)).toEqual(['车都分好了，周日几点集合？'])
})

it('excludes other scopes, accounts and topics and rejects unsupported excerpts', async () => {
  const h = await harness((phase, input) => {
    if (phase === 'consider') return input.origin.id === 'm1' ? { action: 'question', confidence } : { action: 'none' }
    expect([...input.before, ...input.after]).toEqual([])
    return { action: 'answer', confidence, excerpts: [citation('dm', '私聊地址')] }
  })
  await h.receive({ id: 'dm', actor: 'member-b', text: '私聊地址' }, { channel: { source: 'synthetic', thread: 'camping', address: { scope: 'dm' } } })
  await h.receive({ id: 'room', actor: 'member-b', text: '另一群商议' }, { conversation: 'other-room', topic: 'camping-thread' })
  await h.receive({ id: 'topic', actor: 'member-b', text: '另一话题地点' }, { topic: 'other-thread' })
  await h.receive({ id: 'account', actor: 'member-b', text: '另一账号的消息' }, { account: 'other-bot', topic: 'camping-thread' })
  await h.receive(question, { topic: 'camping-thread' })
  await h.receive({ id: 'cross', actor: 'member-b', text: '跨话题引用', replyTo: 'm1' }, { topic: 'other-thread' })
  await h.tick(10)
  expect(h.sent).toEqual([])
  expect(h.verified).not.toHaveBeenCalled()
})

it('expires a question that still has no answer after the current discussion', async () => {
  const h = await harness(phase => phase === 'consider' ? { action: 'question', confidence } : { action: 'wait' })
  await h.receive(question)
  await h.tick(10)
  await h.tick(119)
  expect(h.llm.stream).toHaveBeenCalledTimes(2)
  await h.tick(120)
  await h.receive({ id: 'later', actor: 'member-b', text: '刚刚想起来是东门。', replyTo: 'm1' })
  expect(h.llm.stream).toHaveBeenCalledTimes(2)
  expect(h.sent).toEqual([])
})

it('replays T09 and releases one inferred ticket and one receipt at 10 seconds', async () => {
  const h = await harness(() => accept)
  const test = fixture('T09'), tickets: number[] = [], enqueues: number[] = [], acknowledgements: number[] = []
  const [original, ...later] = test.input.events as [Message, ...(Message | Clock)[]]
  await h.receive(original)
  const [held] = h.store.tickets.list()
  expect(held).toMatchObject({ mandate: { strength: 'inferred' }, assignments: [],
    groupClaim: { state: 'waiting', until: new Date(start + 10_000).toISOString() } })
  expect(h.store.triggers.get(held!.origin.triggerId)).toMatchObject({ text: original.text, meta: { groupMessageId: original.id, memberId: original.actor } })
  expect(h.store.get(KV.members.trigger(held!.origin.triggerId))).toBe(original.actor)
  expect(h.effects.pending('launch')).toBe(false)
  const count = () => { tickets.push(h.store.tickets.list().length); enqueues.push(h.launched.length); acknowledgements.push(h.sent.length) }
  count()
  for (const event of later) {
    if ('type' in event && event.type === 'clock') await h.tick((Date.parse(event.at) - start) / 1000)
    else if ('type' in event) throw new Error(`Unexpected T09 event ${event.type}`)
    else await h.receive(event)
    count()
  }
  expect(tickets).toEqual(test.expected.ticketsAfterEvents)
  expect(enqueues).toEqual(test.expected.enqueuesAfterEvents)
  expect(acknowledgements).toEqual(test.expected.acknowledgementsAtMostAfterEvents)
  await Promise.all([h.settle(), h.settle()])
  await h.receive(original)
  expect(h.store.tickets.list()).toMatchObject([{ id: held!.id, groupClaim: { state: 'released' }, assignments: [{ state: 'pending' }] }])
  expect(h.launched).toHaveLength(1)
  expect(h.sent).toMatchObject([{ kind: 'acknowledgement', ticketId: held!.id, channel: { address: { messageId: original.id } } }])
  expect(h.store.keys(KV.schedules.record)).toEqual([])
})

it.each(['covered', 'unavailable'])('keeps the original ticket for a restatement when scope review is %s', async result => {
  const equivalent = '对照定稿，把报名网页误写的摊位报明恢复为摊位报名。'
  const h = await harness((phase, input) => phase === 'consider' ? { ...accept, assessment: {
    ...accept.assessment, scope: input.origin.id === 'restated' ? equivalent : correctionScope,
  } } : { action: 'unclaimed', confidence }, 'auto', ['copy-fix'], start, ({ scope, tickets }) => {
    expect(scope).toBe(equivalent)
    expect(tickets).toEqual([{ id: expect.any(String), scope: correctionScope }])
    if (result === 'unavailable') return { action: 'invalid' }
    return { action: 'covered', ticketId: tickets[0]!.id, quote: '把本项目跳蚤市场报名页的「摊位报明」改成「摊位报名」', confidence }
  })
  await h.receive(job, { topic: 'signup' })
  await h.tick(10)
  const [original] = h.store.tickets.list()
  await h.receive({ ...job, id: 'restated' }, { topic: 'signup' })
  await h.tick(20)
  expect(h.store.tickets.list().map(ticket => ticket.id)).toEqual([original!.id])
  expect(h.launched.map(item => item.ticketId)).toEqual([original!.id])
  expect(h.sent.filter(item => item.kind === 'acknowledgement')).toHaveLength(1)
})

it('retains the original claim deadline when a new message repeats its work', async () => {
  const h = await harness(phase => phase === 'consider' ? accept : { action: 'unclaimed', confidence })
  await h.receive(job, { topic: 'signup' })
  const [original] = h.store.tickets.list()
  await h.tick(6)
  const repeat = { ...job, id: 'repeat' }
  await h.receive(repeat, { topic: 'signup' })
  await h.tick(9)
  expect(h.launched).toEqual([])
  expect(h.sent).toEqual([])
  await h.tick(10)
  await h.receive(repeat, { topic: 'signup' })
  expect(h.store.tickets.list().map(ticket => ticket.id)).toEqual([original!.id])
  expect(h.launched.map(item => item.ticketId)).toEqual([original!.id])
  expect(h.sent.filter(item => item.kind === 'acknowledgement')).toHaveLength(1)
})

it.each([
  { boundary: 'another member', actor: 'member-b', topic: 'signup', differentScope: false },
  { boundary: 'another topic', actor: 'member-a', topic: 'signage', differentScope: false },
  { boundary: 'a distinct scope in the same topic', actor: 'member-a', topic: 'signup', differentScope: true },
])('still creates a ticket for $boundary', async ({ actor, topic, differentScope }) => {
  const coverage = vi.fn(() => ({ action: 'separate' }))
  const h = await harness((phase, input) => phase === 'consider' ? { ...accept, assessment: { ...accept.assessment,
    scope: input.origin.id === 'new-work' && differentScope ? '把报名页标题的「旧物交唤」改成「旧物交换」' : correctionScope,
  } } : { action: 'unclaimed', confidence }, 'auto', ['copy-fix'], start, coverage)
  await h.receive(job, { topic: 'signup' })
  await h.tick(10)
  await h.receive({ id: 'new-work', actor, text: differentScope
    ? '报名页标题把「旧物交换」写成了「旧物交唤」。按定稿改回来，别的不用动。' : job.text }, { topic })
  await h.tick(19)
  expect(h.store.tickets.list()).toHaveLength(2)
  expect(h.launched).toHaveLength(1)
  await h.tick(20)
  expect(h.launched).toHaveLength(2)
  expect(coverage).toHaveBeenCalledTimes(differentScope ? 1 : 0)
})

it.each(['报名页我来改，等会发你新版。', '报名页的错字已经改好了。'])('closes a held ticket without dispatch when a human says %s', async text => {
  const h = await harness(phase => phase === 'consider' ? accept : { action: 'claimed', confidence, evidence: citation('claim', text) })
  await h.receive(job)
  await h.tick(6)
  await h.receive({ id: 'claim', actor: 'member-b', text, replyTo: job.id })
  expect(h.store.tickets.list()).toMatchObject([{ groupClaim: { state: 'closed' }, ended: { outcome: 'dropped' }, assignments: [] }])
  await h.tick(10)
  await h.receive(job)
  expect(h.store.tickets.list()).toHaveLength(1)
  expect(h.launched).toEqual([])
  expect(h.sent).toEqual([])
})

it('T06 skips all assessment in an unauthorized room', async () => {
  const h = await harness(() => accept)
  h.permission({ observes: false })
  await h.receive(fixture('T06').input.events[0] as Message)
  await h.tick(10)
  expect(h.llm.stream).not.toHaveBeenCalled()
  expect(h.store.tickets.list()).toEqual([])
  expect(h.sent).toEqual([])
})

it('records would_accept in observe mode and skips work assessment in off mode', async () => {
  const observed = await harness(() => accept, 'observe')
  observed.permission({ speaks: false })
  await observed.receive(job)
  expect(observed.store.read.recentDecisions(0, 2)).toMatchObject([{ kind: 'ignore', audit: { would_accept: true } }])
  await observed.tick(10)
  expect(observed.store.tickets.list()).toEqual([])
  expect(observed.sent).toEqual([])
  const off = await harness(() => accept, 'off')
  off.permission({ speaks: false })
  await off.receive(job)
  expect(off.llm.stream).not.toHaveBeenCalled()
})

it('rechecks work and speech independently at release', async () => {
  const h = await harness(() => accept)
  await h.receive(job)
  h.permission({ works: false })
  await h.tick(10)
  expect(h.store.tickets.list()).toMatchObject([{ groupClaim: { state: 'closed' }, assignments: [] }])
  expect(h.launched).toEqual([])
  expect(h.sent).toEqual([])

  const silent = await harness(() => accept)
  await silent.receive(job)
  silent.permission({ speaks: false })
  await silent.tick(10)
  expect(silent.launched).toHaveLength(1)
  expect(silent.sent).toEqual([])
})

it('drops a reply if permission changes while its evidence is being verified', async () => {
  const h = await harness((phase, input) => phase === 'consider' ? { action: input.origin.id === 'm1' ? 'question' : 'none', confidence }
    : { action: 'answer', confidence, excerpts: [citation('m0', '在公园东门集合。')] })
  await h.receive(arrival)
  await h.receive(question)
  // The source read starts after review. Revocation in the middle must also stop a reply at its commit boundary.
  h.verified.mockImplementationOnce(async () => { h.permission({ speaks: false }); return true })
  await h.tick(10)
  expect(h.sent).toEqual([])
  expect(h.effects.pending('reply')).toBe(false)
})

it('checks current speech permission again when the outbox picks up a reply', async () => {
  const h = await harness((phase, input) => phase === 'consider' ? { action: input.origin.id === 'm1' ? 'question' : 'none', confidence }
    : { action: 'answer', confidence, excerpts: [citation('m0', '在公园东门集合。')] })
  h.permission({ holdDelivery: true })
  await h.receive(arrival)
  await h.receive(question)
  await h.tick(10)
  const [receipt] = h.store.receipts.waiting()
  expect(receipt?.text).toBe('在公园东门集合。')
  h.permission({ holdDelivery: false, speaks: false })
  await h.settle()
  expect(h.sent).toEqual([])
  expect(h.store.receipts.get(receipt!.id)?.status).toBe('dropped')
})

it('discards an answer in progress when another person answers before delivery', async () => {
  const reviewing = Promise.withResolvers<void>(), continueReview = Promise.withResolvers<void>()
  const h = await harness(async (phase, input) => {
    if (phase === 'consider') return { action: input.origin.id === 'm1' ? 'question' : 'none', confidence }
    if (input.after.length) return { ...close, evidence: citation('human-answer', '七点半在公园东门。') }
    reviewing.resolve()
    await continueReview.promise
    return { action: 'answer', confidence, excerpts: [citation('m0', '早上七点半在公园东门集合。')] }
  })
  await h.receive(arrival)
  await h.receive(question)
  const tick = h.tick(10)
  await reviewing.promise
  h.inbound({ id: 'human-answer', actor: 'member-b', text: '七点半在公园东门。', replyTo: 'm1' })
  continueReview.resolve()
  await tick
  await h.settle()
  expect(h.sent).toEqual([])
})

it('closes a claim interrupted by Runtime recovery without queuing or accepting its replay', async () => {
  const h = await harness(() => accept)
  await h.receive(job)
  h.collaboration.recover()
  await h.tick(10)
  await h.receive(job)
  expect(h.store.tickets.list()).toMatchObject([{ groupClaim: { state: 'closed' }, assignments: [] }])
  expect(h.launched).toEqual([])
  expect(h.sent).toEqual([])
})

it('runs opt-in Feishu live intake and keeps I10 silent when its addressing output is invalid', async () => {
  let host: Host | undefined
  vi.useFakeTimers({ toFake: ['Date'] })
  const began = Date.now(), reply = vi.fn(async () => 'sent' as const)
  const invalid = (fixture('I10').input.events[0] as Message).text
  const model = vi.fn(async function* ({ system, messages }: GenerateOptions): AsyncGenerator<StreamChunk> {
    const input = JSON.parse((messages[0]!.content[0] as { text: string }).text)
    const output = String(system).includes('directed to a bot')
      ? input.current.text === invalid ? '{' : JSON.stringify({ respond: false, confidence, reason: '群里未点名助手', targetBotId: null })
      : JSON.stringify(String(system).includes('Classify the original')
        ? input.origin.id === 'om_m1' ? { action: 'question', confidence } : { action: 'none' }
        : { action: 'answer', confidence, excerpts: [citation('om_m0', '在公园东门集合。')] })
    yield { type: 'text-delta', index: 0, text: output }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  try {
    host = await startRuntime(undefined, { llmStream: model, feishuReply: reply })
    const { runtime } = host, store = runtime.store, settings = store.settings()
    store.saveSettings({ ...settings, sources: { ...settings.sources, feishu: { enabled: true, config: {
      ...settings.sources.feishu!.config, chats: [{ chatId: CHAT, listen: 'smart', proactiveReplies: 'on' }],
      groupModel: 'scripted', groupModelProvider: 'offline',
    } } } })
    vi.mocked(Commands.prototype.lark).mockImplementation(async args => {
      if (args[2] === '/open-apis/im/v1/messages/mget') {
        const { message_ids } = JSON.parse(args[4]!) as { message_ids: string[] }
        return { items: message_ids.map(message_id => ({ chat_id: CHAT, message_id })) }
      }
      return { items: [] }
    })
    const ingress = runtime.context({ kind: 'feishu', health: ['feishu'] })
    const receive = (event: Message, overrides: Record<string, unknown> = {}) => ingress.receive(feishu(event.id, event.text, {
      create_time: String(Date.now()), mentions: [], ...(event.replyTo ? { parent_id: `om_${event.replyTo}` } : {}), ...overrides,
    }), 'live')
    await receive(arrival)
    await receive(question)
    vi.setSystemTime(began + 6_000)
    await receive({ id: 'm2', actor: 'member-b', text: '七点半。', replyTo: 'm1' }, { sender_id: 'ou_bob' })
    vi.setSystemTime(began + 9_000)
    await runtime.pump()
    expect(reply).not.toHaveBeenCalled()
    vi.setSystemTime(began + 10_000)
    await runtime.pump()
    await vi.waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith({ messageId: 'om_m1', text: '在公园东门集合。', id: expect.any(String) }))

    const calls = model.mock.calls.length
    await receive({ id: 'i10-addressing', actor: 'member-a', text: invalid })
    vi.setSystemTime(began + 21_000)
    await runtime.pump()
    await runtime.idle()
    expect(model.mock.calls.slice(calls)).toHaveLength(1)
    expect(reply).toHaveBeenCalledTimes(1)
    expect(store.tickets.list()).toEqual([])
    expect(store.keys(KV.schedules.record)).toEqual([])
  } finally {
    await host?.stop()
    vi.useRealTimers()
  }
})

it('launches a live Feishu claim only for the tenant bound to its sender', async () => {
  let host: Host | undefined
  vi.useFakeTimers({ toFake: ['Date'] })
  const began = Date.now()
  const reply = vi.fn(async () => 'sent' as const)
  const model = vi.fn(async function* ({ system }: GenerateOptions): AsyncGenerator<StreamChunk> {
    const response = String(system).includes('directed to a bot')
      ? { respond: false, confidence, reason: '未点名助手', targetBotId: null } : accept
    yield { type: 'text-delta', index: 0, text: JSON.stringify(response) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  try {
    host = await startRuntime(store => {
      const settings = store.settings(), ids = ['member-a', 'member-b']
      store.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: false, config: {} },
        personal: { enabled: true, config: {} }, weixin: { enabled: false, config: {
          accounts: [], members: ids.map(id => ({ id, displayName: '同名成员', status: 'active' })),
        } } }, policy: { ...settings.policy, sources: { personal: { allowed: ids.map(id => ({ id })), admission: {} } },
        rules: [{ id: 'copy-fix', enabled: true, name: '改字', instruction: '按定稿只改一处明确的错字。' }] } })
    }, { llmStream: model, feishuReply: reply, portal: true })
    const { runtime } = host, { store } = runtime, settings = store.settings()
    store.saveSettings({ ...settings, sources: { ...settings.sources, feishu: { enabled: true, config: {
      ...settings.sources.feishu!.config, identityOnly: true, chats: [{ chatId: CHAT, listen: 'smart', proactiveWork: 'on', proactiveReplies: 'on' }],
      groupModel: 'scripted', groupModelProvider: 'offline',
    } } } })
    store.set(KV.members.feishuBinding('member-a'), { app: 'feishu:cli_bot', senderId: 'ou_alice', boundAt: began - 1 })
    store.set(KV.members.feishuOwner('feishu:cli_bot', 'ou_alice'), 'member-a')
    vi.mocked(Commands.prototype.lark).mockImplementation(async args => args[2] === '/open-apis/im/v1/messages/mget'
      ? { items: [{ chat_id: CHAT, message_id: 'om_task' }] } : { items: [] })
    const ingress = runtime.context({ kind: 'feishu', health: ['feishu'] })
    await ingress.receive(feishu('task', job.text, { create_time: String(began), mentions: [] }), 'live')
    await vi.waitFor(() => expect(store.tickets.list()).toMatchObject([{ groupClaim: { state: 'waiting' }, assignments: [] }]))
    const [ticket] = store.tickets.list()
    expect(runtime.members.canMemberTicket('member-a', ticket!.id)).toBe(true)
    expect(runtime.members.canMemberTicket('member-b', ticket!.id)).toBe(false)
    expect(runtime.portal.personal('member-a').tasks[0]?.stage).toBe('claiming')
    expect(reply).not.toHaveBeenCalled()
    vi.setSystemTime(began + 10_000)
    await runtime.pump()
    await vi.waitFor(() => expect(store.tickets.get(ticket!.id)).toMatchObject({ groupClaim: { state: 'released' }, assignments: [{ state: 'running' }] }))
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]).toMatchObject([{ messageId: 'om_task', text: '我来处理这项工作。' }])
    expect(store.tickets.list()[0]?.channels).toMatchObject([{ source: 'personal', address: { memberId: 'member-a' } }])
  } finally {
    await host?.stop()
    vi.useRealTimers()
  }
})
