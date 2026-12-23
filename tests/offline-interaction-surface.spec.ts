/**
 * Offline verification of CoNest's unified HCI Interaction Surface abstraction and pre-interaction Identity layer:
 *   1. Text surfaces use fast text LLMs (`llm`), voice surfaces use full-duplex speech models (`full_duplex_voice`),
 *      and passive vision sensors (`formula`) stay decoupled from HCI surfaces.
 *   2. Account-bound private channels (Weixin DM, Personal Portal, QQ DM) fail closed (`require_member`),
 *      never falling back to a public/shared identity.
 *   3. Group chats (Feishu / QQ group opt-in) and shared/unselected voice terminals resolve to `public` shared
 *      principals when no bound member is selected, enforcing zero private tenant access.
 *   4. Paired private voice/CAM terminals resolve to `member` (`device_owner`), support explicit `preferPublic`
 *      override, and revoke immediately upon member suspension or device disablement.
 */
import { describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import {
  isAuthorizedPrincipal,
  isMemberPrincipal,
  isPublicPrincipal,
  principalCapabilities,
} from '../src/ingress/identity.ts'
import { SurfaceRegistry } from '../src/ingress/surface.ts'
import type { QqConfig } from '../src/app/qq-ingress.ts'
import type { AcousticUtterance } from '../src/sources/voice/analysis.ts'
import { startRuntime } from './fixtures/host.ts'

function makeSpeechFrame(amplitude: number, samples = 320): Buffer {
  const buf = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2)
  }
  return buf
}

async function mcpPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: () => Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: () => JSON.parse(text) as Record<string, unknown> }
}

describe('HCI Interaction Surface & Unified Pre-Interaction Identity', () => {
  it('enforces modality-to-fast-engine invariants and separates passive vision sensors from HCI surfaces', async () => {
    const registry = new SurfaceRegistry()
    expect(() => registry.register({
      id: 'bad-legacy-voice',
      source: 'voice',
      modality: 'voice',
      fastReplyEngine: 'llm',
      fallbackPolicy: 'require_member',
      supportsGroupOrPublic: false,
      defaultResultDelivery: 'origin_channel',
      label: { zh: '非法语音拼接', en: 'Invalid legacy voice' },
    })).toThrow('full_duplex_voice')

    expect(() => registry.register({
      id: 'bad-text-duplex',
      source: 'weixin',
      modality: 'text',
      fastReplyEngine: 'full_duplex_voice',
      fallbackPolicy: 'require_member',
      supportsGroupOrPublic: false,
      defaultResultDelivery: 'origin_channel',
      label: { zh: '非法文字双工', en: 'Invalid text duplex' },
    })).toThrow('llm')

    const host = await startRuntime(undefined, { portal: true, lan: { host: '127.0.0.1', port: 0, advertise: false } })
    try {
      const { surfaces } = host.runtime
      const textIds = surfaces.byModality('text').map(s => s.id).sort()
      const voiceIds = surfaces.byModality('voice').map(s => s.id).sort()

      expect(textIds).toEqual(['text-feishu', 'text-personal', 'text-qq', 'text-weixin'])
      expect(voiceIds).toEqual(['voice-live', 'voice-o5-harness'])
      expect(surfaces.byEngine('llm').map(s => s.id).sort()).toEqual(textIds)
      expect(surfaces.byEngine('full_duplex_voice').map(s => s.id).sort()).toEqual(voiceIds)
      // Passive vision monitoring (`formula`) stays decoupled from the HCI surface registry.
      expect(surfaces.list().some(s => s.source === 'formula')).toBe(false)
    } finally {
      await host.stop()
    }
  })

  it('unifies pre-interaction identity across IM accounts, public group fallback, and private vs shared voice terminals', async () => {
    const alice = 'id-alice'
    const bob = 'id-bob'

    const host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({
        ...settings,
        sources: {
          ...settings.sources,
          github: { enabled: false, config: {} },
          personal: { enabled: true, config: {} },
          weixin: {
            enabled: true,
            config: {
              members: [
                { id: alice, displayName: 'Alice', status: 'active' },
                { id: bob, displayName: 'Bob', status: 'disabled' },
              ],
              accounts: [
                { accountId: 'wx-bot-a', ownerId: 'wx-owner-a', memberId: alice, credentialsFile: '/tmp/a.json' },
                { accountId: 'wx-bot-b', ownerId: 'wx-owner-b', memberId: bob, credentialsFile: '/tmp/b.json' },
              ],
            },
          },
        },
        policy: {
          ...settings.policy,
          sources: {
            ...settings.policy.sources,
            personal: { allowed: [{ id: alice }, { id: bob }], admission: {} },
          },
        },
      })
    }, { portal: true, lan: { host: '127.0.0.1', port: 0, advertise: false } })

    try {
      const { surfaceIdentity, devices, harnessMcp, portal } = host.runtime

      // 1. Account-bound Weixin DM (`require_member`): bound active -> member; disabled/unknown -> denied (NEVER public).
      const wxAlice = surfaceIdentity.resolveWeixinDm('wx-bot-a', 'wx-owner-a')
      expect(isMemberPrincipal(wxAlice)).toBe(true)
      expect(wxAlice).toMatchObject({ kind: 'member', memberId: alice, verification: 'account_binding', source: 'weixin' })
      expect(principalCapabilities(wxAlice)).toEqual({
        canFastReply: true,
        canReadPrivateState: true,
        canWritePrivateTicket: true,
        escalationMode: 'direct_member_ticket',
      })

      expect(surfaceIdentity.resolveWeixinDm('wx-bot-b', 'wx-owner-b')).toEqual({
        kind: 'denied', reason: 'member_inactive', source: 'weixin',
      })
      expect(surfaceIdentity.resolveWeixinDm('wx-bot-a', 'stranger')).toEqual({
        kind: 'denied', reason: 'unbound_account', source: 'weixin',
      })

      // 2. Personal Web Portal (`require_member`).
      expect(surfaceIdentity.resolvePersonalPortal(alice, true)).toMatchObject({
        kind: 'member', memberId: alice, verification: 'portal_session', source: 'personal',
      })
      expect(surfaceIdentity.resolvePersonalPortal(alice, false)).toEqual({
        kind: 'denied', reason: 'unauthenticated', source: 'personal',
      })

      // 3. QQ: DMs fail closed; groups resolve bound members and optionally fall back to public group account.
      const qqConfig: QqConfig = {
        appId: '10001',
        botName: 'CoNest',
        groups: [{ conversationId: 'grp-1', listen: 'smart' }],
        bindings: [
          { scope: 'dm', conversationId: 'qq-alice', senderId: 'qq-alice', memberId: alice },
          { scope: 'group', conversationId: 'grp-1', senderId: 'qq-alice', memberId: alice },
        ],
        modelProvider: '',
        model: '',
      }
      expect(surfaceIdentity.resolveQq(qqConfig, {
        accountId: '10001', scope: 'dm', conversationId: 'qq-alice', senderId: 'qq-alice',
      })).toMatchObject({ kind: 'member', memberId: alice, verification: 'account_binding', source: 'qq' })
      expect(surfaceIdentity.resolveQq(qqConfig, {
        accountId: '10001', scope: 'dm', conversationId: 'qq-stranger', senderId: 'qq-stranger',
      })).toEqual({ kind: 'denied', reason: 'unbound_account', source: 'qq' })
      const qqPublicGroup = surfaceIdentity.resolveQq(qqConfig, {
        accountId: '10001', scope: 'group', conversationId: 'grp-1', senderId: 'qq-guest', allowPublicGroup: true,
      })
      expect(isPublicPrincipal(qqPublicGroup)).toBe(true)
      expect(qqPublicGroup).toMatchObject({
        kind: 'public', scope: 'group', spaceId: 'grp-1', ephemeralActorId: 'qq-guest', source: 'qq',
      })

      // 4. Feishu group (`fallback_public`): bound member -> member; unselected/unbound -> public group principal.
      expect(surfaceIdentity.resolveFeishuGroup({
        chatId: 'oc_family', senderId: 'ou_alice', boundMemberId: alice,
      })).toMatchObject({ kind: 'member', memberId: alice, verification: 'account_binding', source: 'feishu' })

      const fsPublic = surfaceIdentity.resolveFeishuGroup({
        chatId: 'oc_family', senderId: 'ou_visitor',
      })
      expect(isPublicPrincipal(fsPublic)).toBe(true)
      expect(fsPublic).toMatchObject({
        kind: 'public', scope: 'group', spaceId: 'oc_family', ephemeralActorId: 'ou_visitor', source: 'feishu',
      })
      expect(principalCapabilities(fsPublic, { publicEscalation: 'group_observation' })).toEqual({
        canFastReply: true,
        canReadPrivateState: false,
        canWritePrivateTicket: false,
        escalationMode: 'group_observation',
      })
      expect(surfaceIdentity.resolveFeishuGroup({
        chatId: 'oc_private', senderId: 'ou_visitor', allowPublicGroup: false,
      })).toEqual({ kind: 'denied', reason: 'public_disabled', source: 'feishu' })

      // 5. Voice / CAM terminals: private bound device -> member; household/shared device -> public fallback.
      let privateCam!: { deviceId: string; token: string }
      const p1 = devices.requestPairing({
        name: 'Alice 书房 CAM',
        surfaces: ['pineacam'],
        onPaired: res => { privateCam = { deviceId: res.deviceId, token: res.token } },
      })
      devices.claimForMember(alice, p1.code)

      let livingRoomCam!: { deviceId: string; token: string }
      const p2 = devices.requestPairing({
        name: '客厅公共 CAM',
        surfaces: ['pineacam'],
        onPaired: res => { livingRoomCam = { deviceId: res.deviceId, token: res.token } },
      })
      devices.claimAsOperator(p2.code, { access: { scope: 'household' } })

      const resolvedPrivate = surfaceIdentity.resolveDeviceToken(privateCam.token, { requiredSurface: 'pineacam' })
      expect(resolvedPrivate.principal).toMatchObject({
        kind: 'member', memberId: alice, verification: 'device_owner', source: 'pineacam', accountRef: privateCam.deviceId,
      })
      // Even a private device can intentionally opt into public mode when identity selection is skipped.
      const optedPublic = surfaceIdentity.resolveVoiceDevice(privateCam.deviceId, {
        requiredSurface: 'pineacam', preferPublic: true,
      })
      expect(isPublicPrincipal(optedPublic)).toBe(true)

      const resolvedPublic = surfaceIdentity.resolveDeviceToken(livingRoomCam.token, { requiredSurface: 'pineacam' })
      expect(resolvedPublic.principal).toMatchObject({
        kind: 'public', scope: 'household', spaceId: livingRoomCam.deviceId, verification: 'public_fallback', source: 'pineacam',
      })
      expect(principalCapabilities(resolvedPublic.principal, { publicEscalation: 'guest_pickup' })).toEqual({
        canFastReply: true,
        canReadPrivateState: false,
        canWritePrivateTicket: false,
        escalationMode: 'guest_pickup',
      })

      // Wrong surface is refused even with a valid token.
      const wrongSurface = surfaceIdentity.resolveDeviceToken(livingRoomCam.token, { requiredSurface: 'voice' })
      expect(isAuthorizedPrincipal(wrongSurface.principal)).toBe(false)
      expect(wrongSurface.principal).toEqual({ kind: 'denied', reason: 'wrong_surface', source: 'voice' })

      // HarnessMcpBridge session_status surfaces `identityScope` without leaking member IDs or private tickets.
      const privateStatus = await harnessMcp.invokeTool(resolvedPrivate.device!, 'session_status', {})
      expect(privateStatus.isError).toBe(false)
      expect(privateStatus.structured).toMatchObject({
        identityScope: 'private_member',
        escalationMode: 'staged_confirmation',
      })
      expect(JSON.stringify(privateStatus.structured)).not.toContain(alice)

      const publicStatus = await harnessMcp.invokeTool(resolvedPublic.device!, 'session_status', {})
      expect(publicStatus.isError).toBe(false)
      expect(publicStatus.structured).toMatchObject({
        identityScope: 'public_shared',
        escalationMode: 'staged_confirmation',
      })

      // Suspending Alice immediately revokes her private device identity via epoch invalidation.
      portal.status(alice, 'disabled')
      expect(surfaceIdentity.resolveDeviceToken(privateCam.token, { requiredSurface: 'pineacam' }).principal).toEqual({
        kind: 'denied', reason: 'device_revoked', source: 'pineacam',
      })
      // Living room household device remains active under the public shared account!
      expect(surfaceIdentity.resolveDeviceToken(livingRoomCam.token, { requiredSurface: 'pineacam' }).principal).toMatchObject({
        kind: 'public', scope: 'household', spaceId: livingRoomCam.deviceId,
      })
    } finally {
      await host.stop()
    }
  })

  it('handles private full-duplex chitchat + follow-up without tickets and blocks delegation when personal space is disabled', async () => {
    const alice = 'voice-priv-alice'
    const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    const calls: Record<string, any>[][] = []
    upstream.on('connection', socket => {
      const index = calls.length
      const events: Record<string, any>[] = []
      calls.push(events)
      const send = (event: unknown) => socket.send(JSON.stringify(event))
      let responded = false
      socket.on('message', raw => {
        const event = JSON.parse(raw.toString())
        events.push(event)
        if (event.type === 'session.start') send({ type: 'session.started', session: { id: `priv-chat-${index}` } })
        if (event.type === 'session.close') send({ type: 'session.closed' })
        if (event.type !== 'session.input_audio.append' || responded) return
        responded = true
        if (index === 0) {
          // Turn 1: stateless fast-reply question (ends with '？' to arm 15s continuation window), no delegation.
          send({ type: 'session.output_transcript.delta', delta: '你打算上午洗还是下午洗？' })
          send({ type: 'session.output_audio.delta', delta: makeSpeechFrame(5000).toString('base64') })
        } else if (index === 1) {
          // Turn 2: follow-up continuation answered directly without delegation.
          send({ type: 'session.output_transcript.delta', delta: '下午微风少尘，比较适合洗车。' })
          send({ type: 'session.output_audio.delta', delta: makeSpeechFrame(4200).toString('base64') })
        } else {
          // Turn 3 & 4: explicit task delegation.
          send({ type: 'session.delegation.created', delegation: { id: `del-priv-${index}`, target: 'client' } })
        }
      })
    })
    await new Promise<void>(resolve => upstream.once('listening', resolve))

    const pending: Array<() => Promise<AcousticUtterance[]>> = []
    let analyzed = 0
    const host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({
        ...settings,
        sources: {
          ...settings.sources,
          github: { enabled: false, config: {} },
          feishu: { enabled: false, config: {} },
          weixin: {
            enabled: false,
            config: {
              accounts: [],
              members: [{ id: alice, displayName: 'Alice', status: 'active' }],
            },
          },
          personal: { enabled: true, config: {} },
          voice: { enabled: true, config: { vadRmsThreshold: 400, vadSilenceMs: 200, maxUtteranceMs: 10_000 } },
        },
        policy: {
          ...settings.policy,
          sources: {
            ...settings.policy.sources,
            personal: { allowed: [{ id: alice }], admission: {} },
          },
        },
      })
    }, {
      portal: true,
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      voiceFrameIntervalMs: 0,
      voiceAnalyzer: () => ({ analyze: async () => { analyzed++; return pending.shift()!() }, close: () => {} }),
      voiceLiveEndpoint: `ws://127.0.0.1:${(upstream.address() as { port: number }).port}/v1/live/sessions`,
      voiceLiveKey: () => 'offline-live-key',
    })

    let ws: WebSocket | undefined
    try {
      let paired!: { deviceId: string; token: string }
      const req = host.runtime.devices.requestPairing({
        name: 'Alice 书房语音屏',
        surfaces: ['voice'],
        onPaired: res => { paired = { deviceId: res.deviceId, token: res.token } },
      })
      host.runtime.devices.claimForMember(alice, req.code)

      const messages: Record<string, any>[] = []
      const audioChunks: Buffer[] = []
      ws = new WebSocket(host.runtime.lanGateway!.url!, { headers: { authorization: `Bearer ${paired.token}` } })
      ws.on('message', (data, isBinary) => {
        if (isBinary) audioChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
        else messages.push(JSON.parse(data.toString()) as Record<string, any>)
      })
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => resolve())
        ws!.once('error', reject)
      })
      await expect.poll(() => messages.some(m => m.type === 'voice_availability' && m.enabled === true)).toBe(true)
      ws.send(JSON.stringify({ type: 'format', encoding: 'pcm_s16le', rate: 16000, channels: 1 }))

      const speak = async (text: string, speaker?: string) => {
        const nextCount = analyzed + 1
        pending.push(async () => [{ text, speaker, startSample: 0, endSample: 640 }])
        for (let i = 0; i < 4; i++) ws!.send(makeSpeechFrame(3600), { binary: true })
        for (let i = 0; i < 10; i++) ws!.send(makeSpeechFrame(0), { binary: true })
        await expect.poll(() => analyzed).toBe(nextCount)
      }

      // 1. Fast-reply chitchat turn: uses private-terminal instructions, plays audio, creates ZERO triggers/tickets.
      await speak('共栖，今天适合洗车吗？', undefined)
      await expect.poll(() => messages.filter(m => m.type === 'voice_state' && m.state === 'turn_complete').length).toBe(1)
      expect(calls[0]![0]!.session.instructions).toContain('paired personal voice terminal')
      expect(messages.some(m => m.type === 'voice_speaker' && m.label === '已绑定成员')).toBe(true)
      expect(audioChunks.length).toBeGreaterThan(0)
      expect(host.runtime.store.tickets.list()).toHaveLength(0)
      expect(host.runtime.store.read.recentTriggers(0, 20)).toHaveLength(0)

      // 2. Follow-up continuation within 15s window without wake name: carries Turn 1 history and still creates ZERO tickets.
      await speak('下午洗', undefined)
      await expect.poll(() => messages.filter(m => m.type === 'voice_state' && m.state === 'turn_complete').length).toBe(2)
      expect(calls[1]![0]!.session.input).toMatchObject([
        { role: 'user', content: [{ text: '共栖，今天适合洗车吗？' }] },
        { role: 'assistant', content: [{ text: '你打算上午洗还是下午洗？' }] },
      ])
      expect(host.runtime.store.tickets.list()).toHaveLength(0)
      expect(host.runtime.store.read.recentTriggers(0, 20)).toHaveLength(0)

      // 3. Disable `personal` source mid-session: delegation must be refused by `delegateMember` with zero triggers created.
      const personalBlock = host.runtime.store.settings().sources.personal ?? { enabled: true, config: {} }
      await host.runtime.settings.save('source:personal', { ...personalBlock, enabled: false },
        host.runtime.store.blockRevision('source:personal'), 'panel')
      await speak('共栖，帮我建一份买菜清单', undefined)
      await expect.poll(() => calls[2]?.some(
        e => e.type === 'session.commentary.append' && e.content.includes('个人空间'),
      )).toBe(true)
      expect(host.runtime.store.read.recentTriggers(0, 20)).toHaveLength(0)
      expect(messages.some(m => m.type === 'voice_pickup')).toBe(false)

      // 4. Re-enable `personal` source: delegation now lands directly in Alice's personal queue without pickup QR.
      await host.runtime.settings.save('source:personal', { ...personalBlock, enabled: true },
        host.runtime.store.blockRevision('source:personal'), 'panel')
      await speak('共栖，帮我整理周末露营清单', undefined)
      await expect.poll(() => calls[3]?.some(
        e => e.type === 'session.commentary.append' && e.content.includes('已提交到你的个人空间'),
      )).toBe(true)
      await expect.poll(() => host.runtime.store.read.recentTriggers(0, 20).some(
        t => t.source === 'personal' && t.actor.id === alice && t.text.includes('周末露营清单'),
      )).toBe(true)
      expect(messages.some(m => m.type === 'voice_pickup')).toBe(false)
    } finally {
      ws?.close()
      try { await host.stop() } finally {
        for (const socket of upstream.clients) socket.terminate()
        await new Promise<void>(resolve => upstream.close(() => resolve()))
      }
    }
  }, 15_000)

  it('enforces shared public fallback, wrong-surface 403, and instant 401 revocation over live /lan/mcp HTTP', async () => {
    const host = await startRuntime(undefined, {
      portal: true,
      lan: { host: '127.0.0.1', port: 0, advertise: false },
    })
    try {
      const lanPort = host.runtime.lanGateway!.port!
      const mcpUrl = `http://127.0.0.1:${lanPort}/lan/mcp`
      const toolsUrl = `http://127.0.0.1:${lanPort}/lan/tools`
      const alice = host.runtime.portal.create('Alice').member.id
      const bob = host.runtime.portal.create('Bob').member.id

      const pair = (name: string, surfaces: ('pineacam' | 'voice')[], claim: (code: string) => void) => {
        let out!: { deviceId: string; token: string }
        const req = host.runtime.devices.requestPairing({
          name, surfaces, onPaired: res => { out = { deviceId: res.deviceId, token: res.token } },
        })
        claim(req.code)
        return out
      }

      const sharedCam = pair('书房共享 CAM', ['pineacam'], code =>
        host.runtime.devices.claimAsOperator(code, {
          access: { scope: 'shared', readers: [alice], controllers: [alice, bob] },
        }))
      const privateCam = pair('Alice 私有 CAM', ['pineacam'], code =>
        host.runtime.devices.claimForMember(alice, code))
      const voiceOnly = pair('客厅纯语音终端', ['voice'], code =>
        host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }))

      const statusCall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_status', arguments: {} } }

      // `shared` scope camera falls back to `public_shared` over live HTTP and never leaks member IDs.
      const sharedRes = await mcpPost(mcpUrl, statusCall, { authorization: `Bearer ${sharedCam.token}` })
      expect(sharedRes.status).toBe(200)
      const sharedBody = sharedRes.json().result as { isError: boolean; structuredContent: Record<string, unknown> }
      expect(sharedBody.isError).toBe(false)
      expect(sharedBody.structuredContent).toMatchObject({
        identityScope: 'public_shared',
        escalationMode: 'staged_confirmation',
      })
      expect(JSON.stringify(sharedBody)).not.toContain(alice)
      expect(JSON.stringify(sharedBody)).not.toContain(bob)

      // `private` scope camera reports `private_member` while keeping physical confirmation and zero member ID leak.
      const privRes = await mcpPost(mcpUrl, statusCall, { authorization: `Bearer ${privateCam.token}` })
      expect(privRes.status).toBe(200)
      const privBody = privRes.json().result as { isError: boolean; structuredContent: Record<string, unknown> }
      expect(privBody.isError).toBe(false)
      expect(privBody.structuredContent).toMatchObject({
        identityScope: 'private_member',
        escalationMode: 'staged_confirmation',
      })
      expect(JSON.stringify(privBody)).not.toContain(alice)

      // Valid token with wrong surface (`voice` hitting `/lan/mcp`) returns 403 Forbidden.
      const wrongSurfaceRes = await mcpPost(mcpUrl, statusCall, { authorization: `Bearer ${voiceOnly.token}` })
      expect(wrongSurfaceRes.status).toBe(403)

      // Suspending Alice immediately revokes her private CAM over both `/lan/mcp` and `/lan/tools/*` (401),
      // while the shared CAM keeps serving `public_shared` normally (200).
      host.runtime.portal.status(alice, 'disabled')
      expect((await mcpPost(mcpUrl, statusCall, { authorization: `Bearer ${privateCam.token}` })).status).toBe(401)
      expect((await mcpPost(`${toolsUrl}/session_status`, {}, { authorization: `Bearer ${privateCam.token}` })).status).toBe(401)

      const sharedAfter = await mcpPost(mcpUrl, statusCall, { authorization: `Bearer ${sharedCam.token}` })
      expect(sharedAfter.status).toBe(200)
      expect((sharedAfter.json().result as { structuredContent: Record<string, unknown> }).structuredContent)
        .toMatchObject({ identityScope: 'public_shared' })
    } finally {
      await host.stop()
    }
  })
})
