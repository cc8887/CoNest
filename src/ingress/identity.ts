/**
 * Unified pre-interaction identity and authorization contract across all human-computer interaction surfaces.
 *
 * Host adapters resolve every inbound conversation or device session into one of three principals before any
 * fast-reply engine or slow-core escalation runs:
 *   - `member`: an active, verified CoNest personal tenant (bound via IM account, portal session, private device,
 *     or explicit delegated confirmation).
 *   - `public`: a shared/group/public surface identity used when a channel supports multi-person or unselected
 *     identity access (e.g., living-room voice terminal or public group chat). Zero direct access to private tenant data.
 *   - `denied`: fail-closed refusal when credentials are invalid, revoked, suspended, or public fallback is disallowed.
 */

export type IdentityVerification =
  | 'account_binding'
  | 'portal_session'
  | 'device_owner'
  | 'delegated_confirmation'
  | 'public_fallback'

export type IdentityFallbackPolicy = 'require_member' | 'fallback_public'

export type IdentityDenyReason =
  | 'unauthenticated'
  | 'unbound_account'
  | 'member_inactive'
  | 'device_revoked'
  | 'wrong_surface'
  | 'public_disabled'
  | 'policy_blocked'

export type PublicSpaceScope = 'group' | 'household' | 'shared' | 'public'

export interface MemberPrincipal {
  readonly kind: 'member'
  readonly memberId: string
  readonly verification: Exclude<IdentityVerification, 'public_fallback'>
  readonly source: string
  readonly accountRef: string
}

export interface PublicPrincipal {
  readonly kind: 'public'
  readonly spaceId: string
  readonly scope: PublicSpaceScope
  readonly verification: 'public_fallback'
  readonly source: string
  readonly ephemeralActorId?: string
}

export interface DeniedPrincipal {
  readonly kind: 'denied'
  readonly reason: IdentityDenyReason
  readonly source: string
}

export type SurfacePrincipal = MemberPrincipal | PublicPrincipal | DeniedPrincipal

export type PublicEscalationMode = 'staged_confirmation' | 'guest_pickup' | 'group_observation'

export type EscalationMode = 'direct_member_ticket' | PublicEscalationMode | 'none'

export interface PrincipalCapabilities {
  readonly canFastReply: boolean
  readonly canReadPrivateState: boolean
  readonly canWritePrivateTicket: boolean
  readonly escalationMode: EscalationMode
}

export function isAuthorizedPrincipal(principal: SurfacePrincipal): principal is MemberPrincipal | PublicPrincipal {
  return principal.kind !== 'denied'
}

export function isMemberPrincipal(principal: SurfacePrincipal): principal is MemberPrincipal {
  return principal.kind === 'member'
}

export function isPublicPrincipal(principal: SurfacePrincipal): principal is PublicPrincipal {
  return principal.kind === 'public'
}

/**
 * Derive host-enforced interaction capabilities from a verified principal.
 * Public/shared principals can always engage in stateless fast replies, never read or directly mutate private
 * member tenants, and escalate slow work only through bounded public flows (staged drafts, guest pickup, or group review).
 */
export function principalCapabilities(
  principal: SurfacePrincipal,
  options: {
    publicEscalation?: PublicEscalationMode
    requirePhysicalConfirmation?: boolean
  } = {},
): PrincipalCapabilities {
  if (principal.kind === 'denied') {
    return {
      canFastReply: false,
      canReadPrivateState: false,
      canWritePrivateTicket: false,
      escalationMode: 'none',
    }
  }
  if (principal.kind === 'public') {
    return {
      canFastReply: true,
      canReadPrivateState: false,
      canWritePrivateTicket: false,
      escalationMode: options.publicEscalation ?? 'staged_confirmation',
    }
  }
  if (options.requirePhysicalConfirmation) {
    return {
      canFastReply: true,
      canReadPrivateState: false,
      canWritePrivateTicket: false,
      escalationMode: 'staged_confirmation',
    }
  }
  return {
    canFastReply: true,
    canReadPrivateState: true,
    canWritePrivateTicket: true,
    escalationMode: 'direct_member_ticket',
  }
}
