/** Shares live group observations between factual follow-ups and inferred work. */
import { key, threadKey, type Engine, type MandateBasis, type OutboundMessage } from '../core/index.ts'
import { checkedImText } from '../infra/text.ts'
import type { GroupMessage, GroupOrigin } from '../ingress/group-collaboration.ts'
import { assessmentOutcome, policyVersion, type RoleModel, type Settings } from '../policy.ts'
import { personalTrigger } from '../sources/personal.ts'
import type { DiscussionTurn, GroupCollaborationModel, GroupDiscussion } from './group-collaboration-model.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

const WINDOW = 10_000
const DISCUSSION = 120_000
const REPLAY = 2 * DISCUSSION
const MAX_TURNS = 36
const words = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const receiptId = (origin: GroupOrigin, kind: 'reply' | 'acknowledgement'): string =>
  key('group-collaboration', origin.channel.source, origin.account, origin.conversation, origin.messageId, kind)

export interface GroupGrant {
  replies: boolean
  model: RoleModel | null
  work?: { basis: MandateBasis; memberId?: string }
}

interface Host {
  store: Store
  engine: Pick<Engine, 'observeGroupWork' | 'settleGroupClaim'>
  settings(): Settings
  grant(origin: GroupOrigin): GroupGrant | undefined
  paused(): boolean
  send(message: OutboundMessage): void
  /** Confirm that the original message and any excerpts are still visible through the active connection. */
  verify?(messages: readonly GroupMessage[], signal: AbortSignal): Promise<boolean>
  lifetime: AbortSignal
  now?: () => number
}

type Turn = { message: GroupMessage; received: number; order: number; withdrawn?: true }
type Room = { turns: Map<string, Turn>; seen: Map<string, number>; order: number; discarded: number }
type Pending = { turn: Turn; room: Room; until: number; expires: number; checked?: { reached: boolean; signature: string }; running?: Promise<void> } &
  ({ kind: 'question' } | { kind: 'work'; ticketId: string; memberId?: string; acknowledgement: boolean; matchedRules: string })

const sameChannel = (a: GroupOrigin['channel'], b: GroupOrigin['channel']): boolean =>
  a.source === b.source && a.thread === b.thread && JSON.stringify(a.address) === JSON.stringify(b.address)
const roomId = ({ channel, account, conversation }: GroupOrigin) => key(channel.source, account, conversation)
const workTopic = (message: GroupMessage) => key(roomId(message), message.topic ?? '')
const identity = (message: GroupMessage): GroupOrigin => {
  const { channel, account, conversation, messageId, participant, at } = message
  return { scope: 'group', channel, account, conversation, messageId, participant, at }
}

/** Holds recent live discussion turns and uses the Engine and Outbox for durable work and replies. */
export class GroupCollaboration {
  private readonly rooms = new Map<string, Room>()
  private readonly pending = new Map<Turn, Pending>()
  private readonly now: () => number
  private timer?: ReturnType<typeof setTimeout>
  private classifying = 0
  private sweepAt = 0

  constructor(private readonly host: Host, private readonly model: GroupCollaborationModel) {
    this.now = host.now ?? Date.now
    host.lifetime.addEventListener('abort', () => clearTimeout(this.timer), { once: true })
  }

  /** Call once on startup. An interrupted live window may have missed a human claim. */
  recover(): void {
    for (const ticket of this.host.store.tickets.open()) {
      if (ticket.groupClaim?.state === 'waiting') this.host.engine.settleGroupClaim(ticket.id, 'The live group claim window was interrupted')
    }
  }

  /** Records evidence before async addressing and offers one assessment of the original turn. */
  observe(message: GroupMessage): ((requireReview?: boolean) => Promise<void>) | undefined {
    const now = this.now(), { lifetime } = this.host
    if (lifetime.aborted || message.scope !== 'group' || !message.participant || !message.messageId || !message.account || !message.conversation
      || !(Math.abs(now - Date.parse(message.at)) <= DISCUSSION) || !this.host.grant(message)) return
    this.prune(now)
    const name = roomId(message)
    let room = this.rooms.get(name)
    if (message.withdrawn) {
      const turn = room?.turns.get(message.messageId)
      if (turn && turn.message.participant === message.participant) {
        turn.withdrawn = true
        void this.due()
      }
      return
    }
    if (!message.text.trim() || room?.seen.has(message.messageId)) return
    if (!room) {
      if (this.rooms.size >= 128) return
      this.rooms.set(name, room = { turns: new Map(), seen: new Map(), order: 0, discarded: 0 })
    }
    const parent = message.replyTo ? room.turns.get(message.replyTo) : undefined
    // A reference may inherit only a verified local topic. A conflicting or unknown reference contributes no evidence.
    if (message.replyTo && (!parent || parent.withdrawn || message.topic !== undefined && message.topic !== parent.message.topic)) return
    const turn = { message: { ...message, text: message.text.slice(0, 8000), topic: message.topic ?? parent?.message.topic }, received: now, order: ++room.order }
    room.turns.set(message.messageId, turn)
    room.seen.set(message.messageId, now)
    if (room.turns.size > MAX_TURNS) {
      const first = room.turns.keys().next().value!
      room.discarded = room.turns.get(first)!.order
      room.turns.delete(first)
    }
    if (room.seen.size > 512) room.seen.delete(room.seen.keys().next().value!)
    void this.due()
    if (message.replyTo || message.mentions?.length || this.host.paused()) return
    const retained = room
    let used = false
    return async (requireReview = false) => {
      if (used) return
      used = true
      await this.consider(turn, retained, requireReview)
    }
  }

  /** Advance eligible windows. Receipts and assignment release are committed together with their respective changes. */
  async due(): Promise<void> {
    if (this.host.lifetime.aborted) return
    this.prune(this.now())
    await Promise.all([...this.pending.values()].map(item => this.review(item)))
    this.arm()
  }

  allowed(message: OutboundMessage): boolean {
    const guard = message.groupDelivery
    if (!guard) return true
    const { origin, expiresAt, ticketId, evidence } = guard, grant = this.host.grant(origin)
    if (!grant?.replies || this.now() >= expiresAt || !sameChannel(origin.channel, message.channel)
      || (message.kind !== 'reply' && message.kind !== 'acknowledgement') || message.id !== receiptId(origin, message.kind)) return false
    const room = this.rooms.get(roomId(origin)), turn = room?.turns.get(origin.messageId)
    if (!turn || turn.withdrawn) return false
    if (!ticketId) return message.kind === 'reply' && !message.ticketId && !!evidence?.length && evidence.every(id => {
      const support = room?.turns.get(id)
      return support && !support.withdrawn && support.message.topic === turn.message.topic && this.host.grant(support.message)
    })
    const ticket = this.host.store.tickets.get(ticketId)
    return message.kind === 'acknowledgement' && message.ticketId === ticketId && ticket?.groupClaim?.state === 'released'
      && !!grant.work && this.host.store.get(KV.members.trigger(ticket.origin.triggerId)) === grant.work.memberId
  }

  private async consider(turn: Turn, room: Room, requireReview: boolean): Promise<void> {
    const { host } = this, { message } = turn
    if (host.lifetime.aborted) return
    const grant = host.grant(message), settings = host.settings()
    const rules = grant?.work && settings.eval.mode !== 'off' ? settings.policy.rules.filter(rule => rule.enabled) : []
    const origin = identity(message)
    const questionId = receiptId(origin, 'reply'), seenQuestion = KV.groupQuestions(questionId)
    const taskId = grant?.work?.memberId ? personalTrigger(grant.work.memberId, receiptId(origin, 'acknowledgement'), '', message.at).id
      : receiptId(origin, 'acknowledgement')
    if (!grant?.model || (!grant.replies && !rules.length) || turn.withdrawn || host.paused()
      || this.classifying >= 8 || this.pending.size >= 64 || host.store.triggers.get(taskId)
      || host.store.receipts.get(questionId) || (host.store.get(seenQuestion) ?? 0) > this.now()) return
    this.classifying++
    try {
      const signal = this.signal()
      const eligible = () => !signal.aborted && !host.paused() && !turn.withdrawn && this.now() < turn.received + DISCUSSION
        && room.discarded <= turn.order && this.pending.size < 64
        && JSON.stringify(host.grant(message)) === JSON.stringify(grant) && policyVersion(settings) === policyVersion(host.settings())
      let discussion = this.discussion(room, turn)
      let result: Awaited<ReturnType<GroupCollaborationModel['consider']>>
      for (;;) {
        result = await this.model.consider(discussion, { replies: grant.replies, rules }, grant.model, signal, requireReview)
        if (!eligible()) return
        const latest = this.discussion(room, turn)
        if (JSON.stringify(discussion) === JSON.stringify(latest)) break
        discussion = latest
      }
      const current = host.grant(message)
      if (!current || JSON.stringify(current) !== JSON.stringify(grant)) return
      const base = { turn, room, until: turn.received + WINDOW, expires: turn.received + DISCUSSION }
      if (result?.action === 'question' && current.replies) {
        host.store.set(seenQuestion, turn.received + REPLAY)
        this.pending.set(turn, { ...base, kind: 'question' })
      }
      if (result?.action === 'work' && current.work && rules.length && policyVersion(settings) === policyVersion(host.settings())) {
        const { assessment } = result
        if (!assessment.intent_evidence || !message.text.includes(assessment.intent_evidence)) return
        const outcome = assessmentOutcome(assessment, settings, 'inferred')
        if (outcome.kind === 'stop') return
        const { memberId, basis } = current.work
        const topic = workTopic(message), until = new Date(base.until).toISOString()
        let coveredBy: string | undefined
        if (outcome.kind === 'accept' && outcome.scope.trim()) {
          const compared = new Map<string, string>()
          let covered: { id: string; scope: string } | undefined
          for (;;) {
            const tickets = this.topicTickets(message, memberId, topic)
            coveredBy = tickets.find(ticket => ticket.id === covered?.id && ticket.mandate.scope === covered.scope
              || ticket.mandate.scope.trim() === outcome.scope.trim())?.id
            if (coveredBy) break
            const batch = tickets.filter(ticket => compared.get(ticket.id) !== ticket.mandate.scope).slice(0, 8)
              .map(ticket => ({ id: ticket.id, scope: ticket.mandate.scope }))
            if (!batch.length) break
            for (const ticket of batch) compared.set(ticket.id, ticket.scope)
            const match = await this.model.coverage(outcome.scope, batch, grant.model, this.signal())
            if (host.lifetime.aborted || host.paused() || turn.withdrawn || this.now() >= base.expires || this.pending.size >= 64
              || policyVersion(settings) !== policyVersion(host.settings()) || JSON.stringify(host.grant(message)) !== JSON.stringify(grant)) return
            if (!match) return
            if (match.action === 'covered') {
              covered = batch.find(ticket => ticket.id === match.ticketId && ticket.scope.includes(match.quote))
              if (!covered) return
            }
            // Read again after the model returns: a ticket may have started, ended, or left the topic meanwhile.
          }
        }
        const privateRequest = memberId && personalTrigger(memberId, receiptId(origin, 'acknowledgement'), message.text, message.at)
        const trigger = privateRequest
          ? { ...privateRequest, addressed: undefined, meta: { ...privateRequest.meta, groupMessageId: message.messageId } }
          : { id: taskId, source: 'group-observation', human: true, actor: { source: message.channel.source, id: message.participant },
            threads: [{ source: 'group-observation', id: taskId }], text: message.text, at: message.at, meta: { groupMessageId: message.messageId } }
        const ticketId = host.store.atomic(() => {
          if (host.store.triggers.get(trigger.id)) return
          if (memberId) host.store.set(KV.members.trigger(trigger.id), memberId)
          if (coveredBy) {
            host.engine.observeGroupWork(trigger, basis, { kind: 'ignore', reason: 'An existing ticket covers this work',
              audit: { ...outcome.audit, covered_by_ticket_id: coveredBy } }, until)
            return
          }
          const decision = host.engine.observeGroupWork(trigger, basis, outcome, until)
          if (decision?.ticketId) host.store.set(KV.groupWorkTopic(decision.ticketId), topic)
          return decision?.ticketId
        })
        if (ticketId && outcome.kind === 'accept') this.pending.set(turn, { ...base, kind: 'work', ticketId, memberId,
          acknowledgement: !!outcome.acknowledgement, matchedRules: JSON.stringify(rules.filter(rule => outcome.rules?.includes(rule.id))) })
      }
      await this.due()
    } catch { /* Invalid assessments or unavailable decisions leave no outward action. */ }
    finally { this.classifying-- }
  }

  private topicTickets(message: GroupMessage, memberId: string | undefined, topic: string) {
    const { store } = this.host, thread = message.thread && store.threads.get(threadKey(message.thread))
    const subscribed = new Set(thread?.subscriptions.filter(id => !thread.context?.includes(id)))
    return store.tickets.open().filter(ticket => {
      if (!ticket.mandate.scope.trim() || !subscribed.has(ticket.id) && store.get(KV.groupWorkTopic(ticket.id)) !== topic) return false
      const owner = store.get(KV.members.trigger(ticket.origin.triggerId))
      return owner === memberId && (owner !== undefined
        || ticket.mandate.actor.source === message.channel.source && ticket.mandate.actor.id === message.participant)
    })
  }

  private review(item: Pending): Promise<void> {
    if (item.running) return item.running
    const run = this.reviewOnce(item).catch(() => {
      if (!this.host.lifetime.aborted) this.close(item, 'Could not verify the live group discussion')
    }).finally(() => {
      item.running = undefined
      // A new event can arrive during a model or source read.
      if (this.pending.has(item.turn)) this.arm()
    })
    item.running = run
    return run
  }

  private async reviewOnce(item: Pending): Promise<void> {
    const { turn, room, until, expires } = item, { message } = turn, { host } = this
    const now = this.now(), grant = host.grant(message), reached = now >= until
    if (turn.withdrawn || !grant?.model || now >= expires || room.discarded > turn.order
      || (item.kind === 'question' ? !grant.replies : !this.workAllowed(item, grant))) {
      this.close(item, 'The group request expired, was withdrawn, or lost authorization')
      return
    }
    if (host.paused() || item.kind === 'question' && !reached) return
    const discussion = this.discussion(room, turn)
    const signature = JSON.stringify(discussion)
    if (reached === item.checked?.reached && signature === item.checked.signature) return
    item.checked = { reached, signature }
    const current = () => !host.lifetime.aborted && !host.paused() && !turn.withdrawn && this.now() < expires
      && this.pending.has(turn) && JSON.stringify(this.discussion(room, turn)) === signature
    const evidence = (citation: { id: string; quote: string }, turns: DiscussionTurn[]) =>
      turns.some(turn => turn.id === citation.id && turn.text.includes(citation.quote)) ? room.turns.get(citation.id)?.message : undefined
    const origin = identity(message)
    if (item.kind === 'work') {
      if (!reached && !discussion.after.length) return
      const result = discussion.after.length ? await this.model.work(discussion, grant.model, this.signal())
        : { action: 'unclaimed' as const }
      if (!current()) { item.checked = undefined; return }
      if (result?.action === 'claimed' && evidence(result.evidence, discussion.after)) {
        this.close(item, 'A participant claimed, completed, or cancelled the work')
      } else if (reached && result?.action === 'unclaimed' && await this.verify([message])) {
        if (!current()) { item.checked = undefined; return }
        const latest = host.grant(message)
        if (!latest || !this.workAllowed(item, latest)) { this.close(item, 'Group work authorization changed'); return }
        host.store.atomic(() => {
          if (host.engine.settleGroupClaim(item.ticketId) && latest.replies && item.acknowledgement) {
            this.send(origin, 'acknowledgement', /\p{Script=Han}/u.test(message.text) ? '我来处理这项工作。' : 'I’ll take care of this.', expires, item.ticketId)
          }
        })
        this.pending.delete(turn)
      } else if (reached) this.close(item, 'Could not confirm that the work was unclaimed')
      return
    }
    const result = await this.model.question(discussion, grant.model, this.signal())
    if (!current()) { item.checked = undefined; return }
    if (result?.action === 'close' && evidence(result.evidence, discussion.after)) { this.pending.delete(turn); return }
    const excerpts = result?.action === 'answer' ? result.excerpts : result?.action === 'ask' ? [result.closingTurn] : []
    const usable = excerpts.flatMap(excerpt => evidence(excerpt, result?.action === 'ask' ? discussion.after : [...discussion.before, ...discussion.after]) ?? [])
    if (!usable.length || usable.length !== excerpts.length) return
    if (result?.action === 'answer' && discussion.after.some(turn => {
      const answer = words(turn.text)
      return turn.replyTo === message.messageId && answer.length > 1 && excerpts.some(excerpt => words(excerpt.quote).includes(answer))
    })) return
    if (!await this.verify([message, ...usable])) return
    if (!current()) { item.checked = undefined; return }
    if (!host.grant(message)?.replies) { this.pending.delete(turn); return }
    const text = result?.action === 'ask' ? result.question : [...new Set(excerpts.map(excerpt => excerpt.quote))].join('\n')
    this.send(origin, 'reply', text, expires, undefined, excerpts.map(excerpt => excerpt.id))
    this.pending.delete(turn)
  }

  private workAllowed(item: Extract<Pending, { kind: 'work' }>, grant: GroupGrant): boolean {
    const { store } = this.host, settings = this.host.settings(), ticket = store.tickets.get(item.ticketId)
    const ruleIds = ticket?.mandate.basis.rules ?? []
    return !!grant.work && grant.work.memberId === item.memberId && settings.eval.mode === 'auto'
      && !!ticket && !ticket.ended && ticket.groupClaim?.state === 'waiting' && ruleIds.length > 0
      && JSON.stringify(settings.policy.rules.filter(rule => rule.enabled && ruleIds.includes(rule.id))) === item.matchedRules
  }

  private verify(messages: GroupMessage[]): Promise<boolean> {
    return this.host.verify?.(messages, AbortSignal.any([this.host.lifetime, AbortSignal.timeout(6000)])) ?? Promise.resolve(true)
  }

  private send(origin: GroupOrigin, kind: 'reply' | 'acknowledgement', text: string, expiresAt: number, ticketId?: string, evidence?: string[]) {
    this.host.send({ id: receiptId(origin, kind), channel: origin.channel, kind, text: checkedImText(text), ...(ticketId ? { ticketId } : {}),
      groupDelivery: { origin, expiresAt, ...(ticketId ? { ticketId } : {}), ...(evidence ? { evidence } : {}) } })
  }

  private close(item: Pending, reason: string): void {
    if (item.kind === 'work') this.host.engine.settleGroupClaim(item.ticketId, reason)
    this.pending.delete(item.turn)
  }

  private discussion(room: Room, origin: Turn): GroupDiscussion {
    const turns = [...room.turns.values()].filter(({ message, received, withdrawn, order }) => !withdrawn
      && message.topic === origin.message.topic && order !== origin.order && received >= origin.received - DISCUSSION
      && (order < origin.order ? Date.parse(message.at) <= Date.parse(origin.message.at) : Date.parse(message.at) >= Date.parse(origin.message.at))
      && this.host.grant(message))
    const view = ({ message }: Turn): DiscussionTurn => ({ id: message.messageId, participant: message.participant,
      text: message.text.slice(0, 1500), at: message.at, ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      ...(message.mentions?.length ? { mentions: message.mentions } : {}) })
    return { origin: view(origin), before: turns.filter(turn => turn.order < origin.order).map(view),
      after: turns.filter(turn => turn.order > origin.order).map(view) }
  }

  private signal(): AbortSignal { return AbortSignal.any([this.host.lifetime, AbortSignal.timeout(25_000)]) }

  private prune(now: number): void {
    if (now >= this.sweepAt) {
      this.sweepAt = now + REPLAY
      const { store } = this.host
      for (const id of store.keys(KV.groupQuestions)) if ((store.get(id) ?? 0) <= now) store.delete(id)
    }
    for (const [name, room] of this.rooms) {
      for (const [id, turn] of room.turns) if (turn.received + DISCUSSION <= now) room.turns.delete(id)
      for (const [id, time] of room.seen) if (time + REPLAY <= now) room.seen.delete(id)
      if (!room.seen.size) this.rooms.delete(name)
    }
  }

  private arm(): void {
    clearTimeout(this.timer)
    if (this.host.lifetime.aborted) return
    const now = this.now()
    let next = Infinity
    for (const item of this.pending.values()) {
      next = Math.min(next, item.expires)
      if (item.until > now) next = Math.min(next, item.until)
      else if (!item.checked?.reached && !item.running && !this.host.paused()) next = now
    }
    for (const room of this.rooms.values()) {
      for (const turn of room.turns.values()) next = Math.min(next, turn.received + DISCUSSION)
      for (const time of room.seen.values()) next = Math.min(next, time + REPLAY)
    }
    if (next < Infinity) {
      this.timer = setTimeout(() => { void this.due() }, Math.max(1, next - now))
      this.timer.unref()
    }
  }
}
