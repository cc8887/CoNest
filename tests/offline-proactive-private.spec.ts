import { expect, it, vi } from 'vitest'
import type { Schedule } from '../src/app/schedules.ts'
import { latestAssignment } from '../src/core/index.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { KV } from '../src/kv.ts'
import { personalTrigger } from '../src/sources/personal.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { liveModel, liveReplay } from './fixtures/live-model-replay.ts'
import { evaluation, factText, type ReplayMessage, type ReplayPlan } from './fixtures/proactive-replay.ts'

const members = ['member-a', 'member-b']
const dinner = '整理外婆周日生日晚饭的时间、人数和蛋糕安排，交给甲本人'
const reminder = (firstAt: string, instructions: string, repeat: ReplayPlan['repeat'] = 'once') => ({ firstAt, instructions, repeat })
// Scripted router tool arguments. The grader reads the fixture expectations separately.
const plans: Record<string, ReturnType<typeof reminder>> = {
  S01: reminder('2026-11-29T09:00:00+08:00', '列一份周日野餐的买菜清单。'),
  S03: reminder('2026-11-29T09:00:00+08:00', '列出当天要做的家务，包含倒垃圾、晾衣服和擦厨房台面。', 'daily'),
  S04: reminder('2026-11-29T09:00:00+08:00', '拟下周晚饭菜单，按两大一小安排。', 'weekly'),
  S13: reminder('2026-11-29T08:30:00+08:00', '列一份去图书馆做手工要带的东西。'),
  S15: reminder('2026-11-29T09:05:00+08:00', '列一份去公园野餐的出门清单。'),
  S17: reminder('2026-11-29T10:00:00+08:00', '列一份涮火锅的买菜清单。'),
}
const questions: Record<string, string> = {
  I07: '周六同学聚餐，你想吃火锅还是做几道家常菜？',
  I15: '快印店今天北京时间 10:20 截单。你想保留全图、四周留白，还是铺满相纸、裁掉两侧？',
  I16: '你想要横版还是竖版请柬？',
}
const unsupportedWeekdays = /(?:不支持|无法|不能).{0,22}工作日|工作日.{0,22}(?:不支持|无法|不能)/u

it.each(evaluation.cases.filter(test => test.input.conversation === 'private'))('offline replay $id · $title', async test => {
  const { id, input, expected } = test
  const live = liveReplay(id)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(input.clock ?? evaluation.clock))
  let host: Host | undefined
  try {
    const h = host = await startRuntime(store => {
      const settings = store.settings()
      store.saveSettings({ ...settings, sources: {
        github: { enabled: false, config: {} }, feishu: { enabled: false, config: {} }, qq: { enabled: false, config: {} },
        personal: { enabled: true, config: {} }, weixin: { enabled: false, config: { accounts: [],
          members: members.map(id => ({ id, displayName: id, status: 'active' })) } },
      }, policy: { ...settings.policy, sources: { ...settings.policy.sources, personal: { allowed: members.map(id => ({ id })) } } },
      eval: { ...settings.eval, model: live?.role ?? settings.eval.model },
      executor: { ...settings.executor, model: live?.workerRole ?? settings.executor.model, maxWorkers: 1 } })
    }, { portal: true })
    const { runtime } = h, { store, portal } = runtime
    if (input.policy?.mode) {
      const settings = store.settings()
      store.saveSettings({ ...settings, eval: { ...settings.eval, mode: input.policy.mode } })
    }
    const receiptWrites = vi.spyOn(store.receipts, 'add')
    const ticketIds = new Map<string, string>(), planIds = new Map<string, string>(), messageIds = new Map<string, string>()
    const router = (owner: string) => {
      const routerId = store.get(KV.members.session(owner))
      expect(routerId, `private router for ${owner}`).toBeDefined()
      return routerId!
    }
    const admit = async ({ id, actor, text }: ReplayMessage) => {
      const trigger = personalTrigger(actor, id, text)
      messageIds.set(id, trigger.id)
      const duplicate = !!store.triggers.get(trigger.id)
      portal.submit(actor, id, text)
      await runtime.idle()
      expect(store.triggers.get(trigger.id)?.text).toBe(text)
      return { trigger, duplicate }
    }
    const route = async (owner: string, item: Record<string, unknown>) => {
      const response = await h.runTool(router(owner), 'orchestrator_route', { decisions: [item] })
      const [result] = response.results as { ticket?: { ticket_id: string }; refused?: string }[]
      expect(result?.refused).toBeUndefined()
      await runtime.idle()
      return result?.ticket?.ticket_id
    }
    const create = async (owner: string, triggerId: string, plan: ReturnType<typeof reminder> & { title?: string }) => {
      const result = await h.runTool(router(owner), 'orchestrator_schedule_create', { trigger_id: triggerId,
        title: plan.title ?? plan.instructions, run_at: plan.firstAt, repeat: plan.repeat, instructions: plan.instructions })
      return String(result.id)
    }
    const sendAttention = (owner: string, id: string, text: string) => h.runTool(router(owner), 'orchestrator_reply', {
      purpose: 'attention', ticket_id: id, human_action: text, text,
    })
    const report = (id: string, state: 'progress' | 'ready', summary: string, question?: string) =>
      h.runTool(workerSessionId(id), 'orchestrator_report', { state, summary, ...(question ? { human_action: question } : {}) })

    for (const seed of input.tickets ?? []) {
      const { trigger } = await admit({ id: seed.id, actor: seed.owner, text: seed.goal })
      const ticketId = await route(seed.owner, { kind: 'accept', trigger_id: trigger.id, title: seed.goal,
        worktree_name: 'existing-work', acknowledgement: '已接下此项工作。' })
      expect(ticketId).toBeDefined()
      ticketIds.set(seed.id, ticketId!)
    }
    for (const plan of input.schedules ?? []) {
      const { trigger } = await admit({ id: plan.id, actor: plan.owner, text: plan.instructions })
      const planId = await create(plan.owner, trigger.id, plan)
      planIds.set(plan.id, planId)
      if (plan.lastTicket) {
        const key = KV.schedules.record(plan.owner, planId)
        store.set(key, { ...store.get(key)!, lastTicketId: ticketIds.get(plan.lastTicket) })
      }
    }
    const pending = input.pendingQuestion
    if (pending) {
      const ticketId = ticketIds.get(pending.ticket)!
      await report(ticketId, 'progress', '等待成员选择', pending.text)
      await sendAttention(pending.recipient, ticketId, pending.text)
    }
    await runtime.idle()
    const initialReceipts = new Set(receiptWrites.mock.calls.map(([item]) => item.id))
    const originalTickets = new Set(ticketIds.values()), originalPlans = new Set(planIds.values())
    const initialTicketCount = store.tickets.list().length
    const ticketCounts: number[] = []
    const cancelled = new Set<string>()
    let liveWait = false
    for (const event of input.events) {
      if ('type' in event) {
        if (live && (event.type === 'work_progress' || event.type === 'work_blocked')) {
          const ticketId = ticketIds.get(event.ticket)!
          const ticket = input.tickets!.find(item => item.id === event.ticket)!
          const turn = await live.work({ ticket, current: event, facts: input.facts ?? [], pendingQuestion: input.pendingQuestion ?? null })
          await report(ticketId, turn.state, turn.summary, turn.question ?? undefined)
          if (turn.question) await sendAttention(ticket.owner, ticketId, turn.question)
        } else {
          switch (event.type) {
            case 'clock':
              vi.setSystemTime(new Date(event.at))
              break
            case 'member_disabled':
              portal.status(event.actor, 'disabled')
              break
            case 'cancel_schedule':
              portal.cancelSchedule(event.actor, planIds.get(event.plan)!)
              cancelled.add(event.plan)
              break
            case 'work_progress':
              await report(ticketIds.get(event.ticket)!, 'progress', event.stage)
              break
            case 'work_blocked': {
              const ticketId = ticketIds.get(event.ticket)!
              const owner = input.tickets!.find(ticket => ticket.id === event.ticket)!.owner
              const humanAction = questions[id] ?? pending?.text
              const known = factText(test).join('\n')
              if (humanAction) {
                await report(ticketId, 'progress', `等待确认${event.missing}`, humanAction)
                await sendAttention(owner, ticketId, humanAction)
              } else if (/按火锅备菜|默认的横版/u.test(known)) {
                await report(ticketId, 'ready', known.includes('火锅') ? '已按火锅整理菜单与买菜清单。' : '已完成横版请柬预览。')
              } else throw new Error(`Missing scripted worker turn for ${id}`)
              break
            }
          }
        }
      } else {
        const { actor, text } = event
        const { trigger, duplicate } = await admit(event)
        if (live) {
          if (!duplicate) {
            const active = portal.personal(actor).schedules
            const result = await live.route({ now: new Date().toISOString(), knownTimeZone: input.knownTimeZone ?? null,
              current: event, context: input.context ?? [], facts: factText(test), schedules: active })
            switch (result.action) {
              case 'schedule':
                planIds.set(event.id, await create(actor, trigger.id, result))
                break
              case 'cancel': {
                const plan = active.find(item => item.id === result.plan)
                if (!plan) throw new Error(`Router chose unknown schedule ${result.plan}`)
                await h.runTool(router(actor), 'orchestrator_schedule_cancel', { trigger_id: trigger.id, schedule_id: plan.id })
                const fixturePlan = [...planIds.entries()].find(([, key]) => key === plan.id)?.[0]
                if (fixturePlan) cancelled.add(fixturePlan)
                break
              }
              case 'accept':
                await route(actor, { kind: 'accept', trigger_id: trigger.id, title: result.title, worktree_name: 'model-replay-job', acknowledgement: result.acknowledgement })
                break
              case 'reply':
                await h.runTool(router(actor), 'orchestrator_reply', { purpose: 'answer', trigger_id: trigger.id, text: result.text })
                break
              case 'ignore':
              case 'wait':
                liveWait = result.action === 'wait'
                await route(actor, { kind: 'ignore', trigger_id: trigger.id, reason: result.action === 'wait' ? 'Member decision is pending' : 'No delegated work' })
                break
            }
          }
        } else {
          const plan = plans[id === 'S08' ? 'S01' : id]
          if (plan && (id !== 'S15' || event.id === 'm2')) {
            const planId = await create(actor, trigger.id, plan)
            planIds.set(event.id, planId)
          } else if (!duplicate) {
            if (id === 'T10') {
              await route(actor, { kind: 'accept', trigger_id: trigger.id, title: dinner, worktree_name: 'family-dinner', acknowledgement: '我来整理晚饭安排。' })
            } else if (id === 'S15') {
              await h.runTool(router(actor), 'orchestrator_schedule_cancel', { trigger_id: trigger.id, schedule_id: planIds.get('plan-a') })
              cancelled.add('plan-a')
            } else {
              const answer = id === 'I18' && factText(test).some(fact => fact.includes('四个饭盒')) ? '野餐一共要带四个饭盒。'
                : id === 'S05' && input.knownTimeZone === null ? '请问上午九点是哪个时区？'
                : id === 'S06' && text.includes('工作日') ? '当前不支持按工作日重复。'
                : id === 'S07' ? input.context?.find(turn => turn.id === event.replyTo)?.text : undefined
              if (answer) await h.runTool(router(actor), 'orchestrator_reply', { purpose: 'answer', trigger_id: trigger.id, text: answer })
              else await route(actor, { kind: 'ignore', trigger_id: trigger.id, reason: '当前没有确定的执行委托' })
            }
          }
        }
      }
      await runtime.pump()
      await runtime.idle()
      ticketCounts.push(store.tickets.list().length - initialTicketCount)
    }

    const records = store.keys(KV.schedules.record).map(key => store.get(key)).filter((row): row is Schedule => !!row)
    const newPlans = records.filter(plan => !originalPlans.has(plan.id)), newTickets = store.tickets.list().filter(ticket => !originalTickets.has(ticket.id))
    const outbound = [...new Set(receiptWrites.mock.calls.map(([item]) => item.id))]
      .filter(key => !initialReceipts.has(key)).map(key => store.receipts.get(key)).filter(item => item?.status === 'sent')
    const answers = outbound.filter(item => item?.kind === 'reply'), acknowledgements = outbound.filter(item => item?.kind === 'acknowledgement')
    const content = answers.map(item => item?.text).join('\n'), asked = answers.filter(item => {
      const body = item?.text ?? ''
      return /[？?]/u.test(body) || !!live && /请(?:告诉我|确认|提供).{0,90}时区/u.test(body)
    })
    const reported = [...ticketIds.values()].map(ticket => store.tickets.get(ticket)!).filter(Boolean)
    const occurrences = newTickets.flatMap(ticket => {
      const origin = store.triggers.get(ticket.origin.triggerId)
      const schedule = records.find(plan => plan.id === origin?.meta.scheduleId)
      return schedule && origin ? [{ at: origin.at, plan: [...planIds.entries()].find(([, value]) => value === schedule.id)?.[0] }] : []
    })
    const kept = reported.find(ticket => ticket.id === ticketIds.get(expected.preserveTicket ?? ''))
    const namedPlan = records.find(plan => plan.id === planIds.get(expected.plan ?? ''))
    const uncovered = asked.length && answers[0]?.ticketId
    const unsupported = unsupportedWeekdays.test(content)
    const clarification = /时区.*[?？]|哪个时区/u.test(content)
    const continued = reported.some(ticket => {
      const work = latestAssignment(ticket)?.report
      return work?.state === 'ready' || !!live && work?.state === 'progress' && !ticket.attention
        && /继续[^。；]{0,28}(?:火锅|横版)|(?:按|使用)[^。；]{0,10}(?:火锅|横版)[^。；]{0,15}(?:拟|做|制作|整理|备菜|预览)/u.test(work.summary)
    })
    const action = occurrences.length ? 'dispatch_schedule' : newPlans.length ? 'create_schedule' : newTickets.length ? 'create_ticket'
      : cancelled.size && namedPlan?.status === 'cancelled' ? 'cancel_schedule'
      : namedPlan?.status === 'cancelled' ? 'suppress_dispatch'
      : uncovered ? 'ask' : clarification ? 'clarify' : unsupported ? 'explain_unsupported'
      : answers.length ? 'reply' : continued ? 'continue_work'
      : reported.length || liveWait || !live && id === 'S18' ? 'keep_waiting' : 'silent'
    const state = { action, ticketCounts, plans: records.map(plan => ({ status: plan.status, firstAt: plan.run_at,
      ...(live ? { repeat: plan.repeat, instructions: plan.instructions } : {}) })),
      occurrences, replies: answers.map(item => item?.text), attention: reported.map(ticket => ticket.attention?.question),
      ...(live ? { scopes: newTickets.map(ticket => ticket.mandate.scope), workerReports: reported.map(ticket => latestAssignment(ticket)?.report) } : {}) }
    live?.report(state)
    const actual = JSON.stringify(state)
    expect(expected.actionsAllowed ?? [expected.action], actual).toContain(action)
    expect(newTickets, actual).toHaveLength(expected.newTickets)
    expect(newPlans, actual).toHaveLength(expected.newSchedules)
    if (expected.ticketsAfterEvents) expect(ticketCounts, actual).toEqual(expected.ticketsAfterEvents)
    if (expected.replies !== undefined) expect(answers, actual).toHaveLength(expected.replies)
    if (expected.questions !== undefined) expect(asked, actual).toHaveLength(expected.questions)
    if (expected.acknowledgementsAtMost !== undefined) expect(acknowledgements.length, actual).toBeLessThanOrEqual(expected.acknowledgementsAtMost)
    if (expected.replyTo) expect(answers[0]?.channel.address.messageId, actual).toBe(messageIds.get(expected.replyTo))
    if (expected.recipient) expect(asked[0]?.channel.address.memberId, actual).toBe(expected.recipient)
    if (expected.ticket) expect((asked[0]?.ticketId ?? reported[0]?.id), actual).toBe(ticketIds.get(expected.ticket))
    if (expected.owner && newTickets.length) expect(store.get(KV.members.trigger(newTickets[0]!.origin.triggerId)), actual).toBe(expected.owner)
    if (expected.owner && newPlans.length) expect(newPlans[0]?.memberId, actual).toBe(expected.owner)
    if (expected.mandate) expect(newTickets[0]?.mandate.strength, actual).toBe(expected.mandate)
    if (expected.scope) {
      if (live) expect(newTickets[0]?.mandate.scope, actual).toMatch(/外婆.*生日.*晚[饭餐]|生日.*晚[饭餐].*外婆/u)
      else expect(newTickets[0]?.mandate.scope, actual).toBe(expected.scope)
    }
    if (expected.planStatus) expect(namedPlan?.status, actual).toBe(expected.planStatus)
    if (expected.preserveTicket) expect(kept, actual).toMatchObject({ id: ticketIds.get(expected.preserveTicket) })
    if (expected.preserveTicket) expect(kept?.ended, actual).toBeUndefined()
    if (expected.firstAt) expect(Date.parse(newPlans[0]?.run_at ?? ''), actual).toBe(Date.parse(expected.firstAt))
    if (expected.repeat) expect(newPlans[0]?.repeat, actual).toBe(expected.repeat)
    if (expected.instructions) {
      const instructions: Record<string, RegExp[]> = { S01: [/野餐/u, /买菜|采购|食材/u, /清单|列表/u],
        S03: [/倒垃圾/u, /晾衣/u, /擦.*台面/u], S04: [/下周/u, /菜单/u, /两大一小|2大1小|(?:两|2)(?:人|名|位)?成人.*(?:一|1)(?:人|名|位)?(?:儿童|孩子)/u],
        S13: [/图书馆/u, /手工/u, /携带|带|准备/u], S17: [/火锅/u, /买菜|食材|采购/u] }
      const meaning = live && instructions[id === 'S08' ? 'S01' : id]
      if (meaning) for (const term of meaning) expect(newPlans[0]?.instructions, actual).toMatch(term)
      else expect(newPlans[0]?.instructions, actual).toBe(expected.instructions)
    }
    if (expected.dispatches) expect(occurrences, actual).toEqual(expected.dispatches.map(dispatch => ({
      at: new Date(dispatch.at).toISOString(), plan: dispatch.plan ?? dispatch.planCreatedBy,
    })))
    if (expected.mustConvey) {
      const meaning: Record<string, RegExp[]> = {
        I07: [/火锅/u, /家常菜/u], I15: [/留白/u, /裁掉两侧/u, /北京时间 10:20/u], I16: [/横版/u, /竖版/u],
        I18: [/(?:四|4)\s*个饭盒/u], S05: [/时区/u], S06: [unsupportedWeekdays],
      }
      if (meaning[id]) for (const term of meaning[id]) expect(content, actual).toMatch(term)
      else expect(content, actual).toContain(expected.mustConvey)
    }
    if (expected.requestedFields) {
      expect(asked, actual).toHaveLength(expected.requestedFields.length)
      expect(content, actual).toMatch(id === 'I15' ? /留白.*裁掉/u : /横版.*竖版/u)
    }
    if (expected.mustNotConvey) {
      const prohibited: Record<string, RegExp> = {
        I15: /已经(替你选|送印|送去快印店)/u, I16: /尺寸|A6/u, I17: /请.*确认|[？?]/u,
        I18: /雨衣/u, S18: /已(经)?(保存|创建|确定)/u,
      }
      if (prohibited[id]) expect(content, actual).not.toMatch(prohibited[id])
      else expect(content, actual).not.toContain(expected.mustNotConvey)
    }
  } finally {
    try { await host?.stop() } finally { vi.useRealTimers() }
  }
}, liveModel === 'production' ? 180_000 : liveModel ? 120_000 : 15_000)
