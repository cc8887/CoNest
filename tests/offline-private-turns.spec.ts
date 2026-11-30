import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { createWeixinKind, pollWeixin, weixinActorId, weixinTrigger, type WeixinTransport } from '../src/sources/weixin.ts'
import type { WeixinAccount, WeixinMessage } from '../src/sources/weixin-api.ts'
import type { PrivateTurnTiming } from '../src/app/private-turns.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
const directories: string[] = []
afterEach(async () => {
  try { await host?.stop() }
  finally {
    host = undefined
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
  }
})

async function fixture(timing?: PrivateTurnTiming) {
  const dir = mkdtempSync(join(tmpdir(), 'conest-private-turn-'))
  directories.push(dir)
  const members = ['turn-alice', 'turn-bob']
  const accounts = members.map((member, index): WeixinAccount => ({
    id: `bot-${index}`, ownerId: member, token: 'offline-only', baseURL: 'https://ilinkai.weixin.qq.com/',
  }))
  const bindings = accounts.map((account, index) => {
    const credentialsFile = join(dir, `account-${index}.json`)
    writeFileSync(credentialsFile, JSON.stringify(account), { mode: 0o600 })
    return { memberId: members[index]!, accountId: account.id, ownerId: account.ownerId, credentialsFile }
  })
  let now = 100_000, cursor = 0
  const inbox = new Map<string, WeixinMessage[]>()
  const send = vi.fn<WeixinTransport['send']>().mockResolvedValue(undefined)
  const transport: WeixinTransport = { send, updates: async account => ({
    msgs: inbox.get(account.id) ?? [], get_updates_buf: String(++cursor),
  }) }
  let poll: () => Promise<number>
  const start = async (fresh: boolean) => {
    host = await startRuntime(fresh ? store => {
      const settings = store.settings()
      store.saveSettings({ ...settings, sources: { ...settings.sources,
        github: { enabled: false, config: {} }, personal: { enabled: true, config: {} },
        weixin: { enabled: true, config: { accounts: bindings,
          members: members.map(id => ({ id, displayName: id, status: 'active' })) } },
      }, policy: { ...settings.policy, sources: { ...settings.policy.sources,
        weixin: { allowed: accounts.map(account => ({ id: weixinActorId(account.id, account.ownerId) })) },
        personal: { allowed: members.map(id => ({ id })) },
      } } })
    } : undefined, { stateDir: dir, privateTurnTiming: timing ?? { now: () => now } })
    const { runtime } = host
    const kind = createWeixinKind((): SourceContext => runtime.context(kind), transport)
    runtime.sources.register(kind)
    const context = runtime.context(kind)
    poll = () => pollWeixin(context, transport, context.config(kind.kind)!)
  }
  await start(true)
  const router = (member = 0) => host!.runtime.store.get(KV.members.session(members[member]!))!
  const cards = (member = 0) => host!.relays(router(member)).filter(card => card.kind === 'candidate')
  const advance = async (ms: number) => {
    now += ms
    await host!.runtime.pump()
    await host!.runtime.idle()
  }
  const message = (id: string, text: string, member = 0): WeixinMessage => ({
    message_id: id, from_user_id: accounts[member]!.ownerId, message_type: 1, message_state: 2,
    context_token: `context-${id}`, item_list: [{ type: 1, text_item: { text } }],
  })
  const ingest = async (messages: WeixinMessage[], member = 0) => {
    inbox.set(accounts[member]!.id, messages)
    try { return await poll() }
    finally { inbox.delete(accounts[member]!.id) }
  }
  const id = (message: WeixinMessage, member = 0) => weixinTrigger(accounts[member]!, message, true)!.id
  return { send, router, cards, advance, message, ingest, id, restart: async () => {
    await host!.stop()
    host = undefined
    await start(false)
  } }
}

it('refreshes the quiet window with a correction, ignores replays and sends one reply', async () => {
  const f = await fixture()
  const first = f.message('first', '你能麦菜么'), correction = f.message('correction', '买菜么')
  expect(await f.ingest([first])).toBe(1)
  await f.advance(800)
  expect(await f.ingest([correction])).toBe(1)
  await f.advance(900)
  expect(await f.ingest([first, correction])).toBe(0)
  await f.advance(299)
  expect(f.cards()).toHaveLength(0)
  await f.advance(1)
  expect(f.cards()).toHaveLength(1)
  expect(f.cards()[0]).toMatchObject({ trigger_id: f.id(correction), private_turn: { revision: 2, messages: [
    { trigger_id: f.id(first), text: '你能麦菜么' }, { trigger_id: f.id(correction), text: '买菜么' },
  ] } })
  const answer = { purpose: 'answer', trigger_id: f.id(correction), turn_revision: 2,
    covered_trigger_ids: [f.id(first)], text: '我可以帮你列买菜清单。' }
  await host!.runTool(f.router(), 'orchestrator_reply', answer)
  await host!.runTool(f.router(), 'orchestrator_reply', answer)
  await expect(host!.runTool(f.router(), 'orchestrator_reply', {
    ...answer, trigger_id: f.id(first), covered_trigger_ids: [],
  })).rejects.toThrow(/already handled/)
  expect(await f.ingest([first, correction])).toBe(0)
  await f.advance(3000)
  expect(f.cards()).toHaveLength(1)
  expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'turn-alice', 'context-correction', expect.any(String), answer.text)
  expect(host!.runtime.store.tickets.list()).toHaveLength(0)
})

it('bounds a burst at three seconds and keeps each member and each separate request independently actionable', async () => {
  const f = await fixture()
  const weather = f.message('weather', '今天有雨吗'), reminder = f.message('reminder', '明早九点北京时间提醒我交水费')
  const office = f.message('office', '我指的是公司附近的天气'), time = f.message('time', '提醒改成十点')
  const other = f.message('other', '你能帮我买菜吗', 1)
  await f.ingest([weather, reminder])
  await f.advance(900)
  await f.ingest([office])
  await f.ingest([other], 1)
  await f.advance(950)
  await f.ingest([time])
  await f.advance(1149)
  expect(f.cards()).toHaveLength(0)
  expect(f.cards(1)).toHaveLength(1)
  await f.advance(1)
  expect(f.cards()).toHaveLength(1)
  expect(f.cards()[0]).toMatchObject({ private_turn: { revision: 4, messages: [weather, reminder, office, time].map(message => ({
    trigger_id: f.id(message), text: message.item_list[0]!.text_item!.text,
  })) } })
  const answer = { purpose: 'answer', trigger_id: f.id(office), turn_revision: 4, text: '请告诉我公司所在城市。' }
  await expect(host!.runTool(f.router(), 'orchestrator_reply', {
    ...answer, covered_trigger_ids: [f.id(other, 1)],
  })).rejects.toThrow()
  await host!.runTool(f.router(), 'orchestrator_reply', { ...answer, covered_trigger_ids: [f.id(weather)] })
  expect(host!.runtime.engine.candidate(f.id(reminder))).toBeDefined()
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
  await host!.runTool(f.router(), 'orchestrator_schedule_create', {
    trigger_id: f.id(time), turn_revision: 4, covered_trigger_ids: [f.id(reminder)],
    title: '交水费', instructions: '提醒我交水费', run_at: tomorrow, repeat: 'once',
  })
  await host!.runtime.idle()
  expect(host!.runtime.portal.personal('turn-alice').schedules).toHaveLength(1)
  expect(host!.runtime.portal.personal('turn-bob').schedules).toHaveLength(0)
  expect(f.send.mock.calls.map(call => call[4])).toEqual([answer.text, expect.stringContaining('交水费')])
})

it('splits five messages one second apart at the deadline and attaches the later correction to the original ticket', async () => {
  const f = await fixture()
  const messages = [
    f.message('camping-request', '帮我列一份周末露营采购清单'),
    f.message('camping-group', '两个人'),
    f.message('camping-duration', '在湖边住一晚'),
    f.message('camping-correction', '人数改成三个人'),
    f.message('camping-quantities', '再把每种食材的分量写上'),
  ]
  const ids = messages.map(message => f.id(message))
  const expectTurn = (index: number, expectedMessages: WeixinMessage[]) => {
    expect(f.cards()[index]?.private_turn).toEqual({
      id: f.id(expectedMessages[0]!), revision: expectedMessages.length,
      messages: expectedMessages.map(message => ({ trigger_id: f.id(message), at: expect.any(String), text: message.item_list[0]!.text_item!.text })),
    })
  }

  await f.ingest([messages[0]!])
  await f.advance(1000)
  await f.ingest([messages[1]!])
  await f.advance(1000)
  await f.ingest([messages[2]!])
  await f.advance(999)
  expect(f.cards()).toHaveLength(0)
  await f.advance(1)
  expect(f.cards()).toHaveLength(1)
  expectTurn(0, messages.slice(0, 3))

  await f.ingest([messages[3]!])
  await host!.runTool(f.router(), 'orchestrator_route', { decisions: [{
    kind: 'accept', trigger_id: ids[0], turn_revision: 3, covered_trigger_ids: ids.slice(1, 3),
    title: '周末露营采购清单', worktree_name: 'camping-supplies', acknowledgement: '我会整理周末露营的采购清单。',
    note: '为两个人周末在湖边住一晚列采购清单。',
  }] })
  const { store } = host!.runtime
  const before = store.tickets.list()
  expect(before).toHaveLength(1)
  const ticketId = before[0]!.id

  await f.advance(1000)
  await f.ingest([messages[4]!])
  await f.advance(1199)
  expect(f.cards()).toHaveLength(1)
  await f.advance(1)
  expect(f.cards()).toHaveLength(2)
  expectTurn(1, messages.slice(3))
  expect(await host!.runTool(f.router(), 'orchestrator_read', { resource: 'tickets' }))
    .toMatchObject({ items: [{ ticket_id: ticketId }] })

  const note = '原来的湖边露营清单改成三人一晚，并列出每种食材的分量。'
  expect(await host!.runTool(f.router(), 'orchestrator_route', { decisions: [{
    kind: 'attach', trigger_id: ids[3], turn_revision: 2, covered_trigger_ids: [ids[4]], ticket_id: ticketId, note,
  }] })).toMatchObject({ results: [{ ticket: { ticket_id: ticketId } }] })
  await host!.runtime.idle()
  expect(store.tickets.list().map(ticket => ticket.id)).toEqual([ticketId])
  expect(store.tickets.get(ticketId)?.inputs).toContainEqual(expect.objectContaining({ kind: 'trigger', triggerId: ids[3], note }))
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('rejects an already running revision at reply, ticket and schedule commit, then handles its correction', async () => {
  const f = await fixture()
  const first = f.message('old', '明天早上九点北京时间提醒我交水费'), correction = f.message('new', '改成十点')
  await f.ingest([first])
  await f.advance(1200)
  expect(f.cards()).toHaveLength(1)
  await f.advance(300)
  await f.ingest([correction])
  const old = { trigger_id: f.id(first), turn_revision: 1 }
  const schedule = { title: '交水费', instructions: '提醒我交水费', repeat: 'once', run_at: new Date(Date.now() + 86_400_000).toISOString() }
  await expect(host!.runTool(f.router(), 'orchestrator_reply', { ...old, purpose: 'answer', text: '九点提醒你' })).rejects.toThrow(/changed/)
  await expect(host!.runTool(f.router(), 'orchestrator_schedule_create', { ...old, ...schedule })).rejects.toThrow(/changed/)
  expect(await host!.runTool(f.router(), 'orchestrator_route', { decisions: [{
    ...old, kind: 'accept', title: '提醒交水费', worktree_name: 'water-bill', acknowledgement: '我会提醒你交水费。',
  }] })).toMatchObject({ results: [{ refused: expect.stringContaining('changed') }] })
  expect(host!.runtime.store.tickets.list()).toHaveLength(0)
  expect(host!.runtime.portal.personal('turn-alice').schedules).toHaveLength(0)
  expect(f.send).not.toHaveBeenCalled()
  await f.advance(1200)
  expect(f.cards()).toHaveLength(2)
  expect(f.cards()[1]).toMatchObject({ private_turn: { revision: 2 } })
  const correctedTime = new Date(Date.parse(schedule.run_at) + 3600_000).toISOString()
  const updated = { ...schedule, run_at: correctedTime, trigger_id: f.id(correction), turn_revision: 2, covered_trigger_ids: [f.id(first)] }
  const saved = await host!.runTool(f.router(), 'orchestrator_schedule_create', updated)
  expect(await host!.runTool(f.router(), 'orchestrator_schedule_create', updated)).toEqual(saved)
  await host!.runtime.idle()
  expect(host!.runtime.portal.personal('turn-alice').schedules).toMatchObject([{ title: '交水费', nextAt: correctedTime }])
  expect(f.send).toHaveBeenCalledTimes(1)
  const later = f.message('later', '已经收到，谢谢')
  await f.ingest([later])
  await f.advance(1200)
  expect(f.cards().at(-1)).toMatchObject({ trigger_id: f.id(later), private_turn: { revision: 1 } })
})

it('recovers a buffered turn across Runtime restart and carries the corrected request into one ticket', async () => {
  const f = await fixture()
  const first = f.message('draft', '帮我列两人周末露营的采购清单'), correction = f.message('headcount', '改成三个人，要给出每种食材的分量')
  await f.ingest([first, correction])
  await f.advance(500)
  await f.restart()
  expect(await f.ingest([first, correction])).toBe(0)
  await f.advance(699)
  expect(f.cards()).toHaveLength(0)
  await f.advance(1)
  expect(f.cards()).toHaveLength(1)
  const note = '为三人周末露营列采购清单，给出每种食材的分量。'
  expect(await host!.runTool(f.router(), 'orchestrator_route', { decisions: [{
    trigger_id: f.id(first), turn_revision: 2, covered_trigger_ids: [f.id(correction)], kind: 'accept',
    title: '三人周末露营采购清单', worktree_name: 'camping-shopping', acknowledgement: '我会列出三人的采购清单和食材分量。', note,
  }] })).toMatchObject({ results: [{ decision: 'accept' }] })
  await host!.runtime.idle()
  const [ticket] = host!.runtime.store.tickets.list()
  expect(ticket?.execution?.assignment).toContain(note)
  expect(host!.runtime.store.tickets.list()).toHaveLength(1)
  expect(host!.runtime.engine.candidate(f.id(correction))).toBeUndefined()
  expect(f.send).toHaveBeenCalledTimes(1)
})

it('wakes the Runtime when the quiet window ends without another message or manual pump', async () => {
  const f = await fixture({ quietMs: 40, maxMs: 100 })
  await f.ingest([f.message('one', '你能给我列个采购清单么')])
  await vi.waitFor(() => { expect(f.cards()).toHaveLength(1) }, { timeout: 800 })
})
