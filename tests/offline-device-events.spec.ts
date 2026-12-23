/**
 * Offline verification of the generic device/vision event ingress (`POST /lan/events` & `/lan/events/:eventType`):
 *   1. Supports arbitrary CAM/sensor event types (`water_prep`, `formula_prep`, `baby_food_prep`, custom types)
 *      without hardcoding per-event routes, enriching Triggers with cross-event same-day category timelines.
 *   2. Enforces unified device auth (`vision` / `pineacam` accepted, `voice`-only 403, suspended owner 401),
 *      shared-device subscriber authorization (409 when unbound), and tenant isolation across Portal APIs.
 *   3. Mirrors legacy `/lan/events/formula` events into the unified `/t/<memberId>/api/events` timeline while
 *      keeping passive vision sensors completely outside HCI `SurfaceRegistry`.
 */
import { describe, expect, it } from 'vitest'
import type { DeviceEventMemberSummary } from '../src/app/devices/event-ingress.ts'
import type { DeviceSurface } from '../src/app/devices/types.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { startRuntime } from './fixtures/host.ts'

async function loginMember(portalOrigin: string, memberId: string, invite: string): Promise<string> {
  const res = await fetch(`${portalOrigin}/t/${memberId}/api/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
    body: JSON.stringify({ invite }),
  })
  expect(res.status).toBe(200)
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!
}

function workerIdle(host: Awaited<ReturnType<typeof startRuntime>>, sessionId: string): void {
  const agent = host.agents.get(sessionId)!
  agent.status = 'idle'
  host.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}

describe('Generic Device/Vision Event Ingress', () => {
  it('ingests water_prep, formula_prep, baby_food_prep, and custom events with cross-event feeding timelines and tenant isolation', async () => {
    const host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({
        ...settings,
        sources: {
          ...settings.sources,
          github: { enabled: false, config: {} },
          feishu: { enabled: false, config: {} },
          personal: { enabled: true, config: {} },
        },
        executor: { ...settings.executor, maxWorkers: 1 },
      })
    }, {
      portal: true,
      lan: { host: '127.0.0.1', port: 0, advertise: false },
    })

    try {
      const lanPort = host.runtime.lanGateway!.port!
      const portalOrigin = host.runtime.portalServer!.origin!
      const alice = host.runtime.portal.create('Alice')
      const bob = host.runtime.portal.create('Bob')
      const aliceCookie = await loginMember(portalOrigin, alice.member.id, alice.invite)
      const bobCookie = await loginMember(portalOrigin, bob.member.id, bob.invite)

      // `/lan/info` advertises the generic event endpoint and HCI SurfaceRegistry excludes vision/event sensors.
      const info = await (await fetch(`http://127.0.0.1:${lanPort}/lan/info`)).json() as Record<string, unknown>
      expect(info.eventPath).toBe('/lan/events')
      expect(host.runtime.surfaces.list().some(s => s.source === 'vision' || s.source === 'formula')).toBe(false)

      // Pair a dedicated `vision` camera owned by Alice.
      let cam!: { deviceId: string; token: string }
      const req = host.runtime.devices.requestPairing({
        name: '育儿台视觉 CAM',
        surfaces: ['vision'],
        onPaired: res => { cam = { deviceId: res.deviceId, token: res.token } },
      })
      host.runtime.devices.claimForMember(alice.member.id, req.code)
      const auth = { authorization: `Bearer ${cam.token}`, 'content-type': 'application/json' }

      // 1. Event 1: `water_prep` via generic `POST /lan/events`
      const ev1Res = await fetch(`http://127.0.0.1:${lanPort}/lan/events`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'ev-water-01',
          eventType: 'water_prep',
          summary: '准备温水约 150ml，调温至 45°C',
          occurredAt: '2026-12-23T01:00:00.000Z',
          localTime: '2026-12-23 09:00:00',
          confidence: 'high',
          metrics: { volumeMl: 150, temperatureC: 45, container: '奶瓶' },
          evidence: ['恒温壶出水至 150ml 刻度'],
        }),
      })
      expect(ev1Res.status).toBe(202)
      const ev1Body = await ev1Res.json() as {
        event: { eventType: string; category: string; title: string; triggerId: string }
        dailyContext: { sameTypeCumulativeCount: number; sameCategoryCumulativeCount: number }
      }
      expect(ev1Body.event).toMatchObject({ eventType: 'water_prep', category: 'feeding', title: '准备水' })
      expect(ev1Body.dailyContext).toMatchObject({ sameTypeCumulativeCount: 1, sameCategoryCumulativeCount: 1 })

      // Duplicate `eventId` is idempotent and does not create a second Trigger.
      const dupRes = await fetch(`http://127.0.0.1:${lanPort}/lan/events`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'ev-water-01',
          eventType: 'water_prep',
          summary: '重复上报',
          occurredAt: '2026-12-23T01:00:00.000Z',
          localTime: '2026-12-23 09:00:00',
        }),
      })
      expect(dupRes.status).toBe(202)
      expect((await dupRes.json() as { triggerId: string }).triggerId).toBe(ev1Body.event.triggerId)

      // 2. Event 2: `baby_food_prep` via `POST /lan/events/baby_food_prep` (eventType inferred from path!)
      const ev2Res = await fetch(`http://127.0.0.1:${lanPort}/lan/events/baby_food_prep`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'ev-food-01',
          summary: '准备南瓜小米糊辅食 1 碗（约 80g）',
          occurredAt: '2026-12-23T03:30:00.000Z',
          localTime: '2026-12-23 11:30:00',
          confidence: 'high',
          payload: { foodName: '南瓜小米糊', weightGrams: 80, portion: '1碗' },
        }),
      })
      expect(ev2Res.status).toBe(202)
      const ev2Body = await ev2Res.json() as {
        event: { eventType: string; category: string; title: string; triggerId: string }
        dailyContext: {
          sameTypeCumulativeCount: number
          sameCategoryCumulativeCount: number
          minutesSinceLastInCategory: number
          priorCategoryEntries: { eventType: string }[]
        }
      }
      expect(ev2Body.event).toMatchObject({ eventType: 'baby_food_prep', category: 'feeding', title: '准备辅食' })
      expect(ev2Body.dailyContext.sameTypeCumulativeCount).toBe(1)
      expect(ev2Body.dailyContext.sameCategoryCumulativeCount).toBe(2)
      expect(ev2Body.dailyContext.minutesSinceLastInCategory).toBe(150)
      expect(ev2Body.dailyContext.priorCategoryEntries.map(e => e.eventType)).toEqual(['water_prep'])

      // Verify the CoNest Trigger for Event 2 carries the cross-event `feeding` timeline (including prior `water_prep`).
      const foodTrigger = host.runtime.store.triggers.get(ev2Body.event.triggerId)!
      expect(foodTrigger.text).toContain('准备辅食')
      expect(foodTrigger.text).toContain('南瓜小米糊')
      expect(foodTrigger.text).toContain('09:00 准备水')
      expect(foodTrigger.text).toContain('约 150 分钟')

      // 3. Event 3: Arbitrary custom event type (`room_humidifier_low`) works zero-config without touching server code!
      const ev3Res = await fetch(`http://127.0.0.1:${lanPort}/lan/events`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'ev-custom-01',
          eventType: 'room_humidifier_low',
          category: 'home',
          title: '加湿器缺水',
          summary: '卧室加湿器亮红灯提示缺水',
          occurredAt: '2026-12-23T04:00:00.000Z',
          localTime: '2026-12-23 12:00:00',
          payload: { room: '卧室', lowWaterLed: true },
        }),
      })
      expect(ev3Res.status).toBe(202)
      const ev3Body = await ev3Res.json() as {
        event: { eventType: string; category: string; title: string; triggerId: string }
        dailyContext: { sameCategoryCumulativeCount: number }
      }
      expect(ev3Body.event).toMatchObject({ eventType: 'room_humidifier_low', category: 'home', title: '加湿器缺水' })
      // Independent category (`home`) does not mix counts with `feeding`.
      expect(ev3Body.dailyContext.sameCategoryCumulativeCount).toBe(1)

      // 4. Route Event 2 into a CoNest Ticket and produce a Worker diagnosis summary.
      await host.runtime.idle()
      const foodCandidate = host.deliveries.mock.calls.findLast(([message]) => {
        const card = JSON.parse(message.text) as { kind: string; trigger_id?: string }
        return card.kind === 'candidate' && card.trigger_id === ev2Body.event.triggerId
      })?.[0]
      expect(foodCandidate).toBeDefined()
      const routed = await host.runTool(foodCandidate!.sessionId, 'orchestrator_route', {
        decisions: [{
          kind: 'accept',
          trigger_id: ev2Body.event.triggerId,
          title: '记录 11:30 准备辅食并汇总今日喂养',
          worktree_name: 'baby-food-log',
          acknowledgement: '已记录辅食准备并关联今日喂养记录。',
        }],
      })
      const ticketId = (routed.results as { ticket: { ticket_id: string } }[])[0]!.ticket.ticket_id
      await host.runtime.idle()
      const worker = workerSessionId(ticketId)
      await host.runTool(worker, 'orchestrator_report', {
        state: 'ready',
        summary: '已记录 2026-12-23 11:30 准备南瓜小米糊 80g，结合 09:00 准备温水 150ml，今日喂养衔接正常。',
        human_action: null,
      })
      workerIdle(host, worker)
      await host.runtime.idle()

      // 5. Portal `GET /t/<memberId>/api/events` returns all 3 events with diagnosis summary, supports filters, and isolates Bob.
      const portalGet = (memberId: string, cookie: string, query = '') =>
        fetch(`${portalOrigin}/t/${memberId}/api/events${query}`, {
          headers: { cookie, 'x-conest-request': '1', origin: portalOrigin },
        })

      const aliceAll = await (await portalGet(alice.member.id, aliceCookie)).json() as DeviceEventMemberSummary
      expect(aliceAll.totalEvents).toBe(3)
      expect(aliceAll.events.map(e => e.eventType)).toEqual(['room_humidifier_low', 'baby_food_prep', 'water_prep'])
      expect(aliceAll.events.find(e => e.eventId === 'ev-food-01')).toMatchObject({
        ticketId,
        ticketStage: 'completed',
        diagnosisSummary: expect.stringContaining('南瓜小米糊 80g'),
      })

      const feedingOnly = await (await portalGet(alice.member.id, aliceCookie, '?category=feeding')).json() as DeviceEventMemberSummary
      expect(feedingOnly.events.map(e => e.eventType)).toEqual(['baby_food_prep', 'water_prep'])

      const waterOnly = await (await portalGet(alice.member.id, aliceCookie, '?type=water_prep')).json() as DeviceEventMemberSummary
      expect(waterOnly.events).toHaveLength(1)
      expect(waterOnly.events[0]!.payload).toMatchObject({ volumeMl: 150, temperatureC: 45 })

      // Cross-tenant isolation: Bob sees zero events and cannot read Alice's endpoint.
      const bobEvents = await (await portalGet(bob.member.id, bobCookie)).json() as DeviceEventMemberSummary
      expect(bobEvents.totalEvents).toBe(0)
      expect(bobEvents.events).toEqual([])
      expect((await portalGet(alice.member.id, bobCookie)).status).toBe(401)

      // Browser cannot forge reserved `event:` requestId through `POST /tasks`.
      const forgedTask = await fetch(`${portalOrigin}/t/${alice.member.id}/api/tasks`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: 'event:forged-1', text: '伪造设备事件' }),
      })
      expect(forgedTask.status).toBe(400)
    } finally {
      await host.stop()
    }
  })

  it('enforces surface auth, shared subscriber routing, suspension revocation, and mirrors legacy /lan/events/formula', async () => {
    let sharedSubscriber: string | undefined
    const host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({
        ...settings,
        sources: {
          ...settings.sources,
          github: { enabled: false, config: {} },
          feishu: { enabled: false, config: {} },
          personal: { enabled: true, config: {} },
        },
      })
    }, {
      portal: true,
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      eventSubscriber: () => sharedSubscriber,
    })

    try {
      const lanPort = host.runtime.lanGateway!.port!
      const portalOrigin = host.runtime.portalServer!.origin!
      const alice = host.runtime.portal.create('Alice')
      const bob = host.runtime.portal.create('Bob')
      const aliceCookie = await loginMember(portalOrigin, alice.member.id, alice.invite)

      const pair = (name: string, surfaces: DeviceSurface[], claim: (code: string) => void) => {
        let out!: { deviceId: string; token: string }
        const req = host.runtime.devices.requestPairing({
          name, surfaces, onPaired: res => { out = { deviceId: res.deviceId, token: res.token } },
        })
        claim(req.code)
        return out
      }

      const sharedVision = pair('客厅视觉 CAM', ['vision'], code =>
        host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }))
      const pineacam = pair('Alice 松果 CAM', ['pineacam'], code =>
        host.runtime.devices.claimForMember(alice.member.id, code))
      const voiceOnly = pair('纯语音音箱', ['voice'], code =>
        host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }))

      const postEvent = (path: string, token: string | undefined, body: unknown) => fetch(
        `http://127.0.0.1:${lanPort}${path}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        },
      )

      // Missing token -> 401; voice-only device -> 403.
      expect((await postEvent('/lan/events', undefined, { eventType: 'water_prep', summary: '测试' })).status).toBe(401)
      expect((await postEvent('/lan/events', voiceOnly.token, { eventType: 'water_prep', summary: '测试' })).status).toBe(403)

      // Shared vision camera with no subscriber -> 409; once subscribed to Alice -> 202 and owned by Alice.
      expect((await postEvent('/lan/events', sharedVision.token, {
        eventId: 'ev-shared-water-1', eventType: 'water_prep', summary: '客厅饮水机接温水 200ml',
        localTime: '2026-12-23 10:00:00', occurredAt: '2026-12-23T02:00:00.000Z',
      })).status).toBe(409)

      sharedSubscriber = alice.member.id
      expect((await postEvent('/lan/events', sharedVision.token, {
        eventId: 'ev-shared-water-1', eventType: 'water_prep', summary: '客厅饮水机接温水 200ml',
        localTime: '2026-12-23 10:00:00', occurredAt: '2026-12-23T02:00:00.000Z',
      })).status).toBe(202)

      // Legacy `/lan/events/formula` on a paired `pineacam` mirrors into the unified `/t/<memberId>/api/events` timeline!
      const legacyFormula = await postEvent('/lan/events/formula', pineacam.token, {
        eventId: 'ev-legacy-formula-1',
        scoopCount: 3,
        gramsPerScoop: 30,
        startedAt: '2026-12-23T02:05:00.000Z',
        endedAt: '2026-12-23T02:06:00.000Z',
        confidence: 'high',
      })
      expect(legacyFormula.status).toBe(202)

      const aliceTimeline = await (await fetch(`${portalOrigin}/t/${alice.member.id}/api/events?category=feeding`, {
        headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
      })).json() as DeviceEventMemberSummary
      expect(aliceTimeline.events.map(e => e.eventType)).toEqual(['formula_prep', 'water_prep'])
      expect(aliceTimeline.events[0]!.payload).toMatchObject({ scoopCount: 3, formulaGrams: 90 })

      // Suspending Alice immediately revokes her private `pineacam` on `/lan/events` (401),
      // and refuses shared subscriber delivery to suspended Alice (409), while routing to active Bob works (202).
      host.runtime.portal.status(alice.member.id, 'disabled')
      expect((await postEvent('/lan/events', pineacam.token, {
        eventId: 'ev-after-disable', eventType: 'baby_food_prep', summary: '停用后上报',
      })).status).toBe(401)
      expect((await postEvent('/lan/events', sharedVision.token, {
        eventId: 'ev-shared-to-disabled', eventType: 'baby_food_prep', summary: '订阅者已停用',
      })).status).toBe(409)

      sharedSubscriber = bob.member.id
      expect((await postEvent('/lan/events', sharedVision.token, {
        eventId: 'ev-shared-to-bob', eventType: 'baby_food_prep', summary: '准备苹果泥辅食',
      })).status).toBe(202)
      expect(host.runtime.deviceEvents.listEventsForMember(bob.member.id).map(e => e.eventId)).toEqual(['ev-shared-to-bob'])
    } finally {
      await host.stop()
    }
  })
})
