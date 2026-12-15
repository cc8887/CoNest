/** Admission and pickup for a physically present, unregistered voice participant. */
import { key, latestReport, liveTicket, ticketStage, type Engine, type OutboundMessage, type ScopeResult, type Ticket, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Members } from './members.ts'
import { portalDigest, portalNonce } from './portal-credentials.ts'
import { PortalError } from './portal.ts'
import type { Store } from './store.ts'

export interface VoiceRequest {
  readonly deviceId: string
  readonly guestId: string
  readonly inviteDigest?: string
  readonly inviteExpiresAt: number
  readonly ticketId?: string
}

const codeLifetime = 30 * 60_000
const accessSeconds = 7 * 86_400
const requestTrigger = (id: string) => `voice:${id}`

/** Persists a guest request's work grant and exchanges its one-time pickup code for single-request access. */
export class VoiceGuests {
  constructor(private readonly store: Store, private readonly members: Members,
    private readonly engine: Pick<Engine, 'receive' | 'attach'>, private readonly requestPass: () => void) {}

  scope = (meta: Record<string, unknown>): ScopeResult | undefined => {
    if (typeof meta.voiceRequest !== 'string') return undefined
    const request = this.store.get(KV.voice.request(meta.voiceRequest))
    if (!request || request.deviceId !== meta.deviceId || request.guestId !== meta.guestId || !this.members.isVoiceGuest(request.guestId))
      return { listened: false, reason: 'voice_intake_required' }
    return { listened: true, observed: false, verifiedActor: request.guestId }
  }

  submit(deviceId: string, captureId: string, utterance: string, text: string, currentGuest?: string) {
    const requestId = key(deviceId, captureId, utterance)
    return this.store.atomic(() => {
      if (this.store.get(KV.voice.request(requestId))) return undefined
      const guestId = currentGuest && this.members.isVoiceGuest(currentGuest) ? currentGuest : this.members.createVoiceGuest()
      const code = portalNonce()
      const request: VoiceRequest = { guestId, deviceId, inviteDigest: portalDigest(code), inviteExpiresAt: Date.now() + codeLifetime }
      this.store.set(KV.voice.request(requestId), request)
      const trigger = this.trigger(requestId, request, requestTrigger(requestId), text)
      this.store.set(KV.members.trigger(trigger.id), guestId)
      if (this.engine.receive(trigger) !== 'stored') throw new Error('Verified voice request could not be recorded')
      this.store.afterCommit(this.requestPass)
      return { guestId, requestId, code }
    })
  }

  accepted(ticket: Ticket): { requestId: string; deviceId: string; receivedAt: string } | undefined {
    const trigger = this.store.triggers.get(ticket.origin.triggerId)
    const id = trigger?.meta.voiceRequest
    if (typeof id !== 'string' || ticket.origin.triggerId !== requestTrigger(id)) return undefined
    const entry = this.store.get(KV.voice.request(id))
    if (!entry || entry.ticketId || ticket.mandate.basis.via !== 'verifiedSource' || entry.guestId !== ticket.mandate.actor.id) return undefined
    this.store.set(KV.voice.request(id), { ...entry, ticketId: ticket.id })
    return { requestId: id, deviceId: entry.deviceId, receivedAt: trigger!.at }
  }

  localDelivery(message: OutboundMessage): boolean {
    const { source, address, thread } = message.channel
    if (source !== 'voice' || address.scope !== 'guest' || !address.requestId || thread !== `voice:${address.requestId}`) return false
    const request = this.store.get(KV.voice.request(address.requestId))
    return !!request && (!message.ticketId || message.ticketId === request.ticketId)
  }

  exchange(id: string, code: string): { token: string; maxAge: number } {
    return this.store.atomic(() => {
      const request = this.store.get(KV.voice.request(id))
      if (!request || request.inviteExpiresAt <= Date.now() || request.inviteDigest !== portalDigest(code))
        throw new PortalError(401, '取件码已失效或已使用')
      const token = portalNonce()
      this.store.set(KV.voice.pickup(portalDigest(token)), { requestId: id, expiresAt: Date.now() + accessSeconds * 1000 })
      const { inviteDigest: _used, ...remaining } = request
      this.store.set(KV.voice.request(id), remaining)
      return { token, maxAge: accessSeconds }
    })
  }

  private authenticate(id: string, token?: string): VoiceRequest {
    const access = token && this.store.get(KV.voice.pickup(portalDigest(token)))
    const request = access && access.requestId === id && access.expiresAt > Date.now() && this.store.get(KV.voice.request(id))
    if (!request) throw new PortalError(401, '请使用本单取件码')
    return request
  }

  view(id: string, token?: string) {
    const request = this.authenticate(id, token)
    const trigger = this.store.triggers.get(requestTrigger(id))
    const decisionId = trigger && this.store.triggers.disposition(trigger.id)?.decisionId
    const decision = decisionId ? this.store.decisions.get(decisionId) : undefined
    const ticket = request.ticketId ? this.store.tickets.get(request.ticketId) : undefined
    const stage = ticket && ticketStage(ticket)
    return { text: trigger?.text ?? '', status: stage?.stage === 'working' && stage.action === 'queued' ? 'queued' : stage?.stage ?? (decision ? 'closed' : 'received'), ticket: ticket && {
      id: ticket.id, title: ticket.title, summary: latestReport(ticket)?.summary ?? '',
      ended: ticket.ended?.outcome, question: liveTicket(ticket) ? ticket.attention?.question : undefined,
    }, messages: this.store.receipts.forThread(`voice:${id}`).filter(message => !message.ticketId || message.ticketId === ticket?.id).map(({ text }) => text) }
  }

  answer(id: string, token: string | undefined, requestId: string, text: string): void {
    this.store.atomic(() => {
      const request = this.authenticate(id, token)
      const triggerId = `voice:${key(id, requestId)}`
      if (this.store.triggers.get(triggerId)) return
      const ticket = request.ticketId ? this.store.tickets.get(request.ticketId) : undefined
      if (!ticket || !liveTicket(ticket) || !ticket.attention) throw new PortalError(409, '本单当前没有待回复的问题')
      const trigger = this.trigger(id, request, triggerId, text)
      this.store.set(KV.members.trigger(triggerId), request.guestId)
      if (this.engine.receive(trigger) !== 'stored') throw new Error('Verified voice answer could not be recorded')
      if (!this.store.triggers.disposition(triggerId)?.fanout.includes(ticket.id)) this.engine.attach(ticket.id, triggerId)
      this.store.afterCommit(this.requestPass)
    })
  }

  private trigger(id: string, request: VoiceRequest, triggerId: string, text: string): Trigger {
    return {
      id: triggerId, source: 'voice', actor: { source: 'voice', id: request.guestId }, human: true, addressed: 'mention',
      threads: [{ source: 'voice', id }], at: new Date().toISOString(), text,
      channel: { source: 'voice', thread: `voice:${id}`, address: { scope: 'guest', requestId: id, messageId: triggerId } },
      meta: { voiceRequest: id, guestId: request.guestId, deviceId: request.deviceId },
    }
  }
}
