/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, observedGroupBasis, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { PerformanceMetrics } from './performance.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { PrivateTurns, type PrivateTurnTiming } from './private-turns.ts'
import { Setup } from './setup.ts'
import { feishuSettings, type FeishuConfig } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { Members } from './members.ts'
import { GroupIdentity, isFeishuPairingMessage } from './group-identity.ts'
import { FeishuGroupRouting, feishuGroupAccount, feishuGroupMessage } from './feishu-group-routing.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { feishuGroupMessagesPresent } from '../sources/feishu-read.ts'
import { GroupCollaboration } from './group-collaboration.ts'
import { groupCollaborationModel } from './group-collaboration-model.ts'
import { Portal, PortalError } from './portal.ts'
import { PortalServer } from './portal-http.ts'
import { FollowUpAuthorization } from './follow-up-authorization.ts'
import type { WeixinClient } from '../sources/weixin-api.ts'
import { personalKind, personalTrigger } from '../sources/personal.ts'
import { WeixinConfigSchema } from '../sources/weixin-config.ts'
import { Schedules, groupScheduleAck } from './schedules.ts'
import { QqIngress, qqLaunch, type QqConfig } from './qq-ingress.ts'
import { OctopTransport, type OctopTransportOptions, type QqTransportFactory } from '../sources/octop-transport.ts'
import { BonjourLanDiscovery, type LanDiscovery } from '../infra/lan-discovery.ts'
import { DeviceRegistry } from './devices/registry.ts'
import { HarnessMcpBridge } from './devices/harness-mcp.ts'
import { FormulaIngress } from './devices/formula-ingress.ts'
import { DeviceEventIngress } from './devices/event-ingress.ts'
import { configuredOpenBmbFormulaProvider, type FormulaVisionProvider } from '../sources/formula.ts'
import type { HttpMcpDriver } from './devices/http-mcp-driver.ts'
import { LanGatewayServer } from './devices/ws-gateway.ts'
import { VoiceConfigSchema, VoiceSurface, type VoiceConfig } from '../sources/voice.ts'
import { VoiceGuests } from './voice-guests.ts'
import { SurfaceIdentityResolver } from './surface-identity.ts'
import { SurfaceRegistry, type SurfaceDescriptor } from '../ingress/surface.ts'
import { sherpaAnalysis, type VoiceAnalyzerFactory } from '../sources/voice/analysis.ts'
import { configuredLiveKey, liveModel } from '../sources/voice/live.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly performance: PerformanceMetrics
  readonly engine: Engine
  readonly passes: Passes
  private readonly groupCollaboration: GroupCollaboration
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  private readonly lanHealth = this.board.claim('lan', { state: 'paused', detail: 'LAN gateway is off' })
  readonly masterId: string
  readonly members: Members
  readonly portal: Portal
  readonly devices: DeviceRegistry
  readonly surfaceIdentity: SurfaceIdentityResolver
  readonly surfaces: SurfaceRegistry
  readonly harnessMcp: HarnessMcpBridge
  readonly deviceEvents: DeviceEventIngress
  readonly formulaIngress: FormulaIngress
  readonly lanDiscovery?: LanDiscovery
  readonly lanGateway?: LanGatewayServer
  readonly voiceSurface: VoiceSurface
  private readonly voiceGuests: VoiceGuests
  readonly followUpAuthorization: FollowUpAuthorization
  readonly portalServer?: PortalServer
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private lanChange = Promise.resolve()
  private readonly sourceDeps: SourceContextDeps
  private readonly qqRunning?: Promise<void>
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void, adapters: {
    weixin?: WeixinClient; bindingPollMs?: number; qq?: Omit<OctopTransportOptions, 'accountId'>; qqTransport?: QqTransportFactory
    privateTurnTiming?: PrivateTurnTiming; lanDiscovery?: LanDiscovery; httpMcp?: HttpMcpDriver
    voiceFrameIntervalMs?: number; voiceAnalyzer?: VoiceAnalyzerFactory
    voiceLiveEndpoint?: string; voiceLiveKey?: () => string | undefined
    formulaProvider?: FormulaVisionProvider; formulaSubscriber?: (deviceId: string) => string | undefined
    eventSubscriber?: (deviceId: string) => string | undefined
  } = {}) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const performance = this.performance = new PerformanceMetrics(store, () => ctx.logger.warn('CoNest could not record performance metrics'))
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const members = this.members = new Members(store, masterId)
      const lanDiscovery = this.lanDiscovery = adapters.lanDiscovery
        ?? (machine.lan ? new BonjourLanDiscovery({ onError: err => report(err) }) : undefined)
      const devices = this.devices = new DeviceRegistry(store, members, {
        discovery: lanDiscovery,
        httpMcp: adapters.httpMcp,
      })
      const privateTurns = new PrivateTurns(store, members, {
        candidate: id => runtime.engine.candidate(id), decide: (id, outcome) => runtime.engine.decide(id, outcome),
      }, adapters.privateTurnTiming)
      const followUpAuthorization = this.followUpAuthorization = new FollowUpAuthorization(store, members, machine.requireFollowUpApproval)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const groupIdentity = new GroupIdentity(store, members, () => {
        const source = sources.instance<FeishuConfig>('feishu')
        const bot = setup.configured() ? setup.deployment.feishu : undefined
        return source?.enabled && source.config.identityOnly && bot ? { bot, config: source.config } : undefined
      })
      const surfaceIdentity = this.surfaceIdentity = new SurfaceIdentityResolver({
        store,
        members,
        devices,
        groupIdentity,
        personalEnabled: () => store.settings().sources.personal?.enabled === true && sources.instance('personal')?.enabled === true,
      })
      const surfaces = this.surfaces = new SurfaceRegistry()
      const textSurfaces: readonly SurfaceDescriptor[] = [
        {
          id: 'text-personal', source: 'personal', modality: 'text', fastReplyEngine: 'llm',
          fallbackPolicy: 'require_member', supportsGroupOrPublic: false, defaultResultDelivery: 'origin_channel',
          label: { zh: '个人空间网页', en: 'Personal web space' },
        },
        {
          id: 'text-weixin', source: 'weixin', modality: 'text', fastReplyEngine: 'llm',
          fallbackPolicy: 'require_member', supportsGroupOrPublic: false, defaultResultDelivery: 'origin_channel',
          label: { zh: '微信私聊', en: 'Weixin DM' },
        },
        {
          id: 'text-feishu', source: 'feishu', modality: 'text', fastReplyEngine: 'llm',
          fallbackPolicy: 'fallback_public', supportsGroupOrPublic: true, defaultResultDelivery: 'origin_channel',
          label: { zh: '飞书群聊与私聊', en: 'Feishu group and DM' },
        },
        {
          id: 'text-qq', source: 'qq', modality: 'text', fastReplyEngine: 'llm',
          fallbackPolicy: 'require_member', supportsGroupOrPublic: true, defaultResultDelivery: 'durable_personal_space',
          label: { zh: 'QQ 私聊与群聊', en: 'QQ DM and group' },
        },
      ]
      for (const descriptor of textSurfaces) this.disposers.push(surfaces.register(descriptor))
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime,
        visibleTicket: (trigger, ticket) => members.sameOwner(trigger, ticket),
        groupSchedule: id => !!store.get(KV.schedules.group(id)) }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx, members,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime, members, routerCwd: machine.stateDir, performance,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket)
          : mainTools({ ...this.toolHost, resources: { ...resources, masterId: agent.id } }, agent, members.isRouter(agent.id)) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, members, voiceChanged: () => this.refreshVoice(), requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        allowed: ticket => members.allowed(workerSessionId(ticket.id)),
        strictCapacity: () => members.isolated(),
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        visibleTicket: (trigger, ticket) => members.sameOwner(trigger, ticket),
        deliver: async (id, text) => { const target = members.target(JSON.parse(text)); if (target) await sessions.prompt(target, id, text, 'steer') },
        candidateCard: candidate => candidateCard(links, candidate), privateTurns })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(), performance: {
        label: message => {
          const ticket = message.ticketId ? store.tickets.get(message.ticketId) : undefined
          const worker = ticket && message.kind === 'reply'
          const triggerId = message.answerTo?.triggerId ?? ticket?.origin.triggerId
          const id = worker ? workerSessionId(ticket.id) : triggerId ? members.targetTrigger(triggerId) : masterId
          const actual = id ? ctx.agents.get(id as SessionId)?.session.requestHeader()?.config.model : undefined
          return { role: worker ? 'worker' : 'foreground', model: actual || 'unknown' }
        },
        record: (label, samples, at) => performance.record(label, samples, at),
      }, local: message => this.voiceGuests.localDelivery(message), allowed: message => {
        if (message.channel.source === 'voice') return false
        if (message.groupDelivery) return this.groupCollaboration.allowed(message)
        const request = message.channel.address.scheduleRequest
        if (!request || message.channel.source !== 'feishu') return true
        const origin = store.get(KV.schedules.group(request))
        return !!origin && message.id === groupScheduleAck(request) && origin.channel.address.chatId === message.channel.address.chatId
          && origin.channel.address.messageId === message.channel.address.messageId && groupIdentity.scheduleAllowed(origin)
      } })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          if (event.type === 'ticket.created') {
            const ticket = store.tickets.get(event.data.ticketId)
            const accepted = ticket && this.voiceGuests.accepted(ticket)
            if (accepted) store.afterCommit(() => {
              this.voiceSurface.accepted(accepted.deviceId, accepted.requestId)
              performance.record({ role: 'foreground', model: liveModel }, [{ metric: 'voice_acceptance', elapsed: Date.now() - Date.parse(accepted.receivedAt) }])
            })
          }
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended) followUpAuthorization.close(ended.id)
          // Notify the ticket's conversations whenever it ends via a pull request.
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      const guests = this.voiceGuests = new VoiceGuests(store, members, engine, () => this.passes.request())
      const collaboration = this.groupCollaboration = new GroupCollaboration({ store, engine, settings: () => store.settings(),
        paused: () => this.paused(), lifetime: this.lifetime, send: message => outbox.send(message),
        verify: (messages, signal) => feishuGroupMessagesPresent(commands.withSignal(signal), messages[0]!.conversation, messages.map(message => message.messageId)),
        grant: origin => {
          const { conversation: chatId, messageId, participant, at, channel } = origin
          const source = sources.instance<FeishuConfig>('feishu'), bot = setup.configured() ? setup.deployment.feishu : undefined
          const config = source?.config, chat = config?.chats.find(chat => chat.chatId === chatId && chat.listen === 'smart')
          const health = board.all.feishu?.state
          if (this.closing() || !bot || !source?.enabled || !config || !chat || origin.account !== feishuGroupAccount(bot)
            || health === 'error' || health === 'paused' || channel.source !== 'feishu'
            || channel.address.chatId !== chatId || channel.address.messageId !== messageId || channel.address.direct
            || (chat.autonomousBotId || bot.appId) !== bot.appId || chat.proactiveReplies !== 'on' && chat.proactiveWork !== 'on') return
          const settings = store.settings(), actor = { source: 'feishu', id: participant }, meta = { direct: false, chatId, messageId }
          const memberId = config.identityOnly ? groupIdentity.groupMember({ source: 'feishu', id: feishuTriggerId(messageId), human: true,
            actor, meta, at, channel, threads: [], text: '' }) : undefined
          const ownsWork = config.identityOnly ? !!memberId && !!allowedSender(settings, { source: 'personal', id: memberId })
            && sources.scope({ source: 'personal', meta: { scope: 'dm', memberId } }).listened && !!sources.instance('personal')?.enabled
            : !members.isolated()
          const basis = chat.proactiveWork === 'on' && ownsWork && observedGroupBasis(settings, actor, chatId, meta)
          const model = config.groupModel && config.groupModelProvider ? { provider: config.groupModelProvider, model: config.groupModel } : settings.eval.model
          return { replies: chat.proactiveReplies === 'on', model, ...(basis ? { work: { basis, memberId } } : {}) }
        } }, groupCollaborationModel(ctx.llm))
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const schedules = new Schedules({ store, members, engine, sources, privateTurns, groupAllowed: origin => groupIdentity.scheduleAllowed(origin),
        send: message => outbox.send(message), report })
      const evaluateDue = () => {
        if (!this.paused()) schedules.due()
        void collaboration.due()
        const wake = privateTurns.advance()
        engine.evaluateDue(id => privateTurns.ready(id))
        evals.set(evalsHealth(store))
        return wake
      }
      const passes = this.passes = new Passes({ engine: { receive: trigger => store.atomic(() => {
        if (trigger.source === 'feishu' && (store.settings().sources.feishu?.config.identityOnly === true || isFeishuPairingMessage(trigger))) return 'filtered'
        members.claim(trigger)
        const result = engine.receive(trigger)
        if (result === 'stored') privateTurns.receive(trigger)
        return result
      }), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, now: privateTurns.now,
        configured: () => setup.configured(), closing: () => this.closing() })
      const groupRouting = new FeishuGroupRouting(store, commands, ctx.llm, this.lifetime)
      const receiveFeishu = (trigger: Trigger, live: boolean) => {
        if (!live) return passes.receive(trigger)
        return store.atomic(() => {
          const memberId = groupIdentity.observe(trigger)
          const group = memberId && groupIdentity.scheduleOrigin(memberId, trigger)
          if (!group || !allowedSender(store.settings(), { source: 'personal', id: group.memberId })) return passes.receive(trigger)
          const request = personalTrigger(group.memberId, trigger.id, trigger.text.slice(0, 8000), trigger.at)
          if (!sources.scope(request).listened) return 'filtered'
          if (store.triggers.get(request.id)) return 'duplicate'
          store.set(KV.schedules.group(request.id), group)
          return passes.receive(request)
        })
      }
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
        receive: (trigger, origin) => {
          if (trigger.source !== 'feishu') return passes.receive(trigger)
          if (this.closing()) return 'filtered'
          const live = origin === 'live', instance = sources.instance<FeishuConfig>('feishu')
          const config = instance?.config, chat = config?.chats.find(chat => chat.listen === 'smart' && chat.chatId === trigger.meta.chatId)
          if (!chat || !config || trigger.meta.direct !== false) return receiveFeishu(trigger, live)
          if (!instance.enabled || !setup.configured() || !setup.deployment.feishu) return 'filtered'
          const revision = store.blockRevision('source:feishu')
          const memberId = config.identityOnly ? groupIdentity.groupMember(trigger) : undefined
          const authorized = () => {
            if (this.closing() || store.blockRevision('source:feishu') !== revision || !sources.kind('feishu')) return false
            const settings = store.settings()
            if (!config.identityOnly) return !!allowedSender(settings, trigger.actor)
            if (!live) return false
            return !!memberId && memberId === groupIdentity.groupMember(trigger) && (trigger.addressed === 'mention' || config.groupSchedules === true
              && !!allowedSender(settings, { source: 'personal', id: memberId }))
          }
          const message = live ? feishuGroupMessage(trigger, setup.deployment.feishu) : undefined
          const open = message ? collaboration.observe(message) : undefined
          return groupRouting.receive(trigger, live, config, chat, setup.deployment.feishu, store.settings().eval.model,
            () => authorized() || !!open && !this.closing() && store.blockRevision('source:feishu') === revision && !!sources.kind('feishu'),
            addressed => authorized() ? receiveFeishu(addressed, live) : 'filtered',
            memberId ? personalTrigger(memberId, trigger.id, '', trigger.at).id : trigger.id, open)
        } }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, schedules, privateTurns,
        devices, members,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.portal = new Portal({ store, members, settings: this.settings, stateDir: machine.stateDir, engine, schedules, lifetime: this.lifetime,
        workerTurnStartedAt: id => sessions.workerTurnStartedAt(id),
        onMemberStatusChanged: () => { devices.enforceActiveOwners() },
        receive: trigger => passes.receive(trigger), requestPass: () => passes.request() }, adapters.weixin, { pollMs: adapters.bindingPollMs })
      const harnessMcp = this.harnessMcp = new HarnessMcpBridge({ store, devices, identity: surfaceIdentity, portal: this.portal })
      this.disposers.push(surfaces.register(harnessMcp.descriptor))
      const deviceEvents = this.deviceEvents = new DeviceEventIngress({
        store,
        devices,
        identity: surfaceIdentity,
        portal: this.portal,
        resolveSubscriber: adapters.eventSubscriber ?? adapters.formulaSubscriber,
      })
      const formulaIngress = this.formulaIngress = new FormulaIngress({
        store,
        devices,
        identity: surfaceIdentity,
        portal: this.portal,
        deviceEvents,
        provider: adapters.formulaProvider ?? configuredOpenBmbFormulaProvider(),
        resolveSubscriber: adapters.formulaSubscriber ?? adapters.eventSubscriber,
        onError: error => report(error),
      })
      this.disposers.push(() => { formulaIngress.dispose() })
      // Register specialized `/lan/events/formula` before generic `/lan/events/:eventType` so legacy formula payloads keep matching first.
      const lanEndpoints = [harnessMcp.lanEndpoint(), formulaIngress.lanEndpoint(), deviceEvents.lanEndpoint()]
      const portalExtensions = [harnessMcp.portalExtension(), formulaIngress.portalExtension(), deviceEvents.portalExtension()]
      if (machine.portal) {
        this.disposers.push(sources.register(personalKind(id => !!WeixinConfigSchema.parse(store.settings().sources.weixin?.config ?? {}).members?.some(member => member.id === id && member.status === 'active'))))
        this.portalServer = new PortalServer(this.portal, machine.portal, groupIdentity, followUpAuthorization, devices, guests, portalExtensions)
      }
      const voice = this.voiceSurface = new VoiceSurface({
        store, members, devices, identity: surfaceIdentity, guests, lifetime: this.lifetime,
        enabled: () => sources.instance('voice')?.enabled === true,
        personalEnabled: () => store.settings().sources.personal?.enabled === true && sources.instance('personal')?.enabled === true,
        config: () => sources.instance<VoiceConfig>('voice')?.config ?? VoiceConfigSchema.parse({}),
        analyze: adapters.voiceAnalyzer ?? sherpaAnalysis(process.env.CONEST_VOICE_MODELS),
        liveEndpoint: adapters.voiceLiveEndpoint,
        liveKey: adapters.voiceLiveKey ?? configuredLiveKey,
        persona: () => {
          const { revision, config } = prompts.current()
          return { revision, text: config.persona ?? '' }
        },
        portalOrigin: () => {
          const origin = this.portalServer?.origin
          return adapters.voiceLiveEndpoint || origin?.startsWith('https:') ? origin : undefined
        },
        get health() { return sources.healthEntries(['voice']).get('voice')! },
        measure: (metric, elapsed) => performance.record({ role: 'foreground', model: liveModel }, [{ metric, elapsed }]),
        submitMemberTask: (memberId, requestId, text) => {
          this.portal.submit(memberId, requestId, text)
          return true
        },
        frameIntervalMs: adapters.voiceFrameIntervalMs,
      })
      this.disposers.push(surfaces.register(voice.descriptor))
      this.disposers.push(sources.register(voice.kind))
      voice.status(false)
      if (machine.lan) {
        this.lanGateway = new LanGatewayServer(devices, machine.lan, {
          discovery: lanDiscovery,
          health: this.lanHealth,
          httpEndpoints: lanEndpoints,
        })
        this.disposers.push(this.lanGateway.subscribeVoice(voice.attachSession))
      }
      const qqOptions = machine.portal && (adapters.qq ?? qqLaunch())
      const qqTransport = machine.portal && (adapters.qqTransport ?? (qqOptions
        ? (accountId: string) => new OctopTransport({ ...qqOptions, accountId }) : undefined))
      if (qqTransport) {
        const qq = new QqIngress({ store, members, llm: ctx.llm, receive: trigger => passes.receive(trigger), send: message => outbox.send(message),
          config: () => {
            const source = sources.instance<QqConfig>('qq')
            return source?.enabled ? source.config : undefined
          }, personalEnabled: () => store.settings().sources.personal?.enabled === true && sources.instance('personal')?.enabled === true })
        this.disposers.push(sources.register(qq.kind))
        const report = this.context(qq.kind).report
        this.qqRunning = Promise.resolve().then(async () => {
          await this.ready
          if (setup.configured() && !this.lifetime.aborted) await qq.run(qqTransport, this.lifetime, value => report('qq', value))
        }).catch(() => { if (!this.lifetime.aborted) report('qq', { state: 'error', detail: 'QQ could not start' }) })
      }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult {
    // Smart groups take input only through their authenticated Source context.
    if (trigger.source === 'voice') return 'filtered'
    if (trigger.source === 'feishu' && trigger.meta.direct === false && feishuSettings(this.sources).chats
      .some(chat => chat.listen === 'smart' && chat.chatId === trigger.meta.chatId)) return 'filtered'
    return this.passes.receive(trigger)
  }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  private refreshVoice(): void {
    this.voiceSurface.status(!!this.lanGateway?.url)
    this.lanGateway?.refreshVoice()
  }
  private lanEnabled(): boolean { return !!this.machine.lan && (this.store.get(KV.devices.enabled) ?? this.machine.lan.initiallyEnabled ?? true) }

  private applyLan(): Promise<void> {
    const gateway = this.lanGateway
    if (!gateway) return Promise.resolve()
    return this.lanChange = this.lanChange.then(async () => {
      if (this.closing() || !this.lanEnabled()) {
        this.devices.stopDiscovery()
        await gateway.stop()
        this.lanHealth.set({ state: 'paused', detail: 'LAN gateway is off' })
      } else if (!gateway.url) {
        this.lanHealth.set({ state: 'starting', detail: 'Starting LAN gateway' })
        try { this.devices.watchDiscovery(); await gateway.start() }
        catch {
          this.devices.stopDiscovery()
          await gateway.stop()
          this.lanHealth.set({ state: 'error', detail: 'LAN gateway could not start. Check its listen address, port and TLS files.' })
        }
      }
      this.refreshVoice()
    })
  }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Install the product landing route before yielding, so browser handoff cannot fall through to the DSH index.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()), this.performance.startRetention())
    const lan = this.applyLan()
    await this.portalServer?.start()
    this.portal.resume()
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      await lan
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.groupCollaboration.recover()
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    await lan
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks,
      get ready() { return runtime.ready },
      registration: { portal: this.portal, origin: () => this.portalServer?.origin, performance: window => this.performance.view(window),
        devices: { registry: this.devices, status: () => {
          const voice = sources.instance<VoiceConfig>('voice')!
          return { lanUrl: this.lanGateway?.url, lanEnabled: this.lanGateway ? this.lanEnabled() : undefined,
            voice: { enabled: voice.enabled, guests: voice.config.guests, groupWork: voice.config.groupWork,
              devices: voice.config.liveDevices.map(device => device.deviceId), status: this.health.voice?.detail } }
        }, setLan: async enabled => {
          if (!this.lanGateway) throw new PortalError(409, '此部署没有局域网网关配置')
          store.set(KV.devices.enabled, enabled)
          await this.applyLan()
          if (enabled && this.lanEnabled() && !this.lanGateway.url) throw new PortalError(503, '网关启动失败，请检查监听端口与 TLS 配置')
        }, setVoice: async (value, device) => {
          const current = sources.instance<VoiceConfig>('voice')!
          const { enabled = current.enabled, ...config } = value
          let liveDevices = current.config.liveDevices
          if (device) {
            if (device.enabled && !this.devices.hasVoiceSurface(device.id)) throw new PortalError(404, '语音终端不存在或未启用')
            liveDevices = liveDevices.filter(entry => entry.deviceId !== device.id)
            if (device.enabled) liveDevices.push({ deviceId: device.id })
          }
          await settings.save('source:voice', { enabled, config: { ...current.config, ...config, liveDevices } }, store.blockRevision('source:voice'), 'panel')
        } } },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.lanGateway?.refreshVoice()
      this.assessor.stop()
      await Promise.allSettled([this.portal.stop(), this.portalServer?.stop(), this.applyLan(), this.qqRunning])
      this.devices.close()
      await this.lanDiscovery?.close().catch(() => undefined)
      const ids = [this.masterId, ...this.members.routers(), ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
