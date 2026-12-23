/**
 * Dedicated LAN Streamable HTTP MCP bridge for official O5 Harness (`o5-harness-rs`),
 * paired with a strictly loopback-only (`127.0.0.1`) live review console for staged candidates.
 *
 * Reuses the paired CoNest camera store (`demo.sqlite`) and device Bearer token without
 * interfering with the existing CoNest standalone WSS gateway (`18766`). Binds LAN MCP
 * strictly to the configured private LAN IPv4 address (never wildcard `0.0.0.0`).
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../src/app/store.ts'
import { DeviceRegistry } from '../src/app/devices/registry.ts'
import { HarnessMcpBridge } from '../src/app/devices/harness-mcp.ts'

const home = process.env.CONEST_CAM_USB_DIR || join(homedir(), '.config', 'conest', 'pineacam-usb-demo')
const endpointDir = join(home, 'wifi')
const db = join(home, 'demo.sqlite')
const diagnostics = join(endpointDir, 'harness-status.jsonl')

let host = process.env.CONEST_HARNESS_HOST || ''
const port = Number(process.env.CONEST_HARNESS_PORT || 18767)
const uiPort = Number(process.env.CONEST_HARNESS_UI_PORT || 18768)
const uiEnabled = !process.argv.includes('--no-ui') && Number.isInteger(uiPort) && uiPort > 0
const allowHouseholdDevices = process.argv.includes('--allow-household-devices') || process.env.CONEST_HARNESS_HOUSEHOLD === '1'

if (!host && existsSync(join(endpointDir, 'gateway.json'))) {
  const { url } = JSON.parse(readFileSync(join(endpointDir, 'gateway.json'), 'utf8'))
  host = new URL(url).hostname
}

if (!isIPv4(host) || host === '0.0.0.0' || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) {
  console.error('HARNESS_START_FAILED Expected a private LAN IPv4 host')
  process.exit(1)
}
if (!Number.isInteger(port) || port < 1 || port > 65535 || !existsSync(db)) {
  console.error('HARNESS_START_FAILED Check port and paired store')
  process.exit(1)
}

const recentEvents = []
function report(entry) {
  const stamped = { at: new Date().toISOString(), ...entry }
  recentEvents.push(stamped)
  if (recentEvents.length > 30) recentEvents.shift()
  try {
    const size = statSync(diagnostics, { throwIfNoEntry: false })?.size ?? 0
    writeFileSync(diagnostics, JSON.stringify(stamped) + '\n',
      { mode: 0o600, flag: size < 128 * 1024 ? 'a' : 'w' })
  } catch { /* Never interrupt tool calls on log write failure. */ }
}

const attached = () => Object.values(networkInterfaces()).some(list => list?.some(n => n.address === host))

const store = new Store(db)
const registry = new DeviceRegistry(store, { isActiveMember: () => false })
const devices = registry.operatorOverview().devices.filter(d => d.status === 'active' && d.surfaces.includes('pineacam'))
if (devices.length === 0) {
  store.close()
  console.error('HARNESS_START_FAILED Expected at least one active paired pineacam device')
  process.exit(1)
}

const bridge = new HarnessMcpBridge({ store, devices: registry, allowHouseholdDevices, observe: report })

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/lan/mcp') {
    void bridge.handleMcpHttp(req, res)
    return
  }
  if (url.pathname.startsWith('/lan/tools/')) {
    const toolName = url.pathname.slice('/lan/tools/'.length)
    if (/^[A-Za-z0-9._-]{1,64}$/.test(toolName)) {
      void bridge.handleDirectToolHttp(req, res, toolName)
      return
    }
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/lan/info') {
    const payload = JSON.stringify({
      service: 'conest-o5-harness-bridge',
      version: 2,
      serverId: registry.serverId,
      mcpPath: '/lan/mcp',
      householdDevices: allowHouseholdDevices,
      tls: false,
    })
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? '' : payload)
    return
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ error: 'Not Found' }))
})
server.requestTimeout = 15_000
server.headersTimeout = 10_000

const REVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>CoNest O5 · 本机候选复核台</title>
<style>
  :root { color-scheme: dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; background: #0c171c; color: #f2f7f5; }
  main { max-width: 860px; margin: 0 auto; padding: 28px 20px 60px; }
  h1 { margin: 0 0 6px; font-size: 24px; }
  h2 { margin: 26px 0 12px; font-size: 16px; color: #9adbc3; }
  .sub { color: #9cb4ba; font-size: 14px; margin-bottom: 18px; }
  .bar { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 20px; }
  .pill { background: #162b33; border: 1px solid #264854; border-radius: 999px; padding: 6px 12px; font-size: 13px; color: #cde2e6; }
  .card { background: #13252c; border: 1px solid #24434e; border-radius: 14px; padding: 14px 16px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .badge { display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #1e4740; color: #89e8c4; margin-right: 8px; }
  .title { font-size: 17px; font-weight: 600; margin: 6px 0 4px; }
  .preview { color: #c4d7db; font-size: 14px; margin: 4px 0; }
  .meta { color: #87a3aa; font-size: 12px; }
  button { background: #264854; color: #f2f7f5; border: 0; border-radius: 10px; padding: 8px 14px; cursor: pointer; font-size: 13px; white-space: nowrap; }
  button:hover { background: #326070; }
  .empty { background: #112026; border: 1px dashed #24434e; border-radius: 12px; padding: 18px; color: #8ea9b0; font-size: 14px; }
  .log { background: #0f1d22; border: 1px solid #1f3942; border-radius: 12px; padding: 12px 14px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: #a7c4cb; max-height: 240px; overflow: auto; }
  .log div { padding: 2px 0; }
</style>
</head>
<body>
<main>
  <h1>CoNest O5 · 本机候选复核台</h1>
  <div class="sub">仅监听本机回环 127.0.0.1，实时显示松果 CAM（CoNest O5）通过 MCP 暂存的待确认候选条目。</div>
  <div class="bar" id="status-bar"></div>
  <h2>待确认候选条目（每 1.5 秒自动刷新）</h2>
  <div id="drafts"></div>
  <h2>最近 MCP 调用事件</h2>
  <div class="log" id="events"></div>
</main>
<script>
const LABELS = { restock: '补货清单', prep_note: '备餐记录', reminder: '个人提醒', task: '个人任务' };
async function dismissDraft(deviceId, draftId, revision) {
  await fetch('/api/drafts/' + encodeURIComponent(deviceId) + '/dismiss', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-conest-review': '1' },
    body: JSON.stringify({ draftId, revision }),
  });
  await refresh();
}
async function refresh() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    const bar = document.getElementById('status-bar');
    bar.replaceChildren();
    for (const txt of [
      'MCP 入口：' + data.mcpEndpoint,
      '设备：' + data.devices.map(d => d.displayName).join('、'),
      '家庭设备工具：' + (data.allowHouseholdDevices ? '已开启' : '已关闭（安全默认）'),
    ]) {
      const span = document.createElement('span');
      span.className = 'pill';
      span.textContent = txt;
      bar.appendChild(span);
    }
    const box = document.getElementById('drafts');
    box.replaceChildren();
    if (!data.drafts.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无待确认候选。对松果 CAM（CoNest O5）说“帮我把这包紫薯燕麦糊 7534 记到补货清单”或“帮我暂存一个任务…”即可在此实时看到。';
      box.appendChild(empty);
    } else {
      for (const d of data.drafts) {
        const card = document.createElement('div');
        card.className = 'card';
        const left = document.createElement('div');
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = (LABELS[d.category] || d.category) + ' · 第 ' + d.revision + ' 版';
        left.appendChild(badge);
        const title = document.createElement('div');
        title.className = 'title';
        title.textContent = d.itemName + (d.itemCode ? ' · 编号 ' + d.itemCode : '');
        left.appendChild(title);
        const preview = document.createElement('div');
        preview.className = 'preview';
        preview.textContent = d.previewText;
        left.appendChild(preview);
        const meta = document.createElement('div');
        meta.className = 'meta';
        const rem = Math.max(0, Math.round((d.expiresAt - Date.now()) / 1000));
        meta.textContent = d.deviceName + ' · 更新于 ' + new Date(d.updatedAt).toLocaleTimeString('zh-CN') + ' · 剩余 ' + Math.floor(rem / 60) + '分' + (rem % 60) + '秒';
        left.appendChild(meta);
        const btn = document.createElement('button');
        btn.textContent = '已核对 / 移除';
        btn.onclick = () => void dismissDraft(d.deviceId, d.draftId, d.revision);
        card.appendChild(left);
        card.appendChild(btn);
        box.appendChild(card);
      }
    }
    const evBox = document.getElementById('events');
    evBox.replaceChildren();
    for (const e of [...data.events].reverse()) {
      const row = document.createElement('div');
      row.textContent = new Date(e.at).toLocaleTimeString('zh-CN') + '  ' + e.event + (e.tool ? '  tool=' + e.tool : '') + (e.ok === false ? '  [FAILED]' : '');
      evBox.appendChild(row);
    }
  } catch {}
}
void refresh();
setInterval(() => void refresh(), 1500);
</script>
</body>
</html>`

let uiServer
if (uiEnabled) {
  const expectedHost = `127.0.0.1:${uiPort}`
  uiServer = createServer(async (req, res) => {
    if (req.headers.host !== expectedHost) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: 'Loopback Host mismatch' }))
      return
    }
    const url = new URL(req.url ?? '/', `http://${expectedHost}`)
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      })
      res.end(REVIEW_HTML)
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({
        mcpEndpoint: `http://${host}:${port}/lan/mcp`,
        allowHouseholdDevices,
        devices: devices.map(d => ({ id: d.id, displayName: d.displayName, accessScope: d.accessScope })),
        drafts: bridge.listAllDrafts(),
        events: recentEvents,
      }))
      return
    }
    const m = /^\/api\/drafts\/([A-Za-z0-9_-]{1,80})\/dismiss$/.exec(url.pathname)
    if (req.method === 'POST' && m) {
      if (req.headers['x-conest-review'] !== '1') {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'Missing review header' }))
        return
      }
      const chunks = []
      let total = 0
      for await (const c of req) {
        total += Buffer.byteLength(c)
        if (total > 4096) { res.writeHead(413); res.end(); return }
        chunks.push(Buffer.from(c))
      }
      let payload = {}
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { res.writeHead(400); res.end(); return }
      const ok = bridge.dismissDraftAsOperator(m[1], payload)
      res.writeHead(ok ? 200 : 409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Not Found' }))
  })
  uiServer.requestTimeout = 15_000
  uiServer.headersTimeout = 10_000
}

const stop = async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(() => resolve()))
  if (uiServer) {
    uiServer.closeAllConnections()
    await new Promise(resolve => uiServer.close(() => resolve()))
  }
  store.close()
  process.exit(0)
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

if (!attached()) {
  report({ event: 'HARNESS_WAITING' })
  console.log(`HARNESS_WAITING ${host}:${port} PID ${process.pid}`)
  do { await delay(1500) } while (!attached())
}

await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(port, host, () => resolve())
})
if (uiServer) {
  await new Promise((resolve, reject) => {
    uiServer.once('error', reject)
    uiServer.listen(uiPort, '127.0.0.1', () => resolve())
  })
}
report({ event: 'HARNESS_READY' })
console.log(`HARNESS_READY http://${host}:${port}/lan/mcp${uiServer ? ` UI http://127.0.0.1:${uiPort}/` : ''} PID ${process.pid} · Ctrl+C to stop`)
