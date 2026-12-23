import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GRAMS_PER_SCOOP,
  FormulaStreamSession,
  formatFormulaTriggerText,
  formatLocalTime,
  parseCountResponse,
  parseScoutResponse,
  reconcileCountResult,
  selectClipFrames,
  type FormulaVisionProvider,
} from '../src/sources/formula.ts'
import type { DeviceRegistry } from '../src/app/devices/registry.ts'
import { startRuntime } from './fixtures/host.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9])

async function loginMember(portalOrigin: string, memberId: string, invite: string): Promise<string> {
  const res = await fetch(`${portalOrigin}/t/${memberId}/api/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
    body: JSON.stringify({ invite }),
  })
  expect(res.status).toBe(200)
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function pairCam(
  devices: DeviceRegistry,
  options: { name: string; surfaces: ('pineacam' | 'voice')[]; claim: (code: string) => void },
): Promise<{ deviceId: string; token: string }> {
  let paired: { deviceId: string; token: string } | undefined
  const req = devices.requestPairing({
    name: options.name,
    surfaces: options.surfaces,
    onPaired: result => { paired = { deviceId: result.deviceId, token: result.token } },
  })
  options.claim(req.code)
  expect(paired).toBeDefined()
  return paired!
}

describe('Formula continuous-stream ingress (OpenBMB funnel -> CoNest Trigger)', () => {
  it('detects a formula session, records local time and 30g/scoop grams for the owner, and isolates other tenants', async () => {
    const scoutCalls: number[] = []
    const clipLengths: number[] = []
    let verifyCalls = 0
    let scoutIndex = 0
    const scoutTimeline = [
      { tinVisible: true, lidOpen: false, scooping: false }, // t=0s
      { tinVisible: true, lidOpen: false, scooping: false }, // t=8s
      { tinVisible: true, lidOpen: true, scooping: true },   // t=10s (hit 1)
      { tinVisible: true, lidOpen: true, scooping: true },   // t=12s (hit 2 -> recording!)
      { tinVisible: true, lidOpen: true, scooping: true },   // t=14s
      { tinVisible: true, lidOpen: true, scooping: true },   // t=16s
      { tinVisible: true, lidOpen: true, scooping: true },   // t=18s
      { tinVisible: true, lidOpen: true, scooping: true },   // t=20s
      { tinVisible: true, lidOpen: true, scooping: true },   // t=22s
      { tinVisible: true, lidOpen: true, scooping: true },   // t=24s
      { tinVisible: true, lidOpen: true, scooping: false },  // t=26s (pause while lid open)
      { tinVisible: true, lidOpen: false, scooping: false }, // t=28s (miss 1)
      { tinVisible: true, lidOpen: false, scooping: false }, // t=30s (miss 2 -> finalize!)
      { tinVisible: true, lidOpen: false, scooping: false }, // t=36s
    ]

    const provider: FormulaVisionProvider = {
      async scoutFrame() {
        const res = scoutTimeline[Math.min(scoutIndex, scoutTimeline.length - 1)]!
        scoutCalls.push(scoutIndex++)
        return res
      },
      async countScoops(frames) {
        clipLengths.push(frames.length)
        return {
          isFormulaMaking: true,
          scoopCount: 3,
          confidence: 'high',
          brandHint: '示例配方奶粉 2段',
          scoops: [
            { index: 1, liftSec: 14.0, pourSec: 15.5, hasPowder: true, poured: true, note: '第1勺满勺倒出' },
            { index: 2, liftSec: 19.0, pourSec: 20.5, hasPowder: true, poured: true, note: '第2勺满勺倒出' },
            { index: 3, liftSec: 22.0, pourSec: 23.0, hasPowder: true, poured: true, note: '第3勺满勺倒出' },
          ],
          uncertaintyNote: '奶瓶口贴近画面下沿',
        }
      },
      async verifyScoops(_frames, firstPass) {
        verifyCalls++
        return { ...firstPass, audited: true }
      },
    }

    const stateDir = mkdtempSync(join(tmpdir(), 'conest-formula-src-'))
    dirs.push(stateDir)
    const host = await startRuntime(undefined, {
      stateDir,
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
      formulaProvider: provider,
    })
    try {
      const lanPort = host.runtime.lanGateway!.port!
      const streamUrl = `http://127.0.0.1:${lanPort}/lan/stream/formula`
      const portalOrigin = host.runtime.portalServer!.origin!

      const info = await (await fetch(`http://127.0.0.1:${lanPort}/lan/info`)).json() as Record<string, unknown>
      expect(info.formulaStreamPath).toBe('/lan/stream/formula')

      const alice = host.runtime.portal.create('Alice')
      const bob = host.runtime.portal.create('Bob')
      const aliceCookie = await loginMember(portalOrigin, alice.member.id, alice.invite)
      const bobCookie = await loginMember(portalOrigin, bob.member.id, bob.invite)

      const aliceCam = await pairCam(host.runtime.devices, {
        name: 'Alice 育儿台松果CAM',
        surfaces: ['pineacam'],
        claim: code => host.runtime.devices.claimForMember(alice.member.id, code),
      })
      const auth = { Authorization: `Bearer ${aliceCam.token}`, 'content-type': 'image/jpeg' }

      const baseTs = Date.parse('2026-12-22T14:49:37.000Z')
      let emittedEvent: { eventId: string; scoopCount: number; formulaGrams: number; gramsPerScoop: number; localTime: string } | undefined
      let emittedTriggerId: string | undefined

      for (let i = 0; i < 72; i++) {
        const sec = i * 0.5
        const motion = sec >= 1 && sec < 8 ? 0.2 : 12.5
        const res = await fetch(streamUrl, {
          method: 'POST',
          headers: { ...auth, 'x-conest-timestamp-ms': String(baseTs + Math.round(sec * 1000)), 'x-conest-motion': String(motion) },
          body: TINY_JPEG,
        })
        expect(res.status).toBe(200)
        const payload = await res.json() as {
          event?: { eventId: string; scoopCount: number; formulaGrams: number; gramsPerScoop: number; localTime: string }
          triggerId?: string
        }
        if (payload.event) {
          emittedEvent = payload.event
          emittedTriggerId = payload.triggerId
        }
      }

      // Clean high-confidence Pass-1 skips Pass-2 audit (0 extra latency/tokens).
      expect(scoutCalls.length).toBeLessThan(18)
      expect(clipLengths).toHaveLength(1)
      expect(verifyCalls).toBe(0)
      expect(emittedEvent).toMatchObject({ scoopCount: 3, gramsPerScoop: DEFAULT_GRAMS_PER_SCOOP, formulaGrams: 90 })
      expect(emittedEvent!.localTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
      expect(emittedTriggerId).toBeDefined()

      const triggerCount = (host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n
      expect(triggerCount).toBe(1)
      const trigger = host.runtime.store.triggers.get(emittedTriggerId!)
      expect(trigger).toBeDefined()
      expect(trigger!.actor.id).toBe(alice.member.id)
      expect(trigger!.text).toContain('90g')
      expect(trigger!.text).toContain('30g')
      expect(trigger!.text).toContain(emittedEvent!.localTime)
      expect(trigger!.text).toContain('喂养配比修改')

      await host.runtime.pump()
      await host.runtime.idle()
      host.runtime.engine.decide(emittedTriggerId!, {
        kind: 'accept',
        title: '记录冲奶 90g',
        name: 'formula-log',
        scope: '仅记录本次冲奶时间与奶粉克数',
        reason: '松果CAM 自动冲奶事件',
      })

      const aliceSpace = await (await fetch(`${portalOrigin}/t/${alice.member.id}/api/state`, {
        headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
      })).json() as { tasks: { title: string }[] }
      const bobSpace = await (await fetch(`${portalOrigin}/t/${bob.member.id}/api/state`, {
        headers: { cookie: bobCookie, 'x-conest-request': '1', origin: portalOrigin },
      })).json() as { tasks: { title: string }[] }
      expect(aliceSpace.tasks).toHaveLength(1)
      expect(aliceSpace.tasks[0]!.title).toBe('记录冲奶 90g')
      expect(bobSpace.tasks).toHaveLength(0)

      const forged = await fetch(`${portalOrigin}/t/${alice.member.id}/api/tasks`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ requestId: 'formula:forged', text: 'fake' }),
      })
      expect(forged.status).toBe(400)
    } finally {
      await host.stop()
    }

    const host2 = await startRuntime(undefined, {
      stateDir,
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
      formulaProvider: provider,
    })
    try {
      const alice = host2.runtime.portal.list().find(m => m.displayName === 'Alice')!
      const persisted = host2.runtime.formulaIngress.listEventsForMember(alice.id)
      expect(persisted).toHaveLength(1)
      expect(persisted[0]!.formulaGrams).toBe(90)
      expect((host2.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n).toBe(1)
    } finally {
      await host2.stop()
    }
  })

  it('triggers conditional Pass-2 auditor on ambiguity, suppresses false alarms, and enforces auth & subscriber boundaries', async () => {
    let scenario: 'false_alarm' | 'audit_suppress' | 'audit_fix' = 'false_alarm'
    let auditRuns = 0
    const provider: FormulaVisionProvider = {
      async scoutFrame() { return { tinVisible: true, lidOpen: true, scooping: true } },
      async countScoops() {
        if (scenario === 'false_alarm') {
          return { isFormulaMaking: false, scoopCount: 0, scoops: [], confidence: 'high' }
        }
        if (scenario === 'audit_suppress') {
          // Pass-1 uncertainly thought there was 1 scoop (medium confidence -> triggers auditor).
          return {
            isFormulaMaking: true,
            scoopCount: 1,
            confidence: 'medium',
            scoops: [{ index: 1, liftSec: 4, hasPowder: true, poured: true, note: '疑似起勺' }],
          }
        }
        // Pass-1 reported 2 scoops with powderLifts=3 mismatch; auditor finds 3rd fast scoop.
        return {
          isFormulaMaking: true,
          scoopCount: 2,
          powderLifts: 3,
          confidence: 'high',
          scoops: [
            { index: 1, liftSec: 4, hasPowder: true, poured: true, note: '1' },
            { index: 2, liftSec: 9, hasPowder: true, poured: true, note: '2' },
          ],
        }
      },
      async verifyScoops() {
        auditRuns++
        if (scenario === 'audit_suppress') {
          return { isFormulaMaking: false, scoopCount: 0, scoops: [], confidence: 'high', audited: true }
        }
        return {
          isFormulaMaking: true,
          scoopCount: 3,
          powderLifts: 3,
          confidence: 'high',
          audited: true,
          scoops: [
            { index: 1, liftSec: 4, hasPowder: true, poured: true, note: '1' },
            { index: 2, liftSec: 9, hasPowder: true, poured: true, note: '2' },
            { index: 3, liftSec: 13, hasPowder: true, poured: true, note: '3' },
          ],
        }
      },
    }

    let householdTarget: string | undefined
    const host = await startRuntime(undefined, {
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
      formulaProvider: provider,
      formulaSubscriber: () => householdTarget,
    })
    try {
      const lanPort = host.runtime.lanGateway!.port!
      const streamUrl = `http://127.0.0.1:${lanPort}/lan/stream/formula`
      const flushUrl = `http://127.0.0.1:${lanPort}/lan/stream/formula/flush`

      const alice = host.runtime.portal.create('Alice')
      const voiceOnly = await pairCam(host.runtime.devices, {
        name: '语音音箱',
        surfaces: ['voice'],
        claim: code => host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }),
      })
      const householdCam = await pairCam(host.runtime.devices, {
        name: '客厅松果CAM',
        surfaces: ['pineacam'],
        claim: code => host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }),
      })

      expect((await fetch(streamUrl, { method: 'POST', body: TINY_JPEG })).status).toBe(401)
      expect((await fetch(streamUrl, {
        method: 'POST', headers: { Authorization: `Bearer ${voiceOnly.token}` }, body: TINY_JPEG,
      })).status).toBe(403)
      expect((await fetch(streamUrl, {
        method: 'POST', headers: { Authorization: `Bearer ${householdCam.token}` }, body: Buffer.from('bad'),
      })).status).toBe(400)
      expect((await fetch(streamUrl, {
        method: 'POST', headers: { Authorization: `Bearer ${householdCam.token}` }, body: Buffer.alloc(300_000, 0xff),
      })).status).toBe(413)

      const auth = { Authorization: `Bearer ${householdCam.token}`, 'content-type': 'image/jpeg' }
      const pushWindow = async (startMs: number) => {
        for (const offset of [0, 2100, 4200]) {
          await fetch(streamUrl, { method: 'POST', headers: { ...auth, 'x-conest-timestamp-ms': String(startMs + offset) }, body: TINY_JPEG })
        }
        return (await (await fetch(flushUrl, { method: 'POST', headers: auth })).json()) as {
          event?: { formulaGrams: number; scoopCount: number; audited: boolean }; triggerId?: string
        }
      }

      const t0 = Date.parse('2026-12-22T15:00:00.000Z')
      householdTarget = alice.member.id

      // 1. Direct false alarm -> 0 Triggers.
      await pushWindow(t0)
      expect((host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n).toBe(0)

      // 2. Pass-1 false positive caught & suppressed by Pass-2 auditor -> 0 Triggers!
      scenario = 'audit_suppress'
      await pushWindow(t0 + 20_000)
      expect(auditRuns).toBe(1)
      expect((host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n).toBe(0)

      // 3. Household camera WITHOUT subscriber fails closed even when valid.
      scenario = 'audit_fix'
      householdTarget = undefined
      await pushWindow(t0 + 40_000)
      expect((host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n).toBe(0)

      // 4. With authorized subscriber -> Pass-2 auditor upgrades 2 -> 3 scoops (90g) and commits 1 Trigger!
      householdTarget = alice.member.id
      const res = await pushWindow(t0 + 70_000)
      expect(res.event).toMatchObject({ scoopCount: 3, formulaGrams: 90, audited: true })
      expect(res.triggerId).toBeDefined()
      expect((host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n).toBe(1)

      host.runtime.devices.setDeviceStatus(householdCam.deviceId, 'disabled')
      expect((await fetch(streamUrl, { method: 'POST', headers: auth, body: TINY_JPEG })).status).toBe(401)
    } finally {
      await host.stop()
    }
  })

  it('enforces per-scoop evidence filtering, 1.8s temporal NMS, flicker rejection, and activity-weighted frame sampling', async () => {
    // 1. tin_visible=false rejects lid_open=true hallucination.
    expect(parseScoutResponse('{"tin_visible": false, "lid_open": true, "scooping": true}'))
      .toEqual({ tinVisible: false, lidOpen: false, scooping: false })
    expect(parseScoutResponse('```json\n{"tin_visible": true, "lid_open": true, "scooping": false}\n```'))
      .toEqual({ tinVisible: true, lidOpen: true, scooping: false })

    // 2. Evidence filtering drops empty lid-return + 1.8s temporal NMS collapses duplicate adjacent scoop frames.
    const reconciled = reconcileCountResult({
      isFormulaMaking: true,
      scoopCount: 4,
      confidence: 'high',
      scoops: [
        { index: 1, liftSec: 6.0, hasPowder: true, poured: true, note: 'scoop 1' },
        { index: 2, liftSec: 6.8, hasPowder: true, poured: true, note: 'same scoop 1 duplicate' },
        { index: 3, liftSec: 11.5, hasPowder: true, poured: true, note: 'scoop 2' },
        { index: 4, liftSec: 15.0, hasPowder: false, poured: false, note: 'clip empty scoop onto lid' },
      ],
    })
    expect(reconciled.scoopCount).toBe(2)
    expect(reconciled.scoops.map(s => s.liftSec)).toEqual([6.0, 11.5])
    expect(reconciled.needsAudit).toBe(true)

    // 3. Malformed JSON fails closed.
    expect(parseCountResponse('broken')).toMatchObject({ isFormulaMaking: false, scoopCount: 0 })

    // 4. Activity-weighted frame selector prioritizes active scooping window over static pre/post tails.
    const frames = Array.from({ length: 100 }, (_, i) => ({
      atMs: i * 500,
      jpeg: TINY_JPEG,
      motion: i >= 30 && i <= 60 ? 20 : 1,
    }))
    const selected = selectClipFrames(frames, 15_000, 30_000, 40)
    expect(selected).toHaveLength(40)
    const inActive = selected.filter(f => f.atMs >= 15_000 && f.atMs <= 30_000).length
    expect(inActive).toBeGreaterThanOrEqual(25)

    // 5. Flicker shorter than minActiveDurationMs does not invoke L2 countScoops.
    let l2Called = 0
    const session = new FormulaStreamSession({
      deviceId: 'dev_1',
      deviceName: '测试相机',
      minActiveDurationMs: 4_000,
      provider: {
        async scoutFrame() { return { tinVisible: true, lidOpen: true, scooping: true } },
        async countScoops() { l2Called++; return { isFormulaMaking: true, scoopCount: 1, scoops: [], confidence: 'high' } },
      },
    })
    await session.pushFrame({ atMs: 10_000, jpeg: TINY_JPEG })
    await session.pushFrame({ atMs: 12_100, jpeg: TINY_JPEG }) // active duration only 2.1s < 4s
    expect(await session.flush()).toBeUndefined()
    expect(l2Called).toBe(0)

    // 6. Trigger copy highlights local time and 30g/scoop total grams clearly.
    const localTime = formatLocalTime(Date.parse('2026-12-22T14:49:47.000Z'), 'Asia/Shanghai')
    expect(localTime).toBe('2026-12-22 22:49')
    const text = formatFormulaTriggerText({
      eventId: 'fm_test',
      deviceId: 'dev_1',
      deviceName: '育儿台松果CAM',
      startedAt: '2026-12-22T14:49:47.000Z',
      endedAt: '2026-12-22T14:50:07.000Z',
      localTime,
      durationSec: 20,
      scoopCount: 3,
      gramsPerScoop: 30,
      formulaGrams: 90,
      scoops: [{ index: 1, liftSec: 14, hasPowder: true, poured: true, note: '' }],
      confidence: 'high',
      audited: false,
      frameCount: 40,
    })
    expect(text).toContain('冲奶日期时间：2026-12-22 22:49')
    expect(text).toContain('本次奶粉克数：90g（按每勺 30g 计，共 3 勺')
    expect(text).toContain('仅作客观喂养记录')
  })

  it('accepts autonomous CAM events via /lan/events/formula, injects same-day history, and exposes diagnosis summary in PortalServer', async () => {
    // Note: no host formulaProvider configured — CAM performs autonomous perception and pushes events directly!
    const host = await startRuntime(undefined, {
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
    })
    try {
      const lanPort = host.runtime.lanGateway!.port!
      const eventUrl = `http://127.0.0.1:${lanPort}/lan/events/formula`
      const portalOrigin = host.runtime.portalServer!.origin!

      const info = await (await fetch(`http://127.0.0.1:${lanPort}/lan/info`)).json() as Record<string, unknown>
      expect(info.formulaEventPath).toBe('/lan/events/formula')

      const alice = host.runtime.portal.create('Alice')
      const bob = host.runtime.portal.create('Bob')
      const aliceCookie = await loginMember(portalOrigin, alice.member.id, alice.invite)
      const bobCookie = await loginMember(portalOrigin, bob.member.id, bob.invite)

      const cam = await pairCam(host.runtime.devices, {
        name: 'Alice 松果CAM',
        surfaces: ['pineacam'],
        claim: code => host.runtime.devices.claimForMember(alice.member.id, code),
      })
      const auth = { Authorization: `Bearer ${cam.token}`, 'content-type': 'application/json' }

      // Auth and schema checks
      expect((await fetch(eventUrl, { method: 'POST', body: '{}' })).status).toBe(401)
      expect((await fetch(eventUrl, { method: 'POST', headers: auth, body: JSON.stringify({ scoopCount: 0 }) })).status).toBe(400)

      // Two autonomous feeding events on the same local day (3 hours apart): 90g then 60g.
      const now = new Date()
      const t1 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 15, 0)
      const t2 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 15, 0)

      const r1 = await fetch(eventUrl, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'cam_ev_001',
          startedAt: t1.toISOString(),
          endedAt: new Date(t1.getTime() + 24_000).toISOString(),
          scoopCount: 3,
          gramsPerScoop: 30,
          confidence: 'high',
          brandHint: 'DemoFormula 2段',
        }),
      })
      expect(r1.status).toBe(202)
      const p1 = await r1.json() as { triggerId: string; dailySummary: { cumulativeCount: number; cumulativeGrams: number } }
      expect(p1.dailySummary).toMatchObject({ cumulativeCount: 1, cumulativeGrams: 90 })

      // Duplicate push of same eventId is idempotent.
      const dup = await fetch(eventUrl, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'cam_ev_001',
          startedAt: t1.toISOString(),
          scoopCount: 3,
          gramsPerScoop: 30,
        }),
      })
      expect(dup.status).toBe(202)
      expect(((await dup.json()) as { triggerId: string }).triggerId).toBe(p1.triggerId)

      // Second event 3h later injects same-day cumulative context (2 feedings, 150g, 180 min interval).
      const r2 = await fetch(eventUrl, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          eventId: 'cam_ev_002',
          startedAt: t2.toISOString(),
          endedAt: new Date(t2.getTime() + 18_000).toISOString(),
          scoopCount: 2,
          gramsPerScoop: 30,
          confidence: 'high',
        }),
      })
      expect(r2.status).toBe(202)
      const p2 = await r2.json() as { triggerId: string; dailySummary: { cumulativeCount: number; cumulativeGrams: number; minutesSinceLast: number } }
      expect(p2.dailySummary).toMatchObject({ cumulativeCount: 2, cumulativeGrams: 150, minutesSinceLast: 180 })
      const trigger2 = host.runtime.store.triggers.get(p2.triggerId)!
      expect(trigger2.text).toContain('共 150g')
      expect(trigger2.text).toContain('180 分钟')

      // Accept Trigger #2 and complete its Ticket with CoNest's diagnosis summary report.
      await host.runtime.pump()
      await host.runtime.idle()
      host.runtime.engine.decide(p2.triggerId, {
        kind: 'accept',
        title: '冲奶诊断汇总 · 60g',
        name: 'formula-summary',
        scope: '记录本次冲奶并汇总今日总量',
        reason: 'CAM 自主上报冲奶事件',
      })
      const ticket2 = host.runtime.store.tickets.list().find(t => t.origin.triggerId === p2.triggerId)!
      host.runtime.engine.report(ticket2.id, {
        state: 'ready',
        summary: '已记录 12:15 冲奶 60g（2勺×30g）。今日累计 2 次共 150g，距上次间隔 3 小时，识别置信度高。',
      })

      // Alice sees full daily totals + linked CoNest diagnosis summary; Bob sees empty summary.
      const aliceSum = await (await fetch(`${portalOrigin}/t/${alice.member.id}/api/formula/summary`, {
        headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
      })).json() as { todayCount: number; todayGrams: number; totalEvents: number; events: { eventId: string; ticketStage?: string; diagnosisSummary?: string }[] }
      expect(aliceSum.todayCount).toBe(2)
      expect(aliceSum.todayGrams).toBe(150)
      expect(aliceSum.totalEvents).toBe(2)
      const ev2View = aliceSum.events.find(e => e.eventId === 'cam_ev_002')!
      expect(ev2View.ticketStage).toBe('completed')
      expect(ev2View.diagnosisSummary).toContain('60g')
      expect(ev2View.diagnosisSummary).toContain('150g')

      const bobSum = await (await fetch(`${portalOrigin}/t/${bob.member.id}/api/formula/summary`, {
        headers: { cookie: bobCookie, 'x-conest-request': '1', origin: portalOrigin },
      })).json() as { totalEvents: number; events: unknown[] }
      expect(bobSum.totalEvents).toBe(0)
      expect(bobSum.events).toEqual([])
    } finally {
      await host.stop()
    }
  })
})
