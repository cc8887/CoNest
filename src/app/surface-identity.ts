/**
 * Host-owned unified pre-interaction identity resolver across IM accounts, personal web sessions, group chats,
 * and full-duplex LAN voice/CAM terminals.
 *
 * Models and untrusted channel frames never choose their own tenant identity: every interaction surface submits
 * transport-verified credentials here to obtain a `member`, `public`, or `denied` principal.
 */
import { key, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { allowedSender } from '../policy.ts'
import { WeixinConfigSchema, weixinAccounts } from '../sources/weixin-config.ts'
import type {
  IdentityFallbackPolicy,
  PublicPrincipal,
  SurfacePrincipal,
} from '../ingress/identity.ts'
import type { DeviceRegistry } from './devices/registry.ts'
import type { DeviceSurface, LanDeviceRecord } from './devices/types.ts'
import type { GroupIdentity } from './group-identity.ts'
import type { Members } from './members.ts'
import type { QqConfig } from './qq-ingress.ts'
import type { Store } from './store.ts'

export interface SurfaceIdentityHost {
  readonly store: Store
  readonly members: Pick<Members, 'isActiveMember' | 'isolated'>
  readonly devices?: Pick<DeviceRegistry, 'activeDevice' | 'authenticateInboundToken'>
  readonly groupIdentity?: Pick<GroupIdentity, 'groupMember'>
  readonly personalEnabled?: () => boolean
}

export interface VoiceDeviceIdentityOptions {
  readonly requiredSurface?: DeviceSurface
  /** When false, household/shared devices fail closed instead of falling back to a public principal. Defaults to true. */
  readonly allowPublicFallback?: boolean
  /** Explicitly opt into the public/shared space even when a device has a private owner. */
  readonly preferPublic?: boolean
  readonly ephemeralSpeakerId?: string
  readonly source?: string
}

export interface FeishuGroupIdentityInput {
  readonly chatId: string
  readonly senderId: string
  readonly trigger?: Trigger
  readonly boundMemberId?: string
  /** When true (default), unbound senders fall back to a shared/public group principal. */
  readonly allowPublicGroup?: boolean
}

export interface QqIdentityInput {
  readonly accountId: string
  readonly scope: 'dm' | 'group'
  readonly conversationId: string
  readonly senderId: string
  readonly allowPublicGroup?: boolean
}

/** Resolves transport-verified accounts, browser sessions, group senders, and LAN devices into unified `SurfacePrincipal`s. */
export class SurfaceIdentityResolver {
  constructor(private readonly host: SurfaceIdentityHost) {}

  private isPersonalAllowed(memberId: string): boolean {
    if (!this.host.members.isActiveMember(memberId)) return false
    if (this.host.personalEnabled && !this.host.personalEnabled()) return false
    return !!allowedSender(this.host.store.settings(), { source: 'personal', id: memberId })
  }

  private publicPrincipal(
    source: string,
    spaceId: string,
    scope: PublicPrincipal['scope'],
    ephemeralActorId?: string,
  ): PublicPrincipal {
    return {
      kind: 'public',
      source,
      spaceId,
      scope,
      verification: 'public_fallback',
      ...(ephemeralActorId ? { ephemeralActorId } : {}),
    }
  }

  /** Weixin DMs are strictly account-bound (`require_member`) and never fall back to a public principal. */
  resolveWeixinDm(accountId: string, ownerId: string): SurfacePrincipal {
    const settings = this.host.store.settings()
    const config = WeixinConfigSchema.parse(settings.sources.weixin?.config ?? {})
    const binding = weixinAccounts(config, false).find(
      account => account.accountId === accountId && account.ownerId === ownerId,
    )
    if (!binding) return { kind: 'denied', reason: 'unbound_account', source: 'weixin' }
    const pin = this.host.store.get(KV.members.binding(accountId))
    if (pin && (pin.ownerId !== ownerId || pin.memberId !== binding.memberId)) {
      return { kind: 'denied', reason: 'policy_blocked', source: 'weixin' }
    }
    if (!this.host.members.isActiveMember(binding.memberId)) {
      return { kind: 'denied', reason: 'member_inactive', source: 'weixin' }
    }
    return {
      kind: 'member',
      memberId: binding.memberId,
      verification: 'account_binding',
      source: 'weixin',
      accountRef: `${accountId}:${ownerId}`,
    }
  }

  /** Personal web sessions are strictly cookie-authenticated (`require_member`). */
  resolvePersonalPortal(memberId: string, authenticated: boolean): SurfacePrincipal {
    if (!authenticated) return { kind: 'denied', reason: 'unauthenticated', source: 'personal' }
    if (!this.host.members.isActiveMember(memberId)) {
      return { kind: 'denied', reason: 'member_inactive', source: 'personal' }
    }
    return {
      kind: 'member',
      memberId,
      verification: 'portal_session',
      source: 'personal',
      accountRef: memberId,
    }
  }

  /**
   * Resolve a QQ sender from account bindings.
   * DMs fail closed (`require_member`); group chats may fall back to a shared group principal when opted in.
   */
  resolveQq(config: QqConfig | undefined, input: QqIdentityInput): SurfacePrincipal {
    if (!config || config.appId !== input.accountId) {
      return { kind: 'denied', reason: 'policy_blocked', source: 'qq' }
    }
    const row = config.bindings.find(
      item => item.scope === input.scope
        && item.conversationId === input.conversationId
        && item.senderId === input.senderId,
    )
    if (row) {
      const pinKey = KV.qq.binding(key(input.accountId, input.scope, input.conversationId, input.senderId))
      const pin = this.host.store.get(pinKey)
      if (pin && pin !== row.memberId) {
        return { kind: 'denied', reason: 'policy_blocked', source: 'qq' }
      }
      if (!this.isPersonalAllowed(row.memberId)) {
        return { kind: 'denied', reason: 'member_inactive', source: 'qq' }
      }
      return {
        kind: 'member',
        memberId: row.memberId,
        verification: 'account_binding',
        source: 'qq',
        accountRef: `${input.accountId}:${input.scope}:${input.senderId}`,
      }
    }
    if (input.scope === 'group' && input.allowPublicGroup) {
      return this.publicPrincipal('qq', input.conversationId, 'group', input.senderId)
    }
    return {
      kind: 'denied',
      reason: input.scope === 'group' ? 'public_disabled' : 'unbound_account',
      source: 'qq',
    }
  }

  /**
   * Resolve a Feishu group sender: verified bound members map to their private tenant, while unbound senders
   * (or groups without individual identity selection) default to the group's public/shared principal.
   */
  resolveFeishuGroup(input: FeishuGroupIdentityInput): SurfacePrincipal {
    const memberId = input.boundMemberId
      ?? (input.trigger ? this.host.groupIdentity?.groupMember(input.trigger) : undefined)
    if (memberId) {
      if (!this.host.members.isActiveMember(memberId)) {
        return { kind: 'denied', reason: 'member_inactive', source: 'feishu' }
      }
      return {
        kind: 'member',
        memberId,
        verification: 'account_binding',
        source: 'feishu',
        accountRef: `${input.chatId}:${input.senderId}`,
      }
    }
    if (input.allowPublicGroup === false) {
      return { kind: 'denied', reason: 'public_disabled', source: 'feishu' }
    }
    return this.publicPrincipal('feishu', input.chatId, 'group', input.senderId)
  }

  /**
   * Resolve a paired LAN voice/CAM terminal into a verified principal:
   *   - `private` device with an active owner -> `member` (`device_owner`), unless `preferPublic` is requested.
   *   - `household` / `shared` device (no single member selected) -> `public` shared terminal principal.
   *   - Disabled, unknown, wrong-surface, or suspended-owner device -> `denied`.
   */
  resolveVoiceDevice(deviceId: string, options: VoiceDeviceIdentityOptions = {}): SurfacePrincipal {
    const source = options.source ?? options.requiredSurface ?? 'voice'
    const record = this.host.devices?.activeDevice(deviceId)
    if (!record) return { kind: 'denied', reason: 'device_revoked', source }
    return this.resolveDeviceRecord(record, options)
  }

  /** Authenticate an inbound bearer token and resolve its pre-interaction principal in one step. */
  resolveDeviceToken(
    rawToken: string | undefined,
    options: VoiceDeviceIdentityOptions = {},
  ): { device?: LanDeviceRecord; principal: SurfacePrincipal } {
    const source = options.source ?? options.requiredSurface ?? 'voice'
    if (!rawToken) return { principal: { kind: 'denied', reason: 'unauthenticated', source } }
    const device = this.host.devices?.authenticateInboundToken(rawToken)
    if (!device) return { principal: { kind: 'denied', reason: 'device_revoked', source } }
    return { device, principal: this.resolveDeviceRecord(device, options) }
  }

  /** Resolve a previously authenticated `LanDeviceRecord` into `member`, `public`, or `denied`. */
  resolveDeviceRecord(record: LanDeviceRecord, options: VoiceDeviceIdentityOptions = {}): SurfacePrincipal {
    const source = options.source ?? options.requiredSurface ?? (record.surfaces.includes('pineacam') ? 'pineacam' : 'voice')
    if (record.status !== 'active') return { kind: 'denied', reason: 'device_revoked', source }
    if (options.requiredSurface && !record.surfaces.includes(options.requiredSurface)) {
      return { kind: 'denied', reason: 'wrong_surface', source }
    }
    if (record.access.scope === 'private' && !options.preferPublic) {
      const ownerId = record.access.ownerMemberId
      if (!this.host.members.isActiveMember(ownerId)) {
        return { kind: 'denied', reason: 'member_inactive', source }
      }
      return {
        kind: 'member',
        memberId: ownerId,
        verification: 'device_owner',
        source,
        accountRef: record.id,
      }
    }
    if (options.allowPublicFallback === false) {
      return { kind: 'denied', reason: 'public_disabled', source }
    }
    const scope: PublicPrincipal['scope'] = record.access.scope === 'household'
      ? 'household'
      : record.access.scope === 'shared'
        ? 'shared'
        : 'public'
    return this.publicPrincipal(source, record.id, scope, options.ephemeralSpeakerId)
  }

  /** Resolve an explicit fallback policy for any surface that receives an optional member identity. */
  resolveWithPolicy(input: {
    source: string
    spaceId: string
    scope: PublicPrincipal['scope']
    memberId?: string
    verification?: Exclude<SurfacePrincipal extends { verification: infer V } ? V : never, 'public_fallback'>
    accountRef?: string
    ephemeralActorId?: string
    policy: IdentityFallbackPolicy
  }): SurfacePrincipal {
    if (input.memberId) {
      if (!this.host.members.isActiveMember(input.memberId)) {
        return { kind: 'denied', reason: 'member_inactive', source: input.source }
      }
      return {
        kind: 'member',
        memberId: input.memberId,
        verification: input.verification ?? 'account_binding',
        source: input.source,
        accountRef: input.accountRef ?? input.memberId,
      }
    }
    if (input.policy === 'fallback_public') {
      return this.publicPrincipal(input.source, input.spaceId, input.scope, input.ephemeralActorId)
    }
    return { kind: 'denied', reason: 'unbound_account', source: input.source }
  }
}
