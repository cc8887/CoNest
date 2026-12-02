import assert from 'node:assert/strict'

// Only the fetched page contains the answer. The search result supplies its URL.
const query = '观测站校准公告 阈值'
const source = 'https://observatory.example/calibration/bulletin-34'
const fact = '37.2 微秒'
export const researchQuestion = '请检索观测站校准公告，核对阈值并引用原文。'
export const expectedResearch = `阈值为 ${fact}。[校准公告](${source})`
export const researchKey = 'offline-synthetic-research-key'
export const researchMember = 4
const researchTask = 6
export const isResearchTask = (member, task) => member === researchMember && task === researchTask

export function researchResponse(operation, body, auth) {
  assert.equal(auth, 'Bearer ' + researchKey, 'The research provider used the wrong credential')
  if (operation === 'search') {
    assert.equal(body.query, query)
    assert.equal(body.need_content, false)
    assert(!('ori_question' in body), 'The search provider disclosed the private prompt')
    assert.deepEqual(Object.keys(body).sort(), ['count', 'need_content', 'query'])
    return { results: [{ title: '校准公告', url: source, snippet: '当前阈值见公告正文。', date: null }] }
  }
  assert.equal(operation, 'fetch')
  assert.deepEqual(body, { url: source })
  return { content: `# 校准公告\n\n本期阈值：${fact}。` }
}

export function researchToolCall(messages, lastText) {
  const last = messages.at(-1)
  if (last?.role !== 'tool') return { name: 'web_search', args: { queries: [query] } }
  const previousCall = messages.at(-2)?.tool_calls?.find(call => call.id === last.tool_call_id)
  if (previousCall?.function.name === 'web_search') {
    assert(!lastText.includes(fact), 'The search snippet gave away the page-only fact')
    const match = lastText.match(/\[校准公告\]\((https:\/\/[^)]+)\)/)
    assert(match, 'Search did not return the source URL')
    return { name: 'web_fetch', args: { url: match[1] } }
  }
  if (previousCall?.function.name === 'web_fetch') {
    const value = lastText.match(/本期阈值：([^。]+)。/)
    const url = lastText.match(/Fetched (https:\/\/\S+) \(HTTP 200\)/)
    assert(value && url, 'Fetch did not return the requested page and its fact')
    return { name: 'orchestrator_report', args: {
      state: 'ready', summary: `MOCK_RESULT_${researchMember}_${researchTask}：阈值为 ${value[1]}。[校准公告](${url[1]})`, human_action: null,
    } }
  }
  assert.equal(previousCall?.function.name, 'orchestrator_report', 'Research received an unexpected tool result')
}
