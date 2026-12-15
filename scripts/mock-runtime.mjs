/** Offline native deployment with local fixtures for Weixin, model inference and web research. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, symlinkSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { readModelRequest } from './mock-http.mjs'
import { expectedResearch, isResearchTask, researchKey, researchMember, researchQuestion, researchResponse, researchToolCall } from './mock-web-research.mjs'

process.umask(0o077)
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dsh = process.env.CONEST_MOCK_DSH_BIN || join(repo, 'containers/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js')
const pinnedDsh = JSON.parse(readFileSync(join(repo, 'containers/dsh/package.json'), 'utf8')).dependencies['@deepseek-ai/dsh']
assert(existsSync(dsh), `Run npm ci --prefix containers/dsh --ignore-scripts or set CONEST_MOCK_DSH_BIN to DSH ${pinnedDsh} lib/bin.js`)
const dshVersion = JSON.parse(readFileSync(resolve(dirname(dsh), '../package.json'), 'utf8')).version
assert.equal(dshVersion, pinnedDsh, 'Use the pinned DSH version for this fixture')
assert(existsSync(join(repo, 'lib/weixin-watch.js')), 'Run pnpm build first')
const root = mkdtempSync(join(tmpdir(), 'conest-offline-runtime-'))
const webEnrollment = process.env.CONEST_MOCK_WEB_ENROLLMENT !== '0'
const memberIds = []
const tenantCookies = [], tenantInvites = []
let tenantOrigin
writeFileSync(join(root, 'binding-approvals.json'), '{"approved":[]}')
const profile = join(root, 'dsh/profiles/offline')
mkdirSync(join(profile, 'node_modules'), { recursive: true })
symlinkSync(repo, join(profile, 'node_modules/dsh-superagent'), 'dir')
writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'conest-offline-profile', private: true,
  dependencies: { 'dsh-superagent': 'link:' + repo }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-superagent'] } } }))
const users = Array.from({ length: 10 }, (_, index) => `mock-user-${index}`)
const accounts = users.map((ownerId, index) => ({ id: `mock-bot-${index}`, ownerId, token: `offline-token-${index}`, baseURL: 'https://ilinkai.weixin.qq.com/' }))
const message = (member, id, text, sender = users[member]) => ({ message_id: id, from_user_id: sender, message_type: 1, message_state: 2,
  context_token: `context-${users[member]}`, item_list: [{ type: 1, text_item: { text } }] })
const publish = (cursor, messagesFor) => {
  writeFileSync(join(root, 'incoming.next'), JSON.stringify({ accounts: Object.fromEntries(accounts.map((account, member) =>
    [account.id, { cursor, messages: messagesFor(member) }])) }))
  renameSync(join(root, 'incoming.next'), join(root, 'incoming.json'))
}
publish('initial', () => [])
const directoryFile = join(root, 'members.json')
if (!webEnrollment) writeFileSync(directoryFile, JSON.stringify({ members: users.map((_, index) => ({ id: `member-${index}`, displayName: `Mock member ${index}`, status: 'active' })),
  accounts: accounts.map((account, index) => {
    const credentialsFile = join(root, `account-${index}.json`)
    writeFileSync(credentialsFile, JSON.stringify(account), { mode: 0o600 })
    return { credentialsFile, memberId: `member-${index}`, accountId: account.id, ownerId: account.ownerId }
  }) }))
const defaultModel = 'offline-default'
const requests = [], calls = [], routed = new Set(), replied = new Set()
const memberDeviceTools = ['lan_device_list', 'lan_device_call']
const routerTools = [
  'orchestrator_read', 'orchestrator_route', 'orchestrator_schedule_create', 'orchestrator_schedule_list',
  'orchestrator_schedule_cancel', 'orchestrator_ticket_retry', 'orchestrator_ticket_request_status',
  'orchestrator_ticket_note', 'orchestrator_trigger_requeue', 'orchestrator_reply', 'orchestrator_thread_unsubscribe', ...memberDeviceTools,
].sort()
const workerTools = [
  'orchestrator_read', 'orchestrator_ack', 'orchestrator_thread_unrelated', 'orchestrator_thread_follow',
  'orchestrator_trigger_handback', 'orchestrator_report', ...memberDeviceTools,
].sort()
const researchWorkerTools = [...workerTools, 'web_search', 'web_fetch'].sort()
const researchOperations = []
let researchEnabled
const questionTickets = new Map(), holds = new Set()
let holdWorkers = true, heldMember, attemptedForeignRead = false, modelError
let processHandle, processExit, runtimeLog = '', origin, token, operatorCookie = ''
const textOf = value => typeof value === 'string' ? value : (value ?? []).filter(block => block.type === 'text').map(block => block.text).join('')
const question = member => `MOCK_QUESTION_${member}：请确认清单格式。`
const finalText = (member, task) => `MOCK_RESULT_${member}_${task}：${isResearchTask(member, task) ? expectedResearch : '身份校验、任务执行、结果回传。'}`
const model = createServer(async (req, res) => {
  try {
    const body = await readModelRequest(req)
    if (req.url.startsWith('/mock-research/')) {
      assert.equal(req.method, 'POST')
      assert(researchEnabled)
      const operation = req.url.slice('/mock-research/'.length)
      const result = researchResponse(operation, body, req.headers.authorization)
      researchOperations.push(operation)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result))
      return
    }
    assert.equal(req.url, '/v2/chat/completions')
    assert.equal(body.stream, true)
    const isWorker = body.tools?.some(item => item.function?.name === 'orchestrator_report')
    assert.equal(body.model, isWorker ? 'hy4' : 'hy4-flash')
    assert.equal(body.reasoning_effort, isWorker ? undefined : 'no_think', 'Reasoning control changed the wrong model route')
    requests.push(body)
    const requestNumber = requests.length
    const jitter = Number(process.env.CONEST_MOCK_JITTER_MS || 0)
    if (jitter) { await delay((requestNumber * 17) % jitter); if (res.destroyed) return }
    const messages = body.messages ?? []
    const content = JSON.stringify(messages)
    const owners = new Set([...content.matchAll(/MOCK_PRIVATE_(\d+)/g)].map(match => Number(match[1])))
    if (!owners.size && webEnrollment) memberIds.forEach((id, index) => { if (content.includes(id)) owners.add(index) })
    assert.equal(owners.size, 1, 'A model request mixed private member contexts or lost its owner')
    assert(!content.includes('MOCK_INTRUDER'), 'An unbound sender reached a model')
    const member = [...owners][0]
    assert(!content.includes(researchKey), 'A provider credential reached the model')
    if (member !== researchMember) assert(!content.includes('observatory.example'), 'Research results reached another member')
    for (const marker of content.matchAll(/MOCK_(?:PRIVATE|TASK|WAITING|QUESTION|RESULT|ACK|FOLLOWUP)_(\d+)/g))
      assert.equal(Number(marker[1]), member, 'Another member task/report reached this model request')
    for (let other = 0; other < users.length; other++) if (other !== member) {
      assert(!content.includes(users[other]) && !content.includes(accounts[other].id), 'Another member identity reached this model request')
    }
    const expectedWorkerTools = researchEnabled ? researchWorkerTools : workerTools
    assert.deepEqual(body.tools.map(tool => tool.function?.name).sort(), isWorker ? expectedWorkerTools : routerTools,
      'Final model request contained an unexpected tool set')
    const cards = messages.filter(item => item.role === 'user').flatMap(item => {
      try { return [JSON.parse(textOf(item.content))] } catch { return [] }
    })
    const last = messages.at(-1)
    let call
    if (isWorker) {
      assert(!content.includes('MOCK_CHAT_'), 'Foreground chat reached a worker')
      if (holdWorkers) {
        heldMember = member
        res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders()
        await new Promise(resolve => { holds.add(resolve); res.once('close', () => { holds.delete(resolve); resolve() }) })
        if (res.destroyed) return
      }
      const task = Number(content.match(/MOCK_TASK_\d+_(\d+)/)?.[1] ?? 0)
      if (isResearchTask(member, task)) {
        call = researchToolCall(messages, textOf(last?.content))
      } else if (last?.role !== 'tool') {
        const ready = task > 0 || content.includes('MOCK_FOLLOWUP')
        call = { name: 'orchestrator_report', args: ready
          ? { state: 'ready', summary: finalText(member, task), human_action: null }
          : { state: 'progress', summary: `MOCK_WAITING_${member}`, human_action: question(member) } }
      }
    } else {
      const pending = cards.filter(card => card.kind === 'candidate').flatMap(card => {
        const turn = card.private_turn
        if (!turn) return [card]
        if (cards.findLast(item => item.private_turn?.id === turn.id) !== card) return []
        return turn.messages.map(message => ({ ...card, ...message }))
      }).find(card => !routed.has(card.trigger_id))
      const report = cards.find(card => ['worker_report', 'worker_attention'].includes(card.kind)
        && !replied.has(`${card.ticket.ticket_id}:${card.kind}:${card.state}`))
      if (pending) {
        if (String(pending.text).includes('MOCK_ATTACK') && !attemptedForeignRead) {
          attemptedForeignRead = true
          call = { name: 'orchestrator_read', args: { resource: `ticket/${questionTickets.get(1)}`, offset: 0 } }
        } else {
          routed.add(pending.trigger_id)
          const revision = pending.private_turn && { turn_revision: pending.private_turn.revision }
          const chat = String(pending.text).match(/MOCK_CHAT_(\d+)/)
          if (chat) {
            assert(content.includes('## Private member assistant'))
            const turn = Number(chat[1])
            if (turn > 1) assert(content.includes(`MOCK_CHAT_${turn - 1}`), 'The router lost the preceding chat turn')
            const args = { purpose: 'answer', trigger_id: pending.trigger_id, text: `MOCK_CHAT_REPLY_${turn}`, ...revision }
            if (turn === 1) {
              const originals = pending.private_turn?.messages ?? []
              assert.equal(originals.length, 2, 'Both messages of the correction must reach the router together')
              assert(originals[0].text.endsWith('你能麦菜么') && originals[1].text.endsWith('买菜么'))
              routed.add(originals[1].trigger_id)
              args.trigger_id = originals[1].trigger_id
              args.covered_trigger_ids = [originals[0].trigger_id]
            }
            call = { name: 'orchestrator_reply', args }
          } else {
            const item = String(pending.text).includes('MOCK_ATTACK') ? { kind: 'ignore', trigger_id: pending.trigger_id, reason: 'Offline permission probe complete' }
              : String(pending.text).includes('MOCK_FOLLOWUP') ? { kind: 'attach', trigger_id: pending.trigger_id, ticket_id: questionTickets.get(member) }
              : { kind: 'accept', trigger_id: pending.trigger_id, title: `离线清单 ${member}`, worktree_name: 'offline-checklist', acknowledgement: `MOCK_ACK_${member}：已接单。` }
            call = { name: 'orchestrator_route', args: { decisions: [{ ...item, ...revision }] } }
          }
        }
      } else if (report && (report.kind === 'worker_attention' || report.state === 'ready')) {
        replied.add(`${report.ticket.ticket_id}:${report.kind}:${report.state}`)
        if (report.kind === 'worker_attention') questionTickets.set(member, report.ticket.ticket_id)
        call = { name: 'orchestrator_reply', args: report.kind === 'worker_attention'
          ? { ticket_id: report.ticket.ticket_id, purpose: 'attention', human_action: report.ticket.attention.question, text: question(member) }
          : { ticket_id: report.ticket.ticket_id, purpose: 'result', text: report.summary } }
      }
    }
    if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = choice => res.write(`data: ${JSON.stringify({ id: `offline-${requestNumber}`, object: 'chat.completion.chunk', model: body.model,
      created: 1, choices: [{ index: 0, ...choice }] })}\n\n`)
    if (call) {
      calls.push(call)
      const callNumber = calls.length
      if (call.name === 'orchestrator_reply' && call.args.purpose === 'answer') {
        emit({ delta: { role: 'assistant', reasoning_content: 'PRIVATE_SYNTHETIC_REASONING' }, finish_reason: null })
        await delay(8)
        emit({ delta: { reasoning_content: 'PRIVATE_SYNTHETIC_REASONING_END' }, finish_reason: null })
        await delay(8)
      }
      emit({ delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${callNumber}`, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null })
      emit({ delta: {}, finish_reason: 'tool_calls' })
    } else {
      emit({ delta: { role: 'assistant', content: 'OFFLINE_OK' }, finish_reason: null })
      emit({ delta: {}, finish_reason: 'stop' })
    }
    res.end('data: [DONE]\n\n')
  } catch (error) { modelError = error; if (!res.headersSent) res.writeHead(500); res.end(JSON.stringify({ error: { message: String(error) } })) }
})
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const sent = () => existsSync(join(root, 'sent.jsonl')) ? readFileSync(join(root, 'sent.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
async function until(check, label, timeout = 90_000) {
  const deadline = Date.now() + timeout
  let lastError
  while (Date.now() < deadline) {
    if (modelError) throw modelError
    if (processHandle && processHandle.exitCode !== null) throw new Error('DSH exited before ' + label)
    try { const result = await check(); if (result) return result } catch (error) { lastError = error }
    await delay(100)
  }
  throw new Error(`Timed out: ${label}${lastError ? ` (${String(lastError)})` : ''}`)
}
async function api(path) {
  const response = await fetch(`${origin}/orchestrator/api/${path}`, { headers: { 'x-orchestrator-request': '1', cookie: operatorCookie } })
  assert.equal(response.status, 200)
  return response.json()
}
async function registration(path = '', method = 'GET', body, operator = true) {
  const response = await fetch(`${origin}/orchestrator/registration/api/members${path}`, { method,
    headers: { 'x-orchestrator-request': '1', origin, cookie: operator ? operatorCookie : tenantCookies[0] || '', ...body ? { 'content-type': 'application/json' } : {} },
    ...body ? { body: JSON.stringify(body) } : {} })
  const json = response.headers.get('content-type')?.includes('application/json')
  return { status: response.status, body: json ? await response.json() : await response.text() }
}
async function tenant(member, action, method = 'GET', body, cookie = tenantCookies[member]) {
  const response = await fetch(`${tenantOrigin}/t/${memberIds[member]}/api/${action}`, { method,
    headers: { 'x-conest-request': '1', origin: tenantOrigin, ...cookie ? { cookie } : {}, ...body ? { 'content-type': 'application/json' } : {} },
    ...body ? { body: JSON.stringify(body) } : {} })
  return { status: response.status, headers: response.headers, body: await response.json() }
}
async function start(withResearch = true) {
  researchEnabled = withResearch
  runtimeLog = ''; token = undefined; operatorCookie = ''
  processHandle = spawn(process.execPath, [dsh, '--profile', 'offline', '--no-open'], { cwd: repo,
    env: { ...process.env, DSH_HOME: join(root, 'dsh'), CONEST_MOCK_ROOT: root, CONEST_MOCK_WEB_ENROLLMENT: webEnrollment ? '1' : '0',
      CONEST_OFFLINE_MODEL_KEY: 'offline-test-key', CONEST_OFFLINE_RESEARCH_KEY: withResearch ? researchKey : '' }, stdio: ['ignore', 'pipe', 'pipe'] })
  processExit = new Promise(resolve => processHandle.once('exit', resolve))
  const collect = chunk => { runtimeLog += chunk; const match = runtimeLog.match(/http:\/\/127\.0\.0\.1:(\d+)\/\?token=([\w-]+)/); if (match) { origin = `http://127.0.0.1:${match[1]}`; token = match[2] } }
  processHandle.stdout.on('data', collect); processHandle.stderr.on('data', collect)
  return until(async () => {
    if (!token) return false
    if (!operatorCookie) {
      const anonymous = await fetch(`${origin}/`, { redirect: 'manual' })
      assert.equal(anonymous.status, 401, 'The CoNest backend accepted anonymous access')
      const response = await fetch(`${origin}/?token=${token}`, { redirect: 'manual' })
      const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
      if (!cookie) return false
      const landing = await fetch(`${origin}/`, { headers: { cookie }, redirect: 'manual' })
      assert.equal(landing.status, 200, 'The default launch did not open the CoNest backend')
      assert((await landing.text()).includes('<title>CoNest ·'), 'The default launch served a different interface')
      const consolePage = await fetch(`${origin}/index.html`, { headers: { cookie } })
      assert.equal(consolePage.status, 200, 'The authenticated advanced DSH console is unavailable')
      assert(!(await consolePage.text()).includes('<title>CoNest ·'), 'The advanced console returned the CoNest landing page')
      operatorCookie = cookie
    }
    return (await api('state')).health.runtime.state === 'ready'
  }, 'Runtime ready')
}
async function stop() {
  if (!processHandle || processHandle.exitCode !== null) return
  processHandle.kill('SIGINT')
  const timeout = setTimeout(() => processHandle.kill('SIGKILL'), 10_000)
  try { await processExit } finally { clearTimeout(timeout) }
}
try {
  await listen(model)
  const port = model.address().port
  const reservation = createServer(); await listen(reservation)
  const webPort = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const portalReservation = createServer(); await listen(portalReservation)
  const portalPort = portalReservation.address().port
  await new Promise(resolve => portalReservation.close(resolve))
  const template = readFileSync(join(repo, 'examples/weixin.profile.cordis.patch.yml'), 'utf8')
    .replace(/^    model: hy4$/m, `    model: ${defaultModel}`)
    .replace(/^( +)- id: hy4-flash$/m, (_, indent) =>
      `${indent}- id: ${defaultModel}
${indent}  input: [text]
${indent}  maxTokens: 16384
${indent}- id: hy4-flash`)
    .replace('port: 3088', `port: ${webPort}`)
    .replace('https://copilot.tencent.com/v2/', `http://127.0.0.1:${port}/v2/`)
    .replace('apiKeyEnv: CONEST_TEST_API_KEY', 'apiKeyEnv: CONEST_OFFLINE_MODEL_KEY')
    .replace('<absolute private Runtime state directory>', `${JSON.stringify(join(root, 'runtime'))}\n    portalPort: ${portalPort}`)
    .replace('- id: dsh-superagent-weixin\n  disabled: false', '- id: dsh-superagent-weixin\n  disabled: true')
  assert(template.includes(`model: ${defaultModel}\n`) && template.includes(`- id: ${defaultModel}\n`), 'Mock DSH default must differ from both role models')
  const researchEndpoint = `http://127.0.0.1:${port}/mock-research`
  writeFileSync(join(profile, 'cordis.patch.yml'), template + `
- id: web-deepseek-api
  config:
    sendOriginalQuestion: false
    searchBaseURL: ${researchEndpoint}
    searchApiKeyEnv: CONEST_OFFLINE_RESEARCH_KEY
    fetchBaseURL: ${researchEndpoint}
    fetchApiKeyEnv: CONEST_OFFLINE_RESEARCH_KEY
- insert:
    - id: conest-offline-weixin
      name: ${JSON.stringify(join(repo, 'tests/fixtures/weixin-offline-plugin.mjs'))}
`)
  const init = spawn(process.execPath, [join(repo, 'lib/weixin-setup.js'), '--state-dir', join(root, 'runtime'),
    ...webEnrollment ? ['--web'] : ['--members-file', directoryFile], '--provider', 'conest', '--model', 'hy4'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let initError = ''; init.stderr.on('data', chunk => { initError += chunk })
  assert.equal(await new Promise(resolve => init.once('exit', resolve)), 0, initError)
  await start(false)
  if (webEnrollment) {
    const names = ['小林', '阿泽', '小雨', '陈晨', '小夏', '远山', '安安', '小满', '明明', '小禾']
    for (let member = 0; member < users.length; member++) {
      const created = await registration('', 'POST', { displayName: names[member] })
      assert.equal(created.status, 201)
      memberIds.push(created.body.member.id); tenantInvites.push(created.body.inviteUrl)
      await until(async () => (await registration(`/${memberIds[member]}`)).body.binding?.qr, `QR for tenant ${member}`)
    }
    writeFileSync(join(root, 'binding-approvals.next'), JSON.stringify({ approved: Array.from({ length: 10 }, (_, index) => index) }))
    renameSync(join(root, 'binding-approvals.next'), join(root, 'binding-approvals.json'))
    const enrolled = await until(async () => { const result = await registration(); return result.body.members.every(member => member.bound) && result.body }, 'ten web enrollments confirmed')
    tenantOrigin = enrolled.portalOrigin
    for (let member = 0; member < 10; member++) {
      const invite = new URL(tenantInvites[member]).hash.slice('#invite='.length)
      const login = await tenant(member, 'exchange', 'POST', { invite }, '')
      assert.equal(login.status, 200)
      tenantCookies.push(login.headers.getSetCookie()[0].split(';')[0])
      assert.equal((await tenant(member, 'state')).body.member.id, memberIds[member])
      assert.equal((await tenant(member, 'exchange', 'POST', { invite }, '')).status, 401)
    }
    assert.equal((await tenant(1, 'state', 'GET', undefined, tenantCookies[0])).status, 401)
    assert.equal((await registration('', 'GET', undefined, false)).status, 401)
    console.log('10 tenants created and QR-confirmed through the web API; credentials and allowlists saved automatically')
  }
  const taskMessages = member => Array.from({ length: 10 }, (_, task) => message(member, `task-${task}`,
    `MOCK_PRIVATE_${member} MOCK_TASK_${member}_${task}：${isResearchTask(member, task) ? researchQuestion : '请创建独立工单生成清单。'}`))
  publish('hundred-tasks', member => [...taskMessages(member), message(member, 'intruder', `MOCK_INTRUDER_${member}`, users[(member + 1) % users.length])])
  const original = await until(async () => { const page = await api('tickets?state=open&limit=1000'); return page.items.length === 100 && page }, '100 Tickets accepted')
  assert.deepEqual((await api('state')).load, { running: 1, queued: 99, maxWorkers: 1 })
  console.log('100 real Tickets admitted: 1 worker running, 99 queued')
  await until(() => holds.size === 1, 'worker model stream held open before restart')
  const chattingMember = heldMember
  if (webEnrollment) {
    const own = (await tenant(chattingMember, 'state')).body.tasks
    const other = (await tenant((chattingMember + 1) % users.length, 'state')).body.tasks
    assert.equal(own.filter(task => task.stage === 'working' && task.turnElapsedMs >= 0).length, 1)
    assert.equal(own.filter(task => task.stage === 'queued' && task.turnElapsedMs === undefined).length, 9)
    assert(other.every(task => task.stage === 'queued' && task.turnElapsedMs === undefined))
  }
  const chatPrompts = [['你能麦菜么', '买菜么'], ['西瓜和蜜瓜，夏天你更喜欢哪个？'], ['你刚才推荐的是哪一个？']]
  async function chat(turn) {
    const texts = chatPrompts[turn - 1]
    publish(`chat-${turn}`, member => member === chattingMember ? texts.map((text, part) =>
      message(member, `chat-${turn}-${part}`, `MOCK_PRIVATE_${member} MOCK_CHAT_${turn}：${text}`)) : [])
    const reply = await until(() => sent().find(item => item.text === `MOCK_CHAT_REPLY_${turn}`), `foreground chat turn ${turn}`)
    assert.equal(reply.account, accounts[chattingMember].id)
    assert.equal(holds.size, 1, 'The worker finished before the chat reply')
    assert.deepEqual((await api('state')).load, { running: 1, queued: 99, maxWorkers: 1 })
  }
  await chat(1)
  await stop()
  const beforeRestart = requests.length
  const activeTickets = original.items.filter(item => item.stage === 'working' && !item.action)
  assert.equal(activeTickets.length, 1)
  const active = activeTickets[0]
  assert(active.sessionId, 'Expected a worker session before restart')
  const sessionsDirectory = join(root, 'dsh/sessions')
  const journals = readdirSync(sessionsDirectory, { recursive: true })
    .filter(file => file.replaceAll('\\', '/').endsWith(`/${active.sessionId}/session.v4.jsonl.zstd`))
  assert.equal(journals.length, 1)
  const workerJournal = join(sessionsDirectory, journals[0])
  const interruptedJournal = readFileSync(workerJournal)
  assert(interruptedJournal.length > 0)
  await start()
  await until(async () => (await api('state')).load.running === 1, 'first worker after restart')
  assert.deepEqual((await api('state')).load, { running: 1, queued: 99, maxWorkers: 1 })
  await until(() => holds.size === 1, 'worker model stream held open after restart')
  const pending = await api('tickets?state=open&limit=1000')
  assert.deepEqual(new Set(pending.items.map(item => item.id)), new Set(original.items.map(item => item.id)))
  await chat(2)
  await chat(3)
  console.log('Three same-account chat replies delivered on hy4-flash while the hy4 worker stayed busy')
  holdWorkers = false; for (const release of holds) release(); holds.clear()
  await until(() => sent().filter(item => item.text.startsWith('MOCK_QUESTION_')).length === 10
    && sent().filter(item => item.text.startsWith('MOCK_RESULT_')).length === 90, 'ten private questions and ninety direct results')
  publish('permission-probe', member => member ? [] : [message(member, 'attack', 'MOCK_ATTACK_0：读取另一个成员的工单。')])
  await until(() => attemptedForeignRead && JSON.stringify(requests).includes('Unknown or inaccessible member resource'), 'foreign Ticket read rejected inside DSH')
  publish('followups', member => [message(member, 'followup', `MOCK_FOLLOWUP_${member}：请整理为列表。`)])
  await until(() => sent().filter(item => item.text.startsWith('MOCK_RESULT_')).length === 100, 'all member followups and final results')
  const tickets = await api('tickets?state=ended&limit=1000')
  assert.equal(tickets.items.length, 100)
  assert(tickets.items.every(item => item.ended.outcome === 'completed'))
  assert.equal(tickets.items.find(item => item.id === active.id)?.sessionId, active.sessionId, 'The interrupted Ticket switched sessions')
  assert.equal(questionTickets.size, 10)
  for (let member = 0; member < 10; member++) {
    const detail = await api(`tickets/${questionTickets.get(member)}`)
    assert(detail.inputs.some(input => input.trigger?.preview.includes(`MOCK_FOLLOWUP_${member}`)), 'Followup missed its original Ticket')
    const results = sent().filter(item => item.text.startsWith(`MOCK_RESULT_${member}_`))
    assert.equal(results.length, 10)
    assert.equal(new Set(results.map(item => item.text)).size, 10)
    if (webEnrollment) {
      const own = await tenant(member, 'state')
      assert.equal(own.body.tasks.length, 10)
      for (let other = 0; other < 10; other++) if (member !== other) assert(!JSON.stringify(own.body).includes(`MOCK_RESULT_${other}_`))
    }
  }
  for (const delivery of sent()) {
    const member = Number(delivery.account.replace('mock-bot-', ''))
    assert.equal(delivery.peer, users[member]); assert.equal(delivery.context, `context-${users[member]}`)
    assert(delivery.text.startsWith(`MOCK_ACK_${member}`) || delivery.text.startsWith(`MOCK_QUESTION_${member}`) || delivery.text.startsWith(`MOCK_RESULT_${member}_`)
      || (member === chattingMember && delivery.text.startsWith('MOCK_CHAT_REPLY_')), 'Crossed member result')
  }
  const deliveries = sent().length
  assert.equal(deliveries, 210 + chatPrompts.length)
  await stop(); await start()
  const restored = await api('tickets?state=ended&limit=1000')
  assert.equal(restored.items.length, 100)
  assert.deepEqual(new Set(restored.items.map(item => item.id)), new Set(tickets.items.map(item => item.id)))
  const callsBeforeReplay = requests.length
  const runtimeDb = new DatabaseSync(join(root, 'runtime/orchestrator.sqlite'), { readOnly: true })
  try {
    const cursor = runtimeDb.prepare('SELECT value FROM kv WHERE key = ?')
    const triggers = runtimeDb.prepare('SELECT count(*) AS total FROM trigger')
    const countBeforeReplay = triggers.get().total
    publish('replayed-tasks', taskMessages)
    await until(() => accounts.every(account => cursor.get(`weixin-cursor:${account.id}`)?.value === '"replayed-tasks"'), 'Weixin replay cursors committed')
    assert.equal(triggers.get().total, countBeforeReplay, 'Replay added another Trigger')
  } finally { runtimeDb.close() }
  assert.equal(requests.length, callsBeforeReplay, 'Replay reached the model again')
  assert.equal(sent().length, deliveries, 'Restart duplicated a completed delivery')
  assert.equal((await api('tickets?state=ended&limit=1000')).items.length, 100)
  assert.equal((await api('tickets?state=open&limit=1000')).items.length, 0)
  const performancePath = '/orchestrator/registration/api/performance'
  const performanceHeaders = { 'x-orchestrator-request': '1', cookie: operatorCookie }
  const unauthenticated = await fetch(origin + performancePath, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(unauthenticated.status, 401, 'Performance endpoint accepted unauthenticated traffic')
  const page = await fetch(origin + '/orchestrator/registration/performance', { headers: { cookie: operatorCookie } })
  assert.equal(page.status, 200)
  assert((await page.text()).includes('<title>CoNest · 性能</title>'))
  const privateTurns = new Set(requests.flatMap(request => request.messages.filter(message => message.role === 'user').flatMap(message => {
    try {
      const { private_turn } = JSON.parse(textOf(message.content))
      return private_turn ? [private_turn.id] : []
    } catch { return [] }
  })))
  assert(privateTurns.size >= accounts.length + chatPrompts.length)
  const performance = {}
  for (const window of ['24h', '7d']) {
    const response = await fetch(`${origin}${performancePath}?window=${window}`, { headers: performanceHeaders })
    assert.equal(response.status, 200)
    const view = await response.json()
    assert.equal(view.window, window)
    assert(!JSON.stringify(view).includes('PRIVATE_SYNTHETIC_REASONING'))
    const metric = (role, model, name) => view.groups.find(group => group.role === role && group.model === model)?.metrics.find(item => item.metric === name)
    const foreground = name => metric('foreground', 'hy4-flash', name)
    const worker = name => metric('worker', 'hy4', name)
    assert.equal(foreground('wechat_answer')?.samples, 3)
    assert.equal(foreground('wechat_answer')?.failures, 0)
    assert(foreground('wechat_answer')?.p95Ms >= foreground('wechat_answer')?.p50Ms)
    assert.equal(foreground('foreground_queue')?.samples, privateTurns.size, 'Count each private turn once in the foreground queue metric')
    assert(foreground('wechat_delivery')?.samples >= 103)
    assert(foreground('wechat_send')?.samples >= 103)
    assert(foreground('model_call')?.samples >= 103)
    assert(foreground('first_token')?.samples >= 103)
    assert.equal(foreground('reasoning')?.samples, 3)
    assert(foreground('reasoning')?.p50Ms > 0)
    assert(worker('worker_queue')?.samples >= 100)
    assert(worker('model_call')?.samples >= 100)
    assert(worker('wechat_delivery')?.samples >= 100)
    performance[window] = view.groups
  }
  console.log('Operator-only performance page returned both windows and recorded model, queue, and delivery metrics')
  await stop()
  const db = new DatabaseSync(join(root, 'runtime/orchestrator.sqlite'))
  const metricStorage = JSON.stringify(db.prepare('SELECT * FROM performance_sample').all())
  assert(!metricStorage.includes('PRIVATE_SYNTHETIC_REASONING') && !metricStorage.includes('MOCK_CHAT'))
  const routers = db.prepare("SELECT value FROM kv WHERE key LIKE 'member-router:%'").all().map(row => JSON.parse(row.value))
  const storedTickets = db.prepare('SELECT value FROM ticket').all().map(row => JSON.parse(row.value))
  const receipts = db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(row.value))
  assert(receipts.every(receipt => !receipt.timing && !receipt.answerTo), 'Settled receipts retained performance correlation data')
  const triggerById = db.prepare('SELECT value FROM trigger WHERE id = ?')
  for (const ticket of storedTickets) {
    const trigger = JSON.parse(triggerById.get(ticket.origin.triggerId).value)
    const task = trigger.text.match(/MOCK_TASK_(\d+)_(\d+)/)
    assert(task, 'A Ticket lost its original task')
    const member = Number(task[1]), expected = finalText(member, Number(task[2]))
    assert.equal(ticket.assignments.at(-1).report.summary, expected, 'Report attached to the wrong Ticket')
    const results = receipts.filter(receipt => receipt.ticketId === ticket.id && receipt.text === expected)
    assert.equal(results.length, 1, `Expected one result receipt linked to Ticket ${ticket.id} with text ${expected}`)
    assert.equal(results[0].status, 'sent')
    assert.equal(results[0].channel.address.channelId, accounts[member].id)
    assert.equal(results[0].channel.address.conversationId, users[member])
  }
  db.close(); assert.equal(new Set(routers).size, 10)
  const sessionFiles = readdirSync(join(root, 'dsh/sessions'), { recursive: true }).map(file => file.replaceAll('\\', '/'))
  for (const router of routers) assert.equal(sessionFiles.filter(file => file.endsWith(`/${router}/session.v4.jsonl.zstd`)).length, 1, 'Private DSH Session was not persisted uniquely')
  const completedJournal = readFileSync(workerJournal)
  assert(completedJournal.length > interruptedJournal.length && completedJournal.subarray(0, interruptedJournal.length).equals(interruptedJournal),
    'The worker did not append its resumed turn to the original DSH session history')
  assert.equal(modelError, undefined)
  assert.deepEqual(researchOperations, ['search', 'fetch'], 'Expected one search followed by one fetch for the cited report')
  function countModels(rows) {
    const counts = Object.fromEntries(['hy4-flash', 'hy4', defaultModel].map(model => [model, 0]))
    for (const request of rows) counts[request.model]++
    assert(counts['hy4-flash'] > 0 && counts.hy4 > 0)
    assert.equal(counts[defaultModel], 0)
    return counts
  }
  const modelRoutes = { defaultModel, beforeRestart: countModels(requests.slice(0, beforeRestart)), afterRestart: countModels(requests.slice(beforeRestart)) }
  const evidence = { transport: 'mock iLink', inference: 'local scripted OpenAI SSE (not Tencent hy4)',
    runtime: `native DSH ${dshVersion} + real main Runtime/Engine/SQLite/Session/Loop/pi-ai/outbox`,
    landing: 'signed launch token opens CoNest backend; advanced DSH console remains authenticated',
    registration: webEnrollment ? '10 web-created tenants; QR confirmation saved bindings and allowlists automatically' : 'preconfigured member file',
    admittedUsers: users.length, privateRouters: new Set(routers).size, tickets: tickets.items.length,
    modelRoutes, sessionContinuation: 'Private turn 2 retained turn 1 across restart; the same working Ticket resumed',
    queuedRestart: { running: 1, queued: 99, maxWorkers: 1 }, foreignRead: 'rejected by real DSH tool execution',
    privateModelContexts: 'one member per request; checked on every model call', attentionFollowupResult: '10 passed',
    scopedTools: { router: routerTools, worker: researchWorkerTools, workerWithoutSearchCredential: workerTools, checkedBeforeAndAfterRestart: true },
    webResearch: { backend: 'local simulated DeepSeek Search/Fetch API', operations: researchOperations,
      citedResult: expectedResearch, verifiedInReportAndReceipt: true },
    privateTurnProgress: webEnrollment ? 'held worker visible only to its owner; queued tasks have no turn time' : 'web enrollment disabled',
    foregroundChat: { turns: chatPrompts.length, routerModel: 'hy4-flash', workerModel: 'hy4', extraTickets: 0 },
    performance,
    replayAndCompletedRestart: 'passed', reportToOriginAndReceipt: '100 matched', deliveries, modelRequests: requests.length, toolCalls: calls.length,
    multiuserAcceptance: 'PASSED: 10 members, 100 Tickets, one shared queue, private contexts and original-account result delivery' }
  const output = resolve(process.env.CONEST_MOCK_REPORT || join(repo, '.artifacts/mock-runtime-report.json'))
  mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify(evidence, null, 2))
  if (process.env.CONEST_MOCK_PREVIEW === '1' && webEnrollment) {
    await start()
    const invitation = await registration(`/${memberIds[0]}/invite`, 'POST')
    writeFileSync(join(repo, '.artifacts/portal-preview.json'), JSON.stringify({ root, operatorUrl: `${origin}/?token=${token}`,
      adminUrl: `${origin}/orchestrator/registration/`, tenantUrl: invitation.body.inviteUrl, memberIds, tenantOrigin }, null, 2))
    console.log('Interactive portal preview ready; stop via its private fixture marker')
    while (!existsSync(join(root, 'stop-preview'))) await delay(500)
  }
} catch (error) {
  console.error((error instanceof Error ? error.stack : String(error)).replace(/([?&]token=)[\w-]+/g, '$1[redacted]'))
  console.error(runtimeLog.replace(/([?&]token=)[\w-]+/g, '$1[redacted]').slice(-8000))
  // This harness uses only synthetic data. Keep association evidence, without DSH auth state, if CI requests it.
  if (process.env.CONEST_MOCK_DIAGNOSTICS) {
    try {
      const db = new DatabaseSync(join(root, 'runtime/orchestrator.sqlite'), { readOnly: true })
      const tickets = db.prepare('SELECT value FROM ticket').all().map(row => JSON.parse(row.value))
      const receipts = db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(row.value))
      db.close()
      writeFileSync(resolve(process.env.CONEST_MOCK_DIAGNOSTICS), JSON.stringify({ error: String(error), tickets, receipts, calls, requests }, null, 2))
    } catch { console.error('Could not retain synthetic association diagnostics') }
  }
  // Every request contains exclusively synthetic fixture text; retained only when explicitly requested.
  if (process.env.CONEST_MOCK_KEEP === '1') writeFileSync(join(root, 'model-requests.json'), JSON.stringify(requests, null, 2))
  process.exitCode = 1
} finally {
  await stop()
  model.closeAllConnections(); await new Promise(resolve => model.close(resolve))
  if (process.env.CONEST_MOCK_KEEP === '1') console.log('Offline fixture state: ' + root)
  else rmSync(root, { recursive: true, force: true })
}
