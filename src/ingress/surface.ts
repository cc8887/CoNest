/**
 * Human-Computer Interaction (HCI) Surface abstraction separating modality-native fast-reply engines
 * from CoNest's single slow authoritative execution core:
 *   - Text interaction surfaces (`modality: 'text'`) use fast text LLMs (`fastReplyEngine: 'llm'`).
 *   - Voice interaction surfaces (`modality: 'voice'`) use full-duplex speech models (`fastReplyEngine: 'full_duplex_voice'`).
 *   - Passive perception / vision event sensors (e.g. formula monitoring) are intentionally outside this layer
 *     and submit structured events directly into CoNest's event ingress.
 */
import type { Trigger } from '../core/model.ts'
import type {
  IdentityFallbackPolicy,
  MemberPrincipal,
  PublicPrincipal,
  SurfacePrincipal,
} from './identity.ts'

export type InteractionModality = 'text' | 'voice'

export type FastReplyEngine = 'llm' | 'full_duplex_voice'

export type ResultDeliveryPolicy = 'origin_channel' | 'durable_personal_space' | 'pickup_page'

export interface SurfaceDescriptor {
  readonly id: string
  readonly source: string
  readonly modality: InteractionModality
  readonly fastReplyEngine: FastReplyEngine
  readonly fallbackPolicy: IdentityFallbackPolicy
  readonly supportsGroupOrPublic: boolean
  readonly defaultResultDelivery: ResultDeliveryPolicy
  readonly label: { readonly zh: string; readonly en: string }
}

export type SurfaceEscalation =
  | {
    readonly kind: 'handled_locally'
    readonly surfaceId: string
    readonly principal: MemberPrincipal | PublicPrincipal
    readonly reason?: string
  }
  | {
    readonly kind: 'delegate_fast_router'
    readonly surfaceId: string
    readonly principal: MemberPrincipal
    readonly trigger: Trigger
  }
  | {
    readonly kind: 'stage_candidate'
    readonly surfaceId: string
    readonly principal: MemberPrincipal | PublicPrincipal
    readonly deviceId: string
    readonly itemName: string
    readonly category: string
    readonly contextSummary?: string
  }
  | {
    readonly kind: 'guest_request'
    readonly surfaceId: string
    readonly principal: PublicPrincipal
    readonly deviceId: string
    readonly captureId: string
    readonly utteranceId: string
    readonly text: string
    readonly speakerId?: string
  }
  | {
    readonly kind: 'escalate_member_task'
    readonly surfaceId: string
    readonly principal: MemberPrincipal
    readonly requestId: string
    readonly text: string
    readonly contextSummary?: string
  }

export type SurfaceCallbackEvent =
  | {
    readonly kind: 'accepted' | 'queued'
    readonly surfaceId: string
    readonly requestId: string
    readonly ticketId?: string
    readonly message: string
    readonly pickupUrl?: string
  }
  | {
    readonly kind: 'attention'
    readonly surfaceId: string
    readonly ticketId: string
    readonly question: string
    readonly delivery: ResultDeliveryPolicy
  }
  | {
    readonly kind: 'result'
    readonly surfaceId: string
    readonly ticketId: string
    readonly summary: string
    readonly delivery: ResultDeliveryPolicy
  }
  | {
    readonly kind: 'error'
    readonly surfaceId: string
    readonly requestId?: string
    readonly message: string
  }

export function expectedFastReplyEngine(modality: InteractionModality): FastReplyEngine {
  return modality === 'voice' ? 'full_duplex_voice' : 'llm'
}

export function isValidSurfaceDescriptor(descriptor: SurfaceDescriptor): boolean {
  return descriptor.id.trim().length > 0
    && descriptor.source.trim().length > 0
    && descriptor.fastReplyEngine === expectedFastReplyEngine(descriptor.modality)
}

/**
 * Runtime catalog of registered HCI interaction surfaces.
 * Enforces the modality-to-fast-engine invariant so text surfaces run LLM fast-replies and voice surfaces run
 * full-duplex speech models without reintroducing legacy ASR -> text-router -> TTS pipelines.
 */
export class SurfaceRegistry {
  private readonly entries = new Map<string, SurfaceDescriptor>()

  register(descriptor: SurfaceDescriptor): () => void {
    if (!isValidSurfaceDescriptor(descriptor)) {
      throw new Error(
        `Invalid HCI surface "${descriptor.id}": modality "${descriptor.modality}" requires fastReplyEngine "${expectedFastReplyEngine(descriptor.modality)}"`,
      )
    }
    this.entries.set(descriptor.id, descriptor)
    return () => {
      if (this.entries.get(descriptor.id) === descriptor) this.entries.delete(descriptor.id)
    }
  }

  get(id: string): SurfaceDescriptor | undefined {
    return this.entries.get(id)
  }

  list(): SurfaceDescriptor[] {
    return [...this.entries.values()]
  }

  byModality(modality: InteractionModality): SurfaceDescriptor[] {
    return this.list().filter(entry => entry.modality === modality)
  }

  byEngine(engine: FastReplyEngine): SurfaceDescriptor[] {
    return this.list().filter(entry => entry.fastReplyEngine === engine)
  }
}

export type SurfaceIdentityContext = {
  readonly surface: SurfaceDescriptor
  readonly principal: SurfacePrincipal
}
