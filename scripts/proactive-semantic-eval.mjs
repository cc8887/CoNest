import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { GroupJudgmentSchema } from '../src/ingress/group-address.ts'
import { admissionCases, admissionScope } from '../tests/fixtures/group-admission-cases.ts'
import { claimVariants, questionVariants } from '../tests/fixtures/group-followup-cases.ts'
import { t18CoverageCases } from '../tests/fixtures/t18-scope-coverage.ts'

const groups = {
  T18: t18CoverageCases, I19: questionVariants, T09: claimVariants,
  T01: admissionCases.filter(sample => sample.id.startsWith('T01-')),
  T17: admissionCases.filter(sample => sample.id.startsWith('T17-')),
}
const rounds = [1, 2, 3]
for (const [family, samples] of Object.entries(groups)) {
  if (samples.length !== 10 || new Set(samples.map(sample => sample.id)).size !== samples.length) {
    throw new Error(`Expected ten unique variants in ${family}`)
  }
}

function testArguments(family, round) {
  if (family === 'T18') return { flag: 'T18', filter: `T18 semantic round ${round} · ` }
  if (family === 'I19' || family === 'T09') return { flag: 'FOLLOWUP', filter: `followup semantic round ${round} · '${family}-` }
  if (family === 'handoff') return { filter: "offline replay.*'T09-worker-handoff' ·" }
  return { flag: 'ADMISSION', filter: `admission semantic round ${round} · '${family}-` }
}

async function runShard(dir, { family, round, addressTokens }) {
  const prefix = join(dir, `${family}-r${round}`), { flag, filter } = testArguments(family, round)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CONEST_LIVE_')))
  Object.assign(env, { CONEST_LIVE_REPLAY_MODEL: 'production', CONEST_LIVE_REPLAY_LEDGER: `${prefix}.jsonl` })
  if (addressTokens) env.CONEST_LIVE_REPLAY_ADDRESS_TOKENS = String(addressTokens)
  if (flag) env[`CONEST_LIVE_${flag}_EVAL`] = '1'
  const log = createWriteStream(`${prefix}.log`, { mode: 0o600 }), began = performance.now()
  const child = spawn('pnpm', ['exec', 'vitest', 'run', 'tests/offline-group-collaboration.spec.ts', '-t', filter,
    '--reporter=json', `--outputFile=${prefix}.vitest.json`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.pipe(log, { end: false })
  child.stderr.pipe(log, { end: false })
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  await new Promise(resolve => log.end(resolve))
  const seconds = (performance.now() - began) / 1000
  console.log(`${addressTokens ? `${addressTokens} tokens · ` : ''}${family} 第 ${round} 轮 ${seconds.toFixed(1)} 秒`)
  return { family, round, seconds, exit, addressTokens }
}

function loadShard(dir, family, round) {
  const base = join(dir, `${family}-r${round}`)
  const regraded = existsSync(`${base}.regraded.vitest.json`)
  const prefix = regraded ? `${base}.regraded` : base
  const ledger = readFileSync(`${prefix}.jsonl`, 'utf8').trim().split('\n').map(row => JSON.parse(row))
  const raw = JSON.parse(readFileSync(`${prefix}.vitest.json`, 'utf8'))
  const tests = raw.testResults.flatMap(suite => suite.assertionResults).filter(test => ['passed', 'failed'].includes(test.status))
  return { ledger, tests, regraded }
}

const resultPhases = { T18: 'coverage', I19: 'question', T09: 'claim', T01: 'consider', T17: 'consider' }

function checkMeaning(family, sample, decision, actual, results) {
  if (family === 'T18') {
    if (sample.kind !== 'full') return decision.action === 'separate'
    return decision.action === 'covered' && decision.ticketId === actual.originalId && sample.existing.scope.includes(decision.quote)
  }
  if (family === 'T09') {
    if (decision.action !== sample.expected) return false
    const { id, text } = sample.later.message
    return decision.action !== 'claimed' || decision.evidence.id === id && text.includes(decision.evidence.quote)
  }
  if (family === 'I19') {
    if (decision.action !== sample.expected) return false
    if (decision.action === 'wait') return true
    const messages = [...sample.context, ...sample.later.map(turn => turn.message)]
    const sources = decision.action === 'answer' ? decision.excerpts : [decision.evidence ?? decision.closingTurn]
    if (!sources.every(source => messages.some(message => message.id === source.id && message.text.includes(source.quote)))) return false
    if (decision.action === 'close') return decision.evidence.id === sample.citation.id
    if (decision.action === 'ask' && (decision.closingTurn.id !== sample.citation.id
      || results.some(item => item.seconds < sample.after && item.result?.action !== 'wait'))) return false
    const text = decision.question ?? decision.excerpts.map(source => source.quote).join('\n')
    return sample.required.test(text) && !sample.forbidden?.test(text)
  }
  if (sample.expected === 'ignore') return decision.action === 'none' || decision.assessment?.decision === 'ignore'
  const assessment = decision.assessment
  if (decision.action !== 'work' || assessment.decision !== 'accept' || !assessment.direction.implementation_requested
    || assessment.direction.target_basis === 'undetermined' || assessment.direction.requires_design_decision
    || !assessment.rule_assessments.some(rule => rule.rule_id === sample.rule && rule.matched)
    || !assessment.intent_evidence || !sample.text.includes(assessment.intent_evidence)) return false
  const { missingScope, overscoped } = admissionScope(sample, assessment.scope)
  return !missingScope.length && !overscoped
}

const percent = (count, total) => total ? `${count}/${total}（${(count / total * 100).toFixed(1)}%）` : '无样本'
const cell = text => String(text).replaceAll('|', '\\|').replace(/\r?\n/gu, ' ↵ ')
const compact = value => JSON.stringify(value)

function summarize(trials) {
  const eligible = trials.filter(item => item.required), valid = eligible.filter(item => item.valid)
  return {
    total: trials.length, eligible: eligible.length, valid: valid.length, correct: valid.filter(item => item.correct).length,
    endpoint: trials.filter(item => item.endpoint).length, passed: trials.filter(item => item.passed).length,
  }
}

function trialStatus(trial) {
  if (!trial.required) return trial.endpoint ? '宿主直接拦截' : '宿主断言失败'
  if (!trial.attempts.length) return '未到目标模型阶段'
  if (!trial.valid) return '无有效目标响应'
  if (!trial.correct) return '语义误判'
  return trial.endpoint ? '通过' : '宿主断言失败'
}

function displayActual(trial) {
  const { result, actual, calls } = trial
  const output = []
  const failedCalls = calls.filter(call => call.error).map(call => `${call.phase} ${call.error}`)
  if (failedCalls.length) output.push(failedCalls.join('、'))
  const address = actual?.modelResults?.find(item => item.phase === 'address')?.result
  if (!trial.attempts.length && address) output.push(`寻址 ${compact(address)}`)
  if (!trial.attempts.length) {
    const candidate = actual?.modelResults?.find(item => item.phase === 'consider')?.result
    if (candidate) output.push(`候选判断 ${compact(candidate)}`)
  }
  if (result) {
    const assessment = result.assessment
    output.push(`模型 ${compact(assessment ? { action: result.action, decision: assessment.decision, scope: assessment.scope,
      intent_evidence: assessment.intent_evidence, reason: assessment.reason } : result)}`)
  } else if (trial.attempts.length) {
    const call = calls.filter(item => item.phase === resultPhases[trial.family]).at(-1)
    if (call?.text) output.push(`目标阶段原始输出 ${call.text.slice(0, 350)}`)
  }
  for (const call of calls.filter(item => item.phase === 'question-confirm' || item.phase === 'question-retry')) {
    if (call.text) output.push(`${call.phase} ${call.text.slice(0, 350)}`)
  }
  if (actual) {
    if (trial.family === 'T18') output.push(`宿主 ${actual.action}，原单关联 ${actual.reuse.length}，新增 ${actual.newTickets.length}，第 9/10 秒入队 ${actual.enqueuesAt9}/${actual.enqueuesAt10}`)
    else {
      output.push(`宿主 ${actual.action}，工单 ${actual.tickets}，入队 ${actual.enqueues}，回执 ${actual.acknowledgements}，回复 ${compact(actual.messages)}`)
      if (actual.ticketDetails.some(ticket => ticket.ended)) output.push(`工单结束原因 ${actual.ticketDetails.map(ticket => ticket.ended?.reason).filter(Boolean).join('、')}`)
      if (actual.missingScope?.length && actual.tickets) output.push(`范围缺少 ${actual.missingScope.join('、')}`)
      if (actual.overscoped) output.push('工单包含未授权范围')
    }
  } else output.push(trial.failure?.split('\n')[0] ?? '宿主未生成状态')
  return output.join('。')
}

function writeReport(dir) {
  const trials = [], calls = [], handoff = []
  let regradedShards = 0
  for (const [family, samples] of Object.entries(groups)) for (const round of rounds) {
    const shard = loadShard(dir, family, round)
    if (shard.regraded) regradedShards++
    if (shard.tests.length !== samples.length) throw new Error(`${family} round ${round} did not run all variants`)
    for (const sample of samples) {
      const id = `${sample.id}-r${round}`, records = shard.ledger.filter(row => row.id === id)
      const test = shard.tests.find(item => item.title.includes(sample.id))
      if (!test) throw new Error(`Missing test verdict for ${id}`)
      const actual = records.find(row => row.kind === 'actual'), requests = records.filter(row => row.kind === 'call')
      calls.push(...requests)
      const required = !sample.addressee && !sample.ruleDisabled
      const attempts = (actual?.modelResults ?? []).filter(item => item.phase === resultPhases[family])
      const result = attempts.at(-1)?.result, valid = required && !!result
      const correct = valid && checkMeaning(family, sample, result, actual, attempts)
      const endpoint = test.status === 'passed'
      trials.push({ family, caseId: sample.id, round, expected: family === 'T18' ? sample.kind === 'full' ? 'covered' : 'separate' : sample.expected,
        required, attempts, result, valid, correct, endpoint, passed: endpoint && (!required || correct), actual, calls: requests,
        failure: test.failureMessages[0] })
    }
  }
  for (const round of rounds) {
    const shard = loadShard(dir, 'handoff', round)
    if (shard.tests.length !== 1) throw new Error(`Expected one worker handoff in round ${round}`)
    const worker = shard.ledger.find(row => row.kind === 'call' && row.phase === 'worker-execute')
    const actual = shard.ledger.find(row => row.kind === 'actual' && row.action === 'worker_completed')
    const requests = shard.ledger.filter(row => row.kind === 'call')
    calls.push(...requests)
    const blocked = !worker ? requests.find(row => row.role === 'foreground' && row.error) : undefined
    handoff.push({ round, passed: shard.tests[0].status === 'passed' && worker?.model === 'hy4', worker, actual, blocked,
      failure: shard.tests[0].failureMessages[0] })
  }
  if (calls.some(call => call.model !== (call.role === 'worker' ? 'hy4' : 'hy4-flash')
    || call.served && call.served !== `${call.model}-ioa`)) throw new Error('Unexpected model routing or supplier model')
  const byFamily = Object.fromEntries(Object.keys(groups).map(family => [family, summarize(trials.filter(item => item.family === family))]))
  const byRound = rounds.map(round => ({ round, ...summarize(trials.filter(item => item.round === round)) }))
  const overall = summarize(trials)
  const data = { overall, byFamily, byRound, handoff, trials }
  writeFileSync(join(dir, 'analysis.json'), `${JSON.stringify(data, null, 2)}\n`)
  const lines = ['# CoNest 五类主动协作语义复评', '',
    '前台使用真实 hy4-flash，后台使用真实 hy4。每类 10 个变体各运行 3 次。T18 沿用预置已准入候选的范围比较入口，检查从覆盖判断到宿主复用或建单。其余四类从共享群消息入口运行。宿主使用临时 SQLite、可控时钟、合成消息和投递。', '',
    '有效响应率以应到达目标模型阶段的运行数作分母，未到阶段和无效输出均计入分母。语义正确率以实际获得的有效结果作分母。端到端要求宿主结果符合预期，且需要模型时取得正确的有效判断。单独报告只看宿主输出的断言结果，便于看出安全兜底。', '',
    '| 类别 | 有效响应率 | 语义正确率 | 端到端通过率 | 宿主断言通过率 |', '| --- | ---: | ---: | ---: | ---: |']
  const tableRow = (name, value) => `| ${name} | ${percent(value.valid, value.eligible)} | ${percent(value.correct, value.valid)} | ${percent(value.passed, value.total)} | ${percent(value.endpoint, value.total)} |`
  for (const [family, counts] of Object.entries(byFamily)) lines.push(tableRow(family, counts))
  lines.push(tableRow('合计', overall), '', '## 分轮结果', '', '| 轮次 | 有效响应率 | 语义正确率 | 端到端通过率 | 宿主断言通过率 |',
    '| --- | ---: | ---: | ---: | ---: |', ...byRound.map(round => tableRow(round.round, round)), '', '## 误判与失败', '',
    '| 用例和轮次 | 预期 | 失败类型 | 实际结果 |', '| --- | --- | --- | --- |')
  for (const trial of trials.filter(row => !row.passed)) lines.push(`| ${trial.caseId} / ${trial.round} | ${trial.expected} | ${trialStatus(trial)} | ${cell(displayActual(trial))} |`)
  lines.push('', '## 后台交接加测', '', '| 轮次 | 结果 | 实际 |', '| --- | --- | --- |')
  for (const row of handoff) lines.push(`| ${row.round} | ${row.passed ? '通过' : '失败'} | ${cell(row.actual
    ? `hy4 执行 ${(row.worker.ms / 1000).toFixed(2)} 秒。工单 ${row.actual.outcome}。结果 ${row.actual.copy}`
    : row.blocked ? `${row.blocked.model} ${row.blocked.phase} ${row.blocked.error}。未调用后台`
      : row.worker?.error ?? row.failure?.split('\n')[0] ?? '前台没有放行至后台')} |`)
  lines.push('', `模型请求共 ${calls.length} 次，前台 ${calls.filter(call => call.role === 'foreground').length} 次，后台 ${calls.filter(call => call.role === 'worker').length} 次。三条后台交接加测单独计分。`,
    '', '[逐轮模型结果、状态与断言](analysis.json)')
  if (regradedShards) lines.push('', `其中 ${regradedShards} 组使用原始捕获的模型响应重新评分，保留了首次运行的记录和原始评分。`)
  writeFileSync(join(dir, 'report.md'), `${lines.join('\n')}\n`)
  const tableStart = lines.findIndex(line => line.startsWith('| 类别'))
  console.log(lines.slice(tableStart, tableStart + Object.keys(groups).length + 3).join('\n'))
  console.log(join(dir, 'report.md'))
}

function latency(values) {
  const times = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!times.length) return '无样本'
  const percentile = fraction => (times[Math.ceil(times.length * fraction) - 1] / 1000).toFixed(2)
  return `${percentile(0.5)} / ${percentile(0.95)} 秒`
}

function addressMetrics(trials, tokens) {
  const attempts = trials.flatMap(trial => {
    const calls = trial.calls.filter(call => call.phase === 'address')
    const parsed = trial.actual?.modelResults?.filter(item => item.phase === 'address')
    if ((parsed && calls.length !== parsed.length) || calls.some(call => call.maxTokens !== tokens)) {
      throw new Error(`Address ledger mismatch for ${trial.caseId} round ${trial.round} at ${tokens} tokens`)
    }
    return calls.map((call, index) => {
      let result = parsed?.[index]?.result
      if (!parsed && !call.error && call.finish === 'stop') {
        // A later stage may fail before the host writes its final summary.
        try { result = GroupJudgmentSchema.safeParse(JSON.parse(call.text)).data } catch { /* Invalid JSON. */ }
      }
      const valid = !!result && call.ms <= 6000
      return { ...call, valid, open: valid && !result.respond && result.targetBotId === null && result.confidence >= 0.85 }
    })
  })
  const success = attempts.filter(call => call.valid)
  return { count: attempts.length, truncated: attempts.filter(call => call.finish === 'length').length, valid: success.length,
    open: attempts.filter(call => call.open).length,
    timedOut: attempts.filter(call => call.error?.includes('TimeoutError')).length,
    allLatency: latency(attempts.map(call => call.ms)), validLatency: latency(success.map(call => call.ms)) }
}

function writeAddressComparison(dir) {
  const arms = [512, 1024].map(tokens => ({ tokens, ...JSON.parse(readFileSync(join(dir, String(tokens), 'analysis.json'), 'utf8')) }))
  const all = arms.map(arm => addressMetrics(arm.trials, arm.tokens))
  const lines = ['# CoNest 寻址生成上限 A/B', '',
    '沿用 50 个变体各三轮和每轮一个后台交接加测。前台 hy4-flash，后台 hy4。每对分片交错启动，共享六路并发。寻址截止固定为 6 秒，变更量只有寻址请求的生成上限。', '',
    '寻址统计覆盖计分用例中的实际模型请求，包括需要语义寻址的后续消息。宿主直接寻址和固定候选的 T18 无寻址模型调用。有效响应要求生产解析成功且请求耗时不超过 6 秒。截断以供应商 finish_reason=length 为准。', '',
    '| 指标 | 512 token | 1024 token |', '| --- | ---: | ---: |']
  const row = (label, cells) => `| ${label} | ${cells.join(' | ')} |`
  const rate = key => all.map(result => percent(result[key], result.count))
  const stats = trials => percent(trials.filter(trial => trial.passed).length, trials.length)
  const shared = arm => arm.trials.filter(trial => trial.family !== 'T18')
  lines.push(row('寻址截断率', rate('truncated')), row('寻址超时率', rate('timedOut')), row('6 秒内寻址有效响应率', rate('valid')),
    row('满足主动候选寻址条件', rate('open')),
    row('寻址耗时 P50 / P95（含超时）', all.map(result => result.allLatency)),
    row('有效寻址耗时 P50 / P95', all.map(result => result.validLatency)),
    row('严格端到端通过率（全部）', arms.map(arm => stats(arm.trials))),
    row('严格端到端通过率（共享群消息入口）', arms.map(arm => stats(shared(arm)))),
    row('共享入口单用例回放耗时 P50 / P95', arms.map(arm => latency(shared(arm).map(trial => trial.actual?.elapsedMs)))),
    row('后台交接通过数', arms.map(arm => percent(arm.handoff.filter(item => item.passed).length, arm.handoff.length))),
    '', '回放耗时为真实时钟，从用例开始到记录宿主结果。第 9 秒、第 10 秒由独立业务时钟推进。', '',
    '## 分轮寻址与端到端结果', '', '| 轮次 | 指标 | 512 token | 1024 token |', '| --- | --- | ---: | ---: |')
  for (const round of rounds) {
    const address = arms.map(arm => addressMetrics(arm.trials.filter(trial => trial.round === round), arm.tokens))
    lines.push(row(`${round} | 寻址截断`, address.map(item => percent(item.truncated, item.count))),
      row(`${round} | 6 秒内寻址有效响应`, address.map(item => percent(item.valid, item.count))),
      row(`${round} | 共享入口严格端到端`, arms.map(arm => stats(shared(arm).filter(trial => trial.round === round)))))
  }
  lines.push('', '## 分组严格端到端通过率', '', '| 类别 | 512 token | 1024 token |', '| --- | ---: | ---: |',
    ...Object.keys(groups).map(family => row(family, arms.map(arm => stats(arm.trials.filter(trial => trial.family === family))))),
    '', '[512 逐条报告](512/report.md) · [1024 逐条报告](1024/report.md)')
  writeFileSync(join(dir, 'comparison.md'), `${lines.join('\n')}\n`)
  console.log(lines.slice(6, lines.indexOf('', 8)).join('\n'))
  console.log(join(dir, 'comparison.md'))
}

function reportRun(dir, compare) {
  if (!compare) return writeReport(dir)
  for (const tokens of [512, 1024]) writeReport(join(dir, String(tokens)))
  writeAddressComparison(dir)
}

const { values } = parseArgs({ options: { report: { type: 'string' }, 'compare-address-tokens': { type: 'boolean' } } })
const compare = values['compare-address-tokens']
if (values.report) reportRun(resolve(values.report), compare)
else {
  mkdirSync('.artifacts', { recursive: true })
  const dir = resolve(mkdtempSync(compare ? '.artifacts/proactive-address-ab.' : '.artifacts/proactive-semantic.'))
  console.log(dir)
  const armDir = addressTokens => addressTokens ? join(dir, String(addressTokens)) : dir
  if (compare) for (const tokens of [512, 1024]) mkdirSync(armDir(tokens))
  const shards = [...Object.keys(groups), 'handoff'].flatMap((family, index) => rounds.flatMap(round => compare
    ? ((index + round) % 2 ? [512, 1024] : [1024, 512]).map(addressTokens => ({ family, round, addressTokens }))
    : [{ family, round }]))
  const began = performance.now(), results = []
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (shards.length) {
      const shard = shards.shift()
      results.push(await runShard(armDir(shard.addressTokens), shard))
    }
  }))
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify({ seconds: (performance.now() - began) / 1000, shards: results }, null, 2)}\n`)
  reportRun(dir, compare)
}
