import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessMcpBridge,
  HARNESS_TOOL_NAMES,
  HARNESS_HOUSEHOLD_TOOL_NAMES,
  buildO5HarnessConfig,
  formatHarnessTaskText,
  type HarnessMcpEvent,
} from '../src/app/devices/harness-mcp.ts'
import { DeviceRegistry } from '../src/app/devices/registry.ts'
import { Store } from '../src/app/store.ts'
import { startRuntime } from './fixtures/host.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'conest-harness-mcp-'))
  dirs.push(dir)
  return join(dir, 'store.sqlite')
}

async function pairDevice(
  registry: DeviceRegistry,
  options: { name: string; surfaces: ('pineacam' | 'voice')[]; claim: (code: string) => void },
): Promise<{ deviceId: string; token: string }> {
  let paired: { deviceId: string; token: string } | undefined
  const req = registry.requestPairing({
    name: options.name,
    surfaces: options.surfaces,
    onPaired: result => { paired = { deviceId: result.deviceId, token: result.token } },
  })
  options.claim(req.code)
  expect(paired).toBeDefined()
  return paired!
}

async function mcpPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; text: string; json: () => Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, text, json: () => JSON.parse(text) as Record<string, unknown> }
}

async function loginMember(portalOrigin: string, memberId: string, invite: string): Promise<string> {
  const res = await fetch(`${portalOrigin}/t/${memberId}/api/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
    body: JSON.stringify({ invite }),
  })
  expect(res.status).toBe(200)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const pair = setCookie.split(';')[0] ?? ''
  expect(pair).toContain(`conest_${memberId}=`)
  return pair
}

describe('O5 Harness Streamable HTTP MCP bridge', () => {
  it('completes the o5-harness-rs MCP 2025-06-18 lifecycle and enforces strict device auth', async () => {
    const host = await startRuntime(undefined, {
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
    })
    try {
      const lanPort = host.runtime.lanGateway!.port!
      const mcpUrl = `http://127.0.0.1:${lanPort}/lan/mcp`
      const toolsUrl = `http://127.0.0.1:${lanPort}/lan/tools`

      const cam = await pairDevice(host.runtime.devices, {
        name: '厨房松果CAM',
        surfaces: ['pineacam'],
        claim: code => host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }),
      })
      const voiceOnly = await pairDevice(host.runtime.devices, {
        name: '客厅语音屏',
        surfaces: ['voice'],
        claim: code => host.runtime.devices.claimAsOperator(code, { access: { scope: 'household' } }),
      })

      // Unauthenticated, bogus token, and non-pineacam device must be refused.
      expect((await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
      expect((await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
        authorization: 'Bearer invalid-token-value-123456',
      })).status).toBe(401)
      expect((await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
        authorization: `Bearer ${voiceOnly.token}`,
      })).status).toBe(403)

      // /lan/info advertises mcpPath without exposing tokens or member data.
      const info = await (await fetch(`http://127.0.0.1:${lanPort}/lan/info`)).json() as Record<string, unknown>
      expect(info.mcpPath).toBe('/lan/mcp')

      const auth = { authorization: `Bearer ${cam.token}` }

      // 1. initialize (protocolVersion 2025-06-18, matching o5-harness-rs)
      const init = await mcpPost(mcpUrl, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'o5-harness', version: '1.1.13' } },
      }, auth)
      expect(init.status).toBe(200)
      const sessionId = init.headers.get('mcp-session-id')
      expect(sessionId).toMatch(/^hmcp_[a-f0-9]{32}$/)
      expect((init.json().result as Record<string, unknown>).protocolVersion).toBe('2025-06-18')

      // 2. notifications/initialized returns 202 Accepted with empty body
      const notified = await mcpPost(mcpUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }, {
        ...auth, 'mcp-session-id': sessionId!,
      })
      expect(notified.status).toBe(202)
      expect(notified.text).toBe('')

      // 3. tools/list returns exactly the three restricted tools
      const listed = await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, {
        ...auth, 'mcp-session-id': sessionId!,
      })
      const tools = ((listed.json().result as { tools: { name: string }[] }).tools).map(t => t.name)
      expect(tools).toEqual([...HARNESS_TOOL_NAMES])

      // 4. session_status reports empty state and never leaks member/ticket data
      const statusEmpty = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'session_status', arguments: {} },
      }, { ...auth, 'mcp-session-id': sessionId! })
      const statusResult = statusEmpty.json().result as { isError: boolean; structuredContent: Record<string, unknown> }
      expect(statusResult.isError).toBe(false)
      expect(statusResult.structuredContent.connected).toBe(true)
      expect(statusResult.structuredContent.hasPendingCandidate).toBe(false)

      // 5. stage_candidate via MCP + invalid item_code rejection
      const badCode = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'stage_candidate', arguments: { item_name: '燕麦糊', item_code: 'abc' } },
      }, { ...auth, 'mcp-session-id': sessionId! })
      expect((badCode.json().result as { isError: boolean }).isError).toBe(true)

      const staged = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'stage_candidate', arguments: { item_name: '紫薯燕麦糊', item_code: '7534', category: 'restock' } },
      }, { ...auth, 'mcp-session-id': sessionId! })
      const stagedResult = staged.json().result as {
        isError: boolean; content: { text: string }[]; structuredContent: Record<string, unknown>
      }
      expect(stagedResult.isError).toBe(false)
      expect(stagedResult.structuredContent.revision).toBe(1)
      expect(stagedResult.content[0]!.text).toContain('尚未写入正式任务')

      // 6. Direct HTTP custom tool endpoint (`POST /lan/tools/session_status` & `cancel_candidate`)
      const directStatus = await mcpPost(`${toolsUrl}/session_status`, {}, auth)
      expect(directStatus.status).toBe(200)
      expect(directStatus.json().hasPendingCandidate).toBe(true)

      const directCancel = await mcpPost(`${toolsUrl}/cancel_candidate`, { reason: '用户说算了' }, auth)
      expect(directCancel.status).toBe(200)
      expect(directCancel.json().cancelled).toBe(true)

      // 7. Disabling device revokes access immediately (and DELETE session works while active)
      const del = await fetch(mcpUrl, { method: 'DELETE', headers: { ...auth, 'mcp-session-id': sessionId! } })
      expect(del.status).toBe(204)

      host.runtime.devices.setDeviceStatus(cam.deviceId, 'disabled')
      expect((await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 6, method: 'tools/list' }, auth)).status).toBe(401)
    } finally {
      await host.stop()
    }
  })

  it('enforces revision fencing, idempotent member confirmation, and strict tenant isolation across PortalServer', async () => {
    const host = await startRuntime(undefined, {
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
    })
    try {
      const portalOrigin = host.runtime.portalServer!.origin!
      const mcpUrl = `http://127.0.0.1:${host.runtime.lanGateway!.port!}/lan/mcp`

      const alice = host.runtime.portal.create('Alice')
      const bob = host.runtime.portal.create('Bob')
      const aliceCookie = await loginMember(portalOrigin, alice.member.id, alice.invite)
      const bobCookie = await loginMember(portalOrigin, bob.member.id, bob.invite)

      // Pair a private camera owned exclusively by Alice.
      const aliceCam = await pairDevice(host.runtime.devices, {
        name: 'Alice 松果CAM',
        surfaces: ['pineacam'],
        claim: code => host.runtime.devices.claimForMember(alice.member.id, code),
      })
      const camAuth = { authorization: `Bearer ${aliceCam.token}` }

      // Stage candidate A (rev 1), then replace with candidate B (rev 2).
      await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'stage_candidate', arguments: { item_name: '南瓜小米糊', item_code: '2816' } },
      }, camAuth)
      const draftRev1 = host.runtime.harnessMcp.listDraftsForMember(alice.member.id)[0]!
      expect(draftRev1.revision).toBe(1)

      await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'stage_candidate', arguments: { item_name: '紫薯燕麦糊', item_code: '7534' } },
      }, camAuth)

      // Bob cannot see, dismiss, or confirm Alice's private camera draft.
      const bobListRes = await fetch(`${portalOrigin}/t/${bob.member.id}/api/harness/drafts`, {
        headers: { cookie: bobCookie, 'x-conest-request': '1', origin: portalOrigin },
      })
      expect(bobListRes.status).toBe(200)
      expect((await bobListRes.json() as { drafts: unknown[] }).drafts).toEqual([])

      const aliceListRes = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts`, {
        headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
      })
      const { drafts: aliceDrafts } = await aliceListRes.json() as {
        drafts: { deviceId: string; draftId: string; revision: number; itemName: string; itemCode?: string }[]
      }
      expect(aliceDrafts).toHaveLength(1)
      const currentB = aliceDrafts[0]!
      expect(currentB.revision).toBe(2)
      expect(currentB.itemName).toBe('紫薯燕麦糊')

      const bobConfirm = await fetch(`${portalOrigin}/t/${bob.member.id}/api/harness/drafts/${aliceCam.deviceId}/confirm`, {
        method: 'POST',
        headers: { cookie: bobCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ draftId: currentB.draftId, revision: currentB.revision }),
      })
      expect(bobConfirm.status).toBe(409)

      // Alice attempting to confirm stale revision A is rejected (409), zero Triggers created.
      const staleConfirm = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts/${aliceCam.deviceId}/confirm`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ draftId: draftRev1.draftId, revision: draftRev1.revision }),
      })
      expect(staleConfirm.status).toBe(409)
      expect((host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n).toBe(0)

      // Ordinary personal /tasks route rejects forged `harness:` requestId namespace.
      const forgedTask = await fetch(`${portalOrigin}/t/${alice.member.id}/api/tasks`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ requestId: 'harness:forged', text: 'fake' }),
      })
      expect(forgedTask.status).toBe(400)

      // Alice confirms current revision B -> creates exactly one personal Trigger owned by Alice.
      const confirmRes = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts/${aliceCam.deviceId}/confirm`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ draftId: currentB.draftId, revision: currentB.revision }),
      })
      expect(confirmRes.status).toBe(200)
      const { receipt: r1 } = await confirmRes.json() as { receipt: { triggerId: string; owner: string; itemName: string } }
      expect(r1.owner).toBe(alice.member.id)
      expect(r1.itemName).toBe('紫薯燕麦糊')

      // Idempotent retry returns identical receipt without duplicating the Trigger.
      const retryRes = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts/${aliceCam.deviceId}/confirm`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ draftId: currentB.draftId, revision: currentB.revision }),
      })
      expect(retryRes.status).toBe(200)
      const { receipt: r2 } = await retryRes.json() as { receipt: { triggerId: string } }
      expect(r2.triggerId).toBe(r1.triggerId)

      const triggerCount = (host.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get() as { n: number }).n
      expect(triggerCount).toBe(1)
      const storedTrigger = host.runtime.store.triggers.get(r1.triggerId)
      expect(storedTrigger).toBeDefined()
      expect(storedTrigger!.actor.id).toBe(alice.member.id)
      expect(storedTrigger!.text).toBe(formatHarnessTaskText({ itemName: '紫薯燕麦糊', itemCode: '7534', category: 'restock' }))

      // Suspending Alice revokes her private camera token immediately on the MCP endpoint.
      host.runtime.portal.status(alice.member.id, 'disabled')
      expect((await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, camAuth)).status).toBe(401)
    } finally {
      await host.stop()
    }
  })

  it('persists drafts across SQLite reopen and merges O5 Harness config without altering audio/AEC defaults', async () => {
    const dbPath = tempDb()
    const events: HarnessMcpEvent[] = []
    let nowMs = 1_700_000_000_000

    const store1 = new Store(dbPath)
    const reg1 = new DeviceRegistry(store1, { isActiveMember: id => id === 'm1' })
    const cam = await pairDevice(reg1, {
      name: '测试相机',
      surfaces: ['pineacam'],
      claim: code => reg1.claimAsOperator(code, { access: { scope: 'household' } }),
    })
    const bridge1 = new HarnessMcpBridge({ store: store1, devices: reg1, now: () => nowMs, observe: e => events.push(e) })
    const devRecord = reg1.authenticateInboundToken(cam.token)!
    const staged = await bridge1.invokeTool(devRecord, 'stage_candidate', { item_name: '鸡蛋', note: '买两盒', category: 'restock' })
    expect(staged.isError).toBe(false)
    store1.close()

    // Reopen same SQLite store: draft survives restart, and expires cleanly after TTL.
    const store2 = new Store(dbPath)
    const reg2 = new DeviceRegistry(store2, { isActiveMember: id => id === 'm1' })
    const bridge2 = new HarnessMcpBridge({ store: store2, devices: reg2, now: () => nowMs })
    const drafts = bridge2.listDraftsForMember('m1')
    expect(drafts).toHaveLength(1)
    expect(drafts[0]!.itemName).toBe('鸡蛋')
    expect(drafts[0]!.note).toBe('买两盒')

    nowMs += 16 * 60_000
    expect(bridge2.listDraftsForMember('m1')).toEqual([])
    store2.close()
    expect(events.some(e => e.event === 'mcp_tool_call' && e.tool === 'stage_candidate' && e.ok)).toBe(true)

    // Verify O5 Harness config generator preserves official swref_axfixed audio defaults.
    const base = {
      version: 1,
      foregroundMemory: { enabled: true },
      foreground: { endpoint: 'wss://api.modelbest.cn/v1/realtime?model=minicpm-o5-realtime', apiKey: '', mode: 'omni' },
      audio: { outputVolume: 14, echoMode: 'swref_axfixed', echoCancel: true, micDuckWhilePlaying: 1.0 },
      tools: { custom: { http: [], mcp: [{ name: 'other', endpoint: 'http://127.0.0.1:9999/mcp' }] } },
    }
    const merged = buildO5HarnessConfig(base, {
      endpoint: 'http://192.168.0.10:18767/lan/mcp',
      bearerToken: 'tok_demo_secret_placeholder',
    })
    expect((merged.audio as Record<string, unknown>).echoMode).toBe('swref_axfixed')
    expect((merged.audio as Record<string, unknown>).outputVolume).toBe(14)
    expect((merged.foregroundMemory as Record<string, unknown>).enabled).toBe(false)
    const mcps = ((merged.tools as Record<string, unknown>).custom as Record<string, unknown>).mcp as Record<string, unknown>[]
    expect(mcps).toHaveLength(2)
    expect(mcps.find(m => m.name === 'conest')).toMatchObject({
      name: 'conest',
      endpoint: 'http://192.168.0.10:18767/lan/mcp',
      foreground: true,
      background: false,
      tools: [...HARNESS_TOOL_NAMES],
    })

    const mergedWithHome = buildO5HarnessConfig(base, {
      endpoint: 'http://192.168.0.10:18767/lan/mcp',
      bearerToken: 'tok_demo_secret_placeholder',
      includeHouseholdTools: true,
    })
    const homeMcps = ((mergedWithHome.tools as Record<string, unknown>).custom as Record<string, unknown>).mcp as Record<string, unknown>[]
    expect(homeMcps.find(m => m.name === 'conest')).toMatchObject({
      tools: [...HARNESS_TOOL_NAMES, ...HARNESS_HOUSEHOLD_TOOL_NAMES],
    })
    expect((mergedWithHome.audio as Record<string, unknown>).echoMode).toBe('swref_axfixed')
    expect((mergedWithHome.foregroundMemory as Record<string, unknown>).enabled).toBe(false)
  })

  it('supports multi-candidate append/replace/task flows, targeted cancel, and independent portal confirm/dismiss', async () => {
    const host = await startRuntime(undefined, {
      lan: { host: '127.0.0.1', port: 0, advertise: false },
      portal: true,
    })
    try {
      const portalOrigin = host.runtime.portalServer!.origin!
      const mcpUrl = `http://127.0.0.1:${host.runtime.lanGateway!.port!}/lan/mcp`
      const alice = host.runtime.portal.create('Alice')
      const aliceCookie = await loginMember(portalOrigin, alice.member.id, alice.invite)

      const cam = await pairDevice(host.runtime.devices, {
        name: 'Alice 厨房松果CAM',
        surfaces: ['pineacam'],
        claim: code => host.runtime.devices.claimForMember(alice.member.id, code),
      })
      const auth = { authorization: `Bearer ${cam.token}` }

      // 1. Stage restock candidate #1, append task candidate #2, replace only #2 with #3.
      const s1 = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'stage_candidate', arguments: { item_name: '紫薯燕麦糊', item_code: '7534', category: 'restock' } },
      }, auth)
      expect((s1.json().result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
        revision: 1, pendingCount: 1, category: 'restock',
      })

      const s2 = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: {
          name: 'stage_candidate',
          arguments: { item_name: '整理本周采购清单', note: '含蔬菜水果', category: 'task', mode: 'append' },
        },
      }, auth)
      expect((s2.json().result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
        revision: 2, pendingCount: 2, category: 'task',
      })

      const s3 = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: {
          name: 'stage_candidate',
          arguments: { item_name: '整理周末采购清单', note: '含牛奶和鸡蛋', category: 'task', mode: 'replace' },
        },
      }, auth)
      expect((s3.json().result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
        revision: 3, pendingCount: 2, category: 'task',
      })

      const status = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'session_status', arguments: {} },
      }, auth)
      const statusStructured = (status.json().result as { structuredContent: { pendingCount: number; items: { itemName: string }[] } }).structuredContent
      expect(statusStructured.pendingCount).toBe(2)
      expect(statusStructured.items.map(i => i.itemName)).toEqual(['紫薯燕麦糊', '整理周末采购清单'])

      // 2. Portal lists both drafts (newest revision first); confirming #3 leaves #1 pending.
      const listRes = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts`, {
        headers: { cookie: aliceCookie, 'x-conest-request': '1', origin: portalOrigin },
      })
      const { drafts } = await listRes.json() as {
        drafts: { draftId: string; revision: number; itemName: string; category: string; previewText: string }[]
      }
      expect(drafts).toHaveLength(2)
      expect(drafts[0]!.revision).toBe(3)
      expect(drafts[0]!.category).toBe('task')
      expect(drafts[0]!.previewText).toBe(formatHarnessTaskText({ itemName: '整理周末采购清单', note: '含牛奶和鸡蛋', category: 'task' }))
      expect(drafts[1]!.revision).toBe(1)

      const confirmTask = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts/${cam.deviceId}/confirm`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ draftId: drafts[0]!.draftId, revision: drafts[0]!.revision }),
      })
      expect(confirmTask.status).toBe(200)
      const { receipt } = await confirmTask.json() as { receipt: { triggerId: string; category: string } }
      expect(receipt.category).toBe('task')
      expect(host.runtime.store.triggers.get(receipt.triggerId)!.text).toBe(drafts[0]!.previewText)

      // #1 still remains active after confirming #3.
      const afterConfirm = host.runtime.harnessMcp.listDraftsForMember(alice.member.id)
      expect(afterConfirm).toHaveLength(1)
      expect(afterConfirm[0]!.itemName).toBe('紫薯燕麦糊')

      // 3. Append a reminder, then dismiss #1 by exact draftId+revision via portal; reminder survives.
      await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'stage_candidate', arguments: { item_name: '明早取快递', category: 'reminder', mode: 'append' } },
      }, auth)
      const dismissOne = await fetch(`${portalOrigin}/t/${alice.member.id}/api/harness/drafts/${cam.deviceId}/dismiss`, {
        method: 'POST',
        headers: { cookie: aliceCookie, 'content-type': 'application/json', 'x-conest-request': '1', origin: portalOrigin },
        body: JSON.stringify({ draftId: afterConfirm[0]!.draftId, revision: afterConfirm[0]!.revision }),
      })
      expect(dismissOne.status).toBe(200)
      const remainingAfterDismiss = host.runtime.harnessMcp.listDraftsForMember(alice.member.id)
      expect(remainingAfterDismiss).toHaveLength(1)
      expect(remainingAfterDismiss[0]!.itemName).toBe('明早取快递')

      // 4. Cap at 10 drafts per device + cancel by draft_id and scope="all".
      for (let i = 1; i <= 11; i++) {
        await mcpPost(mcpUrl, {
          jsonrpc: '2.0', id: 100 + i, method: 'tools/call',
          params: { name: 'stage_candidate', arguments: { item_name: `条目${i}`, mode: 'append' } },
        }, auth)
      }
      const capped = host.runtime.harnessMcp.listAllDrafts()
      expect(capped).toHaveLength(10)
      expect(capped.some(d => d.itemName === '明早取快递')).toBe(false)
      expect(capped[0]!.itemName).toBe('条目11')

      const targetId = capped[5]!.draftId
      const cancelOne = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 200, method: 'tools/call',
        params: { name: 'cancel_candidate', arguments: { draft_id: targetId } },
      }, auth)
      expect((cancelOne.json().result as { structuredContent: { removedCount: number; remainingCount: number } }).structuredContent)
        .toMatchObject({ removedCount: 1, remainingCount: 9 })

      const cancelAll = await mcpPost(mcpUrl, {
        jsonrpc: '2.0', id: 201, method: 'tools/call',
        params: { name: 'cancel_candidate', arguments: { scope: 'all' } },
      }, auth)
      expect((cancelAll.json().result as { structuredContent: { removedCount: number; remainingCount: number } }).structuredContent)
        .toMatchObject({ removedCount: 9, remainingCount: 0 })
      expect(host.runtime.harnessMcp.listAllDrafts()).toEqual([])
    } finally {
      await host.stop()
    }
  })

  it('keeps household appliance tools opt-in and enforces strict scope, read-only, and approval boundaries', async () => {
    const dbPath = tempDb()
    const store = new Store(dbPath)
    const reg = new DeviceRegistry(store, { isActiveMember: id => id === 'alice' || id === 'bob' })
    try {
      const cam = await pairDevice(reg, {
        name: '客厅松果CAM',
        surfaces: ['pineacam'],
        claim: code => reg.claimAsOperator(code, { access: { scope: 'household' } }),
      })
      const lamp = await pairDevice(reg, {
        name: '客厅吊灯',
        surfaces: [],
        claim: code => reg.claimAsOperator(code, { access: { scope: 'household' } }),
      })
      const sensor = await pairDevice(reg, {
        name: '阳台温湿度计',
        surfaces: [],
        claim: code => reg.claimAsOperator(code, { access: { scope: 'household', allowControlForAll: false } }),
      })
      const aliceLamp = await pairDevice(reg, {
        name: 'Alice 卧室灯',
        surfaces: [],
        claim: code => reg.claimForMember('alice', code),
      })
      const sharedPlug = await pairDevice(reg, {
        name: '书房插座',
        surfaces: [],
        claim: code => reg.claimAsOperator(code, {
          access: { scope: 'shared', readers: ['alice'], controllers: ['alice'] },
        }),
      })

      const calls: { device: string; tool: string; args: Record<string, unknown> }[] = []
      const attach = (id: string, label: string) => reg.attachInboundConnection(id, {
        deviceId: id,
        callTool: async (tool, args) => {
          calls.push({ device: label, tool, args })
          return { ok: true, label, tool, args }
        },
        close: () => {},
      })
      attach(lamp.deviceId, 'lamp')
      attach(sensor.deviceId, 'sensor')
      attach(aliceLamp.deviceId, 'aliceLamp')
      attach(sharedPlug.deviceId, 'sharedPlug')

      // Report and approve initial tools, then report an unapproved pending tool on the lamp.
      reg.reportDeviceTools(lamp.deviceId, [
        { name: 'set_power', description: '开关灯', inputSchema: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] } },
      ])
      reg.approvePendingTools({ kind: 'operator' }, lamp.deviceId)
      reg.reportDeviceTools(lamp.deviceId, [
        { name: 'set_power', description: '开关灯', inputSchema: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] } },
        { name: 'factory_reset', description: '重置设备', inputSchema: { type: 'object', properties: {} } },
      ])

      reg.reportDeviceTools(sensor.deviceId, [
        { name: 'get_temp', description: '读取温度', readOnly: true, inputSchema: { type: 'object', properties: {} } },
        { name: 'calibrate', description: '校准传感器', inputSchema: { type: 'object', properties: {} } },
      ])
      reg.approvePendingTools({ kind: 'operator' }, sensor.deviceId)

      reg.reportDeviceTools(aliceLamp.deviceId, [
        { name: 'set_power', description: '开关卧室灯', inputSchema: { type: 'object', properties: { on: { type: 'boolean' } } } },
      ])
      reg.approvePendingTools({ kind: 'member', memberId: 'alice' }, aliceLamp.deviceId)

      reg.reportDeviceTools(sharedPlug.deviceId, [
        { name: 'set_power', description: '开关插座', inputSchema: { type: 'object', properties: { on: { type: 'boolean' } } } },
      ])
      reg.approvePendingTools({ kind: 'operator' }, sharedPlug.deviceId)

      const camRecord = reg.authenticateInboundToken(cam.token)!

      // 1. Default bridge (`allowHouseholdDevices` omitted/false) refuses household tools completely.
      const defaultBridge = new HarnessMcpBridge({ store, devices: reg })
      expect((await defaultBridge.invokeTool(camRecord, 'household_device_list', {})).structured).toMatchObject({
        ok: false, error: 'unknown_tool',
      })
      expect((await defaultBridge.invokeTool(camRecord, 'household_device_call', {
        device_id: lamp.deviceId, tool: 'set_power', arguments: { on: true },
      })).structured).toMatchObject({ ok: false, error: 'unknown_tool' })

      // 2. Opt-in bridge exposes ONLY active household non-camera devices & permitted approved tools.
      const homeBridge = new HarnessMcpBridge({ store, devices: reg, allowHouseholdDevices: true })
      const listed = await homeBridge.invokeTool(camRecord, 'household_device_list', {})
      expect(listed.isError).toBe(false)
      const listedDevices = listed.structured.devices as { deviceId: string; tools: { name: string }[] }[]
      expect(listedDevices.map(d => d.deviceId).sort()).toEqual([lamp.deviceId, sensor.deviceId].sort())
      expect(listedDevices.find(d => d.deviceId === lamp.deviceId)!.tools.map(t => t.name)).toEqual(['set_power'])
      expect(listedDevices.find(d => d.deviceId === sensor.deviceId)!.tools.map(t => t.name)).toEqual(['get_temp'])

      // Valid household calls succeed.
      const lampOk = await homeBridge.invokeTool(camRecord, 'household_device_call', {
        device_id: lamp.deviceId, tool: 'set_power', arguments: { on: true },
      })
      expect(lampOk.isError).toBe(false)
      const sensorOk = await homeBridge.invokeTool(camRecord, 'household_device_call', {
        device_id: sensor.deviceId, tool: 'get_temp', arguments: {},
      })
      expect(sensorOk.isError).toBe(false)
      expect(calls).toHaveLength(2)

      // Pending, write-on-readonly-household, private, shared, and disabled devices are all strictly rejected.
      const deniedCases = [
        { device_id: lamp.deviceId, tool: 'factory_reset', arguments: {} },
        { device_id: sensor.deviceId, tool: 'calibrate', arguments: {} },
        { device_id: aliceLamp.deviceId, tool: 'set_power', arguments: { on: true } },
        { device_id: sharedPlug.deviceId, tool: 'set_power', arguments: { on: true } },
      ]
      for (const req of deniedCases) {
        const res = await homeBridge.invokeTool(camRecord, 'household_device_call', req)
        expect(res.isError).toBe(true)
      }
      reg.setDeviceStatus(lamp.deviceId, 'disabled')
      expect((await homeBridge.invokeTool(camRecord, 'household_device_call', {
        device_id: lamp.deviceId, tool: 'set_power', arguments: { on: false },
      })).isError).toBe(true)
      expect(calls).toHaveLength(2)
    } finally {
      reg.close()
      store.close()
    }
  })
})
