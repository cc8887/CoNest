/** Collects consecutive private messages before routing, without merging their original Triggers or Evals. */
import { key, type Candidate, type EngineForMainSession, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { allowedSender } from '../policy.ts'
import type { Members } from './members.ts'
import type { Store } from './store.ts'

export interface PrivateTurn {
  id: string
  triggerIds: string[]
  deadline: number
  sealed?: true
}

export interface PrivateTurnTiming {
  now?: () => number
  quietMs?: number
  maxMs?: number
}

export interface PrivateTurnAction {
  trigger_id: string
  turn_revision?: number | undefined
  covered_trigger_ids?: string[] | undefined
}

const keys = KV.privateTurns

/** A guarded action lost its candidate or revision while the model was preparing it. */
export class PrivateTurnChanged extends Error {
  constructor() { super('This private turn changed or was already handled. Use the latest private_turn card and its revision.') }
}

/** Owns the durable collection deadline and the action boundary for a member's private conversation turn. */
export class PrivateTurns {
  readonly now: () => number
  private readonly quietMs: number
  private readonly maxMs: number

  constructor(private readonly store: Store, private readonly members: Pick<Members, 'canTrigger'>,
    private readonly engine: Pick<EngineForMainSession, 'candidate' | 'decide'>, timing: PrivateTurnTiming = {}) {
    this.now = timing.now ?? Date.now
    this.quietMs = timing.quietMs ?? 1200
    this.maxMs = timing.maxMs ?? 3000
  }

  /** Track a newly stored Trigger inside its admission transaction. Duplicate deliveries never reach this method. */
  receive(trigger: Trigger): void {
    const address = trigger.channel?.address
    const member = this.store.get(KV.members.trigger(trigger.id))
    const account = address?.channelId ?? address?.accountId
    if (!this.quietMs || !member || !trigger.human || trigger.addressed !== 'direct' || address?.scope !== 'dm'
      || !account || !address.conversationId || trigger.meta.replyToTriggerId || trigger.meta.groupAddress
      || Array.isArray(trigger.meta.parts) && trigger.meta.parts.some(part => part?.type !== 'text')
      || !trigger.text.trim() || /^\s*\/(?:stop|abort|cancel|status)(?:\s|$)/i.test(trigger.text)
      || this.store.triggers.disposition(trigger.id)?.fanout.length || !allowedSender(this.store.settings(), trigger.actor)) return
    const scope = keys.current(key(trigger.channel!.source, account, address.conversationId, trigger.actor.id, member))
    const currentId = this.store.get(scope)
    const current = currentId && this.store.get(keys.record(currentId))
    const now = this.now()
    const turn = current && !current.sealed && current.deadline > now
      ? current : { id: trigger.id, triggerIds: [], deadline: now + this.maxMs }
    turn.triggerIds.push(trigger.id)
    this.store.set(scope, turn.id)
    this.store.set(keys.record(turn.id), turn)
    this.store.set(keys.trigger(trigger.id), turn.id)
    this.store.set(keys.due(turn.id), Math.min(now + this.quietMs, turn.deadline))
  }

  idFor(triggerId: string): string | undefined { return this.store.get(keys.trigger(triggerId)) }
  /** Returns the next clock wake-up and releases elapsed collection windows. */
  advance(): number | undefined {
    const now = this.now()
    let next = Infinity
    for (const name of this.store.keys(keys.due)) {
      const due = this.store.get(name) ?? 0
      if (due <= now) this.store.delete(name)
      else next = Math.min(next, due)
    }
    return Number.isFinite(next) ? next : undefined
  }

  ready(triggerId: string): boolean {
    const id = this.idFor(triggerId)
    return !id || !this.store.get(keys.due(id))
  }

  /** A single delivery for the active original Evals of this turn, in arrival order. */
  delivery(turnId: string) {
    const turn = this.store.get(keys.record(turnId))
    if (!turn || this.store.get(keys.due(turnId))) return
    const active = turn.triggerIds.flatMap(id => {
      const candidate = this.engine.candidate(id)
      const trigger = candidate?.triggers.find(item => item.id === id)
      return candidate && trigger ? [{ candidate, trigger }] : []
    })
    const candidate = active.at(-1)?.candidate
    if (!candidate) return
    const messageLimit = Math.max(160, Math.floor(16_000 / active.length))
    const messages = active.map(({ trigger }) => ({ trigger_id: trigger.id, at: trigger.at,
      text: trigger.text.slice(0, messageLimit), ...(trigger.text.length > messageLimit ? { read: `trigger/${trigger.id}` } : {}),
    }))
    const evalIds = [...new Set(active.map(({ candidate }) => candidate.evalId))]
    return { candidate, evalIds, id: key('private-turn-delivery', turnId, ...evalIds),
      card: { id: turnId, revision: turn.triggerIds.length, messages } }
  }

  /**
   * Validate the exact turn revision and same-member coverage inside the caller's write transaction.
   * Keep original messages separately decidable and seal membership at the first successful write.
   */
  action(session: string, request: PrivateTurnAction): { primary: Candidate; settle(): void } | undefined {
    const { trigger_id: triggerId, turn_revision: revision, covered_trigger_ids: covered = [] } = request
    const id = this.idFor(triggerId), turn = id && this.store.get(keys.record(id))
    if (!turn) {
      if (revision !== undefined || covered.length) throw new PrivateTurnChanged()
      return
    }
    if (this.store.get(keys.due(turn.id)) || (revision ?? 1) !== turn.triggerIds.length) throw new PrivateTurnChanged()
    if (covered.length !== new Set(covered).size || covered.includes(triggerId)) throw new Error('Use each additional covered Trigger ID once.')
    const candidates = [triggerId, ...covered].map(item => {
      if (!turn.triggerIds.includes(item) || !this.members.canTrigger(session, item)) throw new PrivateTurnChanged()
      const candidate = this.engine.candidate(item)
      if (candidate?.strength !== 'explicit') throw new PrivateTurnChanged()
      return { item, candidate }
    })
    return { primary: candidates[0]!.candidate, settle: () => {
      for (const { item, candidate } of candidates.slice(1)) {
        const decision = this.engine.decide(item, { kind: 'ignore', evalId: candidate.evalId,
          reason: `Handled with private message ${triggerId}` })
        if (decision.kind !== 'ignore') throw new PrivateTurnChanged()
      }
      this.store.set(keys.record(turn.id), { ...turn, sealed: true })
    } }
  }
}
