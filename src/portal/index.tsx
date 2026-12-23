/** Standalone operator and personal-tenant webpages; no DSH management code or credentials enter the tenant bundle. */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { OperatorDevicesView, PersonalSpace, PersonalTask, PersonalView, RegistrationView } from '../app/portal-types.ts'
import type { LanDeviceView } from '../app/devices/types.ts'
import type { HarnessDraftView } from '../app/devices/harness-mcp.ts'
import type { DeviceEventMemberSummary } from '../app/devices/event-ingress.ts'
import type { PerformanceMetric, PerformanceView, PerformanceWindow } from '../app/performance-types.ts'
import type { VoiceGuests } from '../app/voice-guests.ts'
import css from './portal.css?raw'

const style = document.createElement('style'); style.textContent = css; document.head.append(style)
const boot = JSON.parse(document.getElementById('portal-boot')!.textContent!) as { mode: 'admin' | 'tenant' | 'guest'; id?: string }
const ADMIN = '/orchestrator/registration/api/members'
const PERFORMANCE = '/orchestrator/registration/performance'
const DEVICES = '/orchestrator/registration/devices'
const phaseNames: Record<string, string> = { creating: '正在生成二维码', waiting: '等待微信扫码', scanned: '已扫码，请在微信中确认',
  needs_pin: '微信需要验证 PIN', saving: '正在关联个人空间', bound: '微信已绑定', expired: '二维码已过期', failed: '绑定未完成', cancelled: '绑定已取消' }
const stages: Record<string, string> = { claiming: '等待群成员认领', queued: '排队中', working: '执行中', person: '等待确认', idle: '等待继续', ended: '已结束' }
/** Browser-visible failure carrying only a safe message and HTTP status. */
class ApiFailure extends Error { constructor(readonly status: number, message: string) { super(message) } }
async function request<T>(path: string, method = 'GET', body?: unknown, admin = false): Promise<T> {
  const response = await fetch(path, { method, credentials: 'same-origin', headers: { [admin ? 'x-orchestrator-request' : 'x-conest-request']: '1',
    ...body === undefined ? {} : { 'content-type': 'application/json' } }, ...body === undefined ? {} : { body: JSON.stringify(body) } })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new ApiFailure(response.status, result.error || '暂时无法连接，请稍后重试')
  return result as T
}
function useData<T>(load: () => Promise<T>, enabled = true, interval = 1500) {
  const [data, setData] = useState<T>(), [error, setError] = useState<Error>()
  const requestId = useRef(0)
  const reload = useCallback(async () => {
    const id = ++requestId.current
    try { const value = await load(); if (id === requestId.current) { setData(value); setError(undefined) } }
    catch (error) { if (id === requestId.current) setError(error as Error) }
  }, [load])
  useEffect(() => {
    if (!enabled) return
    void reload()
    const timer = setInterval(() => { if (!document.hidden) void reload() }, interval)
    return () => { clearInterval(timer); requestId.current++ }
  }, [reload, enabled, interval])
  return { data, error, reload }
}
function Brand() { return <div className="brand"><span className="brand-mark" aria-hidden>◉</span><span>CoNest<small>共栖 · 私有智能空间</small></span></div> }
function Notice({ text }: { text?: string }) { return text ? <div className="notice" role="status">{text}</div> : null }
function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current!.showModal() }, [])
  return <dialog ref={ref} className="modal" aria-label={title} onCancel={event => { event.preventDefault(); close() }}
    onClick={event => { if (event.target === event.currentTarget) { const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close() } }}>{children}</dialog>
}
function Status({ member }: { member: PersonalSpace }) {
  return <span className={`status ${member.status === 'disabled' ? 'muted' : member.bound ? 'success' : 'pending'}`}>
    <i />{member.status === 'disabled' ? '已停用' : member.bound ? '微信已绑定' : phaseNames[member.binding?.phase ?? ''] ?? '等待绑定'}</span>
}
function Binding({ member, admin, perform }: { member: PersonalSpace; admin: boolean; perform: (action: string, body?: unknown) => Promise<void> }) {
  const [pin, setPin] = useState(''), [busy, setBusy] = useState(false)
  const binding = member.binding, phase = binding?.phase
  async function run(action: string, body?: unknown) { setBusy(true); try { await perform(action, body) } finally { setBusy(false) } }
  const pinSubmit = (event: FormEvent) => { event.preventDefault(); void run('pin', { attempt: binding!.id, pin }).then(() => setPin('')) }
  return <section className="binding-card">
    <div className="section-heading"><div><span className="eyebrow">WECHAT CONNECTION</span><h2>连接微信</h2></div><Status member={member} /></div>
    {member.status === 'disabled' ? <div className="empty">此个人空间已停用。</div> : member.bound && (!binding || binding.phase === 'bound')
      ? <div className="connected"><span className="connected-icon">✓</span><h3>微信与个人空间已关联</h3><p>可以在机器人私聊中发送任务，结果会回到你的微信。</p>
        {admin && <button className="secondary" disabled={busy} onClick={() => void run('binding')}>重新授权微信</button>}</div>
      : <div className="binding-content"><div className="qr-box">{binding?.qr ? <img src={binding.qr} alt={`${member.displayName}的微信绑定二维码`} />
        : <div className="qr-placeholder" role="status"><span>▦</span>{phaseNames[phase ?? ''] ?? '等待生成二维码'}</div>}</div>
        <div className="binding-instructions"><h3>{phaseNames[phase ?? ''] ?? '扫码连接你的微信'}</h3>
          <p>请使用本人微信扫码，并在微信中确认授权。完成后会自动关联当前个人空间，无需导出文件。</p>
          {binding?.error && <p className="error" role="alert">{binding.error}</p>}
          {phase === 'needs_pin' && <form onSubmit={pinSubmit} className="pin-form"><label htmlFor={`pin-${member.id}`}>微信显示的 PIN</label>
            <input id={`pin-${member.id}`} inputMode="numeric" autoComplete="off" pattern="[0-9]{4,16}" required maxLength={16} value={pin} onChange={event => setPin(event.target.value)} />
            <button disabled={busy}>验证并继续</button></form>}
          {(!binding || ['failed', 'expired', 'cancelled'].includes(phase!)) && <button disabled={busy} onClick={() => void run('binding')}>生成新的二维码</button>}
          {binding && !['bound', 'failed', 'expired', 'cancelled'].includes(phase!) && <p className="hint">此二维码仅用于当前成员，过期后可重新生成。</p>}
        </div></div>}
  </section>
}
function FeishuConnection({ base }: { base: string }) {
  const path = `${base}/feishu-binding`
  const load = useCallback(() => request<{ status: 'unavailable' | 'unbound' | 'waiting' | 'confirm' | 'bound' }>(path), [path])
  const { data, reload } = useData(load)
  const [command, setCommand] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  async function perform(action: 'start' | 'confirm' | 'revoke') {
    setBusy(true); setError('')
    try {
      if (action === 'start') setCommand((await request<{ command: string }>(path, 'POST')).command)
      else { await request(action === 'confirm' ? `${path}/confirm` : path, action === 'revoke' ? 'DELETE' : 'POST'); setCommand('') }
      await reload()
    } catch (error) { setError((error as Error).message) } finally { setBusy(false) }
  }
  if (!data || data.status === 'unavailable') return null
  return <section className="task-section"><div className="section-heading"><h2>连接飞书</h2><span className="hint">{data.status === 'bound' ? '已绑定' : '未绑定'}</span></div>
    <Notice text={error} />
    {data.status === 'bound' ? <><p>管理员启用群定时任务后，可在指定飞书群 @ 机器人创建。结果只出现在你的个人空间。</p>
      <button className="secondary" disabled={busy} onClick={() => void perform('revoke')}>解除飞书绑定</button></>
      : data.status === 'confirm' ? <><p>已收到来自飞书私聊的指令。若是你本人发送的，请确认绑定。</p>
        <button disabled={busy} onClick={() => void perform('confirm')}>确认绑定</button></>
        : <><p>生成配对指令，在五分钟内完整发送给 CoNest 飞书机器人的私聊，不要发送到群里。</p>
          {data.status === 'waiting' && command && <textarea aria-label="飞书配对指令" readOnly value={command} rows={2} />}
          <button disabled={busy} onClick={() => void perform('start')}>{data.status === 'waiting' ? '重新生成配对指令' : '生成配对指令'}</button></>}
  </section>
}
function LanDeviceConnection({ base }: { base: string }) {
  const path = `${base}/devices`
  const load = useCallback(() => request<{ devices: LanDeviceView[] }>(path), [path])
  const { data, reload } = useData(load, true, 3000)
  const [code, setCode] = useState(''), [label, setLabel] = useState(''), [busy, setBusy] = useState(false), [msg, setMsg] = useState('')
  async function pair(event: FormEvent) {
    event.preventDefault(); setBusy(true); setMsg('')
    try {
      await request(`${path}/pair`, 'POST', { code, ...(label.trim() ? { displayName: label.trim() } : {}) })
      setCode(''); setLabel(''); setMsg('局域网终端已绑定到你的个人空间。'); await reload()
    } catch (err) { setMsg((err as Error).message) } finally { setBusy(false) }
  }
  async function act(deviceId: string, kind: 'approve' | 'remove') {
    setBusy(true); setMsg('')
    try {
      if (kind === 'approve') await request(`${path}/${deviceId}/approve-tools`, 'POST')
      else await request(`${path}/${deviceId}`, 'DELETE')
      await reload()
    } catch (err) { setMsg((err as Error).message) } finally { setBusy(false) }
  }
  const devices = data?.devices ?? []
  return <section className="task-section">
    <div className="section-heading"><h2>局域网终端与智能设备</h2><span className="hint">{devices.length} 台可用</span></div>
    <p>打开同一局域网内的 CoNest 语音终端后，输入屏幕显示的 6 位配对码即可绑定为你的专属语音入口与可控终端。</p>
    <Notice text={msg} />
    <form className="create-form" onSubmit={event => void pair(event)}>
      <div className="inline-form">
        <input aria-label="6位设备配对码" placeholder="6 位配对码（如 482915）" inputMode="numeric" pattern="[0-9\s]{6,8}" required maxLength={8} value={code} onChange={event => setCode(event.target.value)} />
        <input aria-label="设备名称（可选）" placeholder="备注名称（如 书房语音屏）" maxLength={80} value={label} onChange={event => setLabel(event.target.value)} />
        <button disabled={busy}>{busy ? '绑定中…' : '绑定终端'}</button>
      </div>
    </form>
    {devices.map(dev => <article className="task-row" key={dev.id}>
      <div className="task-main">
        <span className={`task-stage ${dev.online ? 'stage-working' : 'stage-idle'}`}>
          {dev.online ? '在线' : '离线'} · {dev.accessScope === 'private' ? '个人专属' : '家庭共享'}
        </span>
        <h3>{dev.displayName}</h3>
        <p>
          {dev.surfaces.includes('voice') ? '语音交互入口 · ' : ''}
          {dev.approvedTools.length ? `可调用工具（${dev.approvedTools.map(item => item.name).join('、')}）` : '暂无已启用工具'}
        </p>
        {dev.pendingToolsCount > 0 && <p className="hint">设备上报了 {dev.pendingToolsCount} 项工具变更，确认后才对智能体开放。</p>}
      </div>
      <div className="button-row">
        {dev.pendingToolsCount > 0 && dev.accessScope === 'private' && <button disabled={busy} onClick={() => void act(dev.id, 'approve')}>批准工具变更</button>}
        {dev.accessScope === 'private' && <button className="secondary" disabled={busy} onClick={() => void act(dev.id, 'remove')}>解除绑定</button>}
      </div>
    </article>)}
  </section>
}
function AdminLayout({ page, children }: { page: 'members' | 'performance' | 'devices'; children: ReactNode }) {
  return <div className="shell"><aside className="sidebar"><Brand /><div className="nav-label">平台管理</div>
    <nav aria-label="平台管理">
      <a className={`nav-item console-link ${page === 'members' ? 'active' : ''}`} href="/" aria-current={page === 'members' ? 'page' : undefined}>◇　成员与微信</a>
      <a className={`nav-item console-link ${page === 'devices' ? 'active' : ''}`} href={DEVICES} aria-current={page === 'devices' ? 'page' : undefined}>◈　局域网设备</a>
      <a className={`nav-item console-link ${page === 'performance' ? 'active' : ''}`} href={PERFORMANCE} aria-current={page === 'performance' ? 'page' : undefined}>性能</a>
      <a className="nav-item console-link" href="/index.html" target="_blank" rel="noopener noreferrer">⚙　高级控制台 ↗</a>
    </nav>
    <div className="sidebar-note">每位成员一个独立空间<br />身份、工单与结果分别保存</div></aside>
    <main className="main">{children}</main></div>
}

const metricNames: Record<PerformanceMetric, string> = {
  wechat_answer: '微信问答响应', foreground_queue: '前台排队', worker_queue: '工单排队',
  model_call: '模型调用', model_retry: '模型重试', first_token: '首 token', reasoning: '推理输出',
  wechat_delivery: '微信投递', wechat_send: '微信发送尝试',
  voice_address: '语音寻址', voice_first_audio: '语音首包', voice_receipt: '语音请求收件', voice_acceptance: '语音工单受理',
}
const time = (ms: number | null | undefined) => ms == null ? '—' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`

function PerformancePage() {
  const [window, setWindow] = useState<PerformanceWindow>('24h')
  const load = useCallback(() => request<PerformanceView>(`/orchestrator/registration/api/performance?window=${window}`, 'GET', undefined, true), [window])
  const { data, error, reload } = useData(load, true, 30_000)
  const groups = data?.window === window ? data.groups : undefined
  return <AdminLayout page="performance">
    <header className="hero">
      <h1>性能</h1><p>按角色和模型查看语音与微信响应、模型调用、排队和投递。</p>
    </header>
    <div className="performance-controls">
      <div role="group" aria-label="统计时段">
        <button aria-pressed={window === '24h'} className={window === '24h' ? '' : 'secondary'} onClick={() => setWindow('24h')}>过去 24 小时</button>
        <button aria-pressed={window === '7d'} className={window === '7d' ? '' : 'secondary'} onClick={() => setWindow('7d')}>过去 7 天</button>
      </div>
      <button className="secondary" onClick={() => void reload()}>刷新</button>
    </div>
    <Notice text={error?.message} />
    {!error && !groups && <p role="status">正在加载指标…</p>}
    {groups?.length === 0 && <div className="task-section empty">该时段暂无性能样本。收到新消息或执行工单后将开始统计。</div>}
    {groups?.map(group => {
      const title = `${group.role === 'foreground' ? '前台会话' : '后台 worker'} · ${group.model === 'unknown' ? '模型未识别' : group.model}`
      return <section className="task-section performance-card" key={`${group.role}:${group.model}`} aria-label={title}>
        <h2>{title}</h2>
        <div className="performance-table" tabIndex={0} role="region" aria-label={`${title}指标表`}>
          <table><thead><tr><th scope="col">指标</th><th scope="col">样本数</th><th scope="col">P50</th><th scope="col">P95</th><th scope="col">失败率</th></tr></thead>
            <tbody>{(Object.keys(metricNames) as PerformanceMetric[]).filter(metric => metric.startsWith('voice_')
              ? group.metrics.some(summary => summary.metric === metric)
              : group.role === 'foreground' ? metric !== 'worker_queue' : metric !== 'wechat_answer' && metric !== 'foreground_queue').map(metric => {
              const summary = group.metrics.find(item => item.metric === metric)
              return <tr key={metric}><th scope="row">{metricNames[metric]}</th><td>{summary?.samples ?? 0}</td>
                <td>{time(summary?.p50Ms)}</td><td>{time(summary?.p95Ms)}</td>
                <td>{summary?.failureRate == null ? '—' : `${(summary.failureRate * 100).toFixed(1)}% (${summary.failures}/${summary.samples})`}</td></tr>
            })}</tbody></table>
        </div>
      </section>
    })}
    <details className="performance-notes">
      <summary>统计口径</summary>
      <ul>
        <li>微信问答响应从 CoNest 收到消息计至微信接口确认首条直接答复。</li>
        <li>首 token 指第一个正文、推理或工具调用片段。推理输出时长是收到首末推理片段的时间差。</li>
        <li>模型调用按 DSH 发起的流计数，同一步重新发起的流计入模型重试。超时、取消、错误和额度用尽计入失败，失败耗时不参与对应指标的分位数。问答失败率按已排入发件箱的直接答复计算。</li>
        <li>前台排队计至消息进入模型步骤。工单排队计至 worker 接手。微信投递包含发件箱等待和重试，发送尝试按每次发送单独统计。</li>
      </ul>
    </details>
  </AdminLayout>
}

function DevicesPage() {
  const api = '/orchestrator/registration/api/devices'
  const load = useCallback(() => request<OperatorDevicesView>(api, 'GET', undefined, true), [])
  const { data, error, reload } = useData(load, true, 3000)
  const [code, setCode] = useState(''), [pairName, setPairName] = useState('')
  const [mcpName, setMcpName] = useState(''), [mcpUrl, setMcpUrl] = useState(''), [mcpToken, setMcpToken] = useState('')
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('')
  async function pairHousehold(event: FormEvent) {
    event.preventDefault(); setBusy(true); setNotice('')
    try {
      await request(`${api}/pair`, 'POST', { code, ...(pairName.trim() ? { displayName: pairName.trim() } : {}), access: { scope: 'household' } }, true)
      setCode(''); setPairName(''); setNotice('公共局域网终端已绑定。'); await reload()
    } catch (err) { setNotice((err as Error).message) } finally { setBusy(false) }
  }
  async function onboardMcp(event: FormEvent) {
    event.preventDefault(); setBusy(true); setNotice('')
    try {
      await request(`${api}/outbound`, 'POST', {
        displayName: mcpName.trim(), url: mcpUrl.trim(),
        ...(mcpToken.trim() ? { bearerToken: mcpToken.trim() } : {}),
        access: { scope: 'household' },
      }, true)
      setMcpName(''); setMcpUrl(''); setMcpToken(''); setNotice('局域网 MCP 智能设备已纳管。'); await reload()
    } catch (err) { setNotice((err as Error).message) } finally { setBusy(false) }
  }
  async function onboardDiscovered(mdnsKey: string, name: string) {
    setBusy(true); setNotice('')
    try {
      await request(`${api}/outbound`, 'POST', { displayName: name, mdnsKey, access: { scope: 'household' } }, true)
      setNotice(`已纳管局域网设备：${name}`); await reload()
    } catch (err) { setNotice((err as Error).message) } finally { setBusy(false) }
  }
  async function deviceAction(id: string, kind: 'approve' | 'toggle' | 'delete', currentStatus?: 'active' | 'disabled') {
    setBusy(true); setNotice('')
    try {
      if (kind === 'approve') await request(`${api}/${id}/approve-tools`, 'POST', undefined, true)
      else if (kind === 'toggle') await request(`${api}/${id}/status`, 'POST', { status: currentStatus === 'active' ? 'disabled' : 'active' }, true)
      else await request(`${api}/${id}`, 'DELETE', undefined, true)
      await reload()
    } catch (err) { setNotice((err as Error).message) } finally { setBusy(false) }
  }
  async function toggleSource(path: string, value: Record<string, boolean>) {
    setBusy(true); setNotice('')
    try { await request(`${api}/${path}`, 'POST', value, true) }
    catch (error) { setNotice((error as Error).message) }
    finally { await reload(); setBusy(false) }
  }
  return <AdminLayout page="devices">
    <header className="hero">
      <span className="eyebrow">LAN DISCOVERY &amp; MCP TOOLS</span>
      <h1>局域网设备与智能家居</h1>
      <p>统一管理 mDNS 自动发现的语音终端与家庭 MCP 智能设备。{data?.lanUrl ? `局域网接入端点：${data.lanUrl}` : ''}</p>
    </header>
    <Notice text={notice || error?.message} />
    {data && <section className="task-section">
      <h2>设备与现场语音</h2>
      <div className="button-row">
        {data.lanEnabled !== undefined && <button className="secondary" disabled={busy} onClick={() => void toggleSource('gateway', { enabled: !data.lanEnabled })}>
          {data.lanEnabled && data.lanUrl ? '关闭局域网网关' : '开启局域网网关'}</button>}
        {data.voice && <><button className="secondary" disabled={busy} onClick={() => void toggleSource('voice', { enabled: !data.voice!.enabled })}>
          {data.voice.enabled ? '关闭语音' : '开启语音'}</button>
          <label><input type="checkbox" disabled={busy} checked={data.voice.guests} onChange={event => void toggleSource('voice', { guests: event.target.checked })} />访客对话</label>
          <label><input type="checkbox" disabled={busy} checked={data.voice.groupWork} onChange={event => void toggleSource('voice', { groupWork: event.target.checked })} />现场群聊发单</label></>}
      </div>
      {data.voice?.status && <p className="hint">{data.voice.status}</p>}
    </section>}
    <section className="task-section">
      <div className="section-heading"><h2>mDNS 自动发现设备</h2><span className="hint">{data?.discovered.length ?? 0} 台在线广播</span></div>
      {!data?.discovered.length && <div className="empty">当前局域网内暂未扫到未纳管的 `_mcp._tcp` / `_home-assistant._tcp` 广播设备。</div>}
      {data?.discovered.map(peer => <article className="task-row" key={peer.key}>
        <div className="task-main">
          <h3>{peer.name} <small>({peer.type})</small></h3>
          <p>{(peer.addresses[0] || peer.host)}:{peer.port}{peer.txt.path ?? ''}</p>
        </div>
        {peer.onboardedDeviceId ? <span className="hint">已纳管</span>
          : <button disabled={busy} onClick={() => void onboardDiscovered(peer.key, peer.name)}>纳管为家庭设备</button>}
      </article>)}
    </section>
    <section className="task-section">
      <div className="section-heading"><h2>配对公共终端 / 接入外部 MCP 家电</h2></div>
      <form className="create-form" onSubmit={event => void pairHousehold(event)}>
        <label>通过 6 位配对码认领家庭公共终端</label>
        <div className="inline-form">
          <input placeholder="6 位配对码" inputMode="numeric" required maxLength={8} value={code} onChange={event => setCode(event.target.value)} />
          <input placeholder="设备名称（如 客厅 7 寸屏）" maxLength={80} value={pairName} onChange={event => setPairName(event.target.value)} />
          <button disabled={busy}>绑定公共终端</button>
        </div>
      </form>
      <form className="create-form" onSubmit={event => void onboardMcp(event)}>
        <label>通过 HTTP MCP 地址接入智能家居网关（如 Home Assistant MCP Server）</label>
        <div className="inline-form">
          <input placeholder="设备名称（如 全屋家电中枢）" required maxLength={80} value={mcpName} onChange={event => setMcpName(event.target.value)} />
          <input placeholder="http://192.168.1.x:8123/mcp_server/http" required maxLength={500} value={mcpUrl} onChange={event => setMcpUrl(event.target.value)} />
          <input type="password" placeholder="Bearer Token（可选）" maxLength={500} value={mcpToken} onChange={event => setMcpToken(event.target.value)} />
          <button disabled={busy}>纳管 MCP 设备</button>
        </div>
      </form>
    </section>
    <section className="task-section">
      <div className="section-heading"><h2>已注册设备目录</h2><span className="hint">{data?.devices.length ?? 0} 台</span></div>
      {!data?.devices.length && <div className="empty">尚未绑定任何局域网终端或智能家电。</div>}
      {data?.devices.map(dev => <article className="task-row" key={dev.id}>
        <div className="task-main">
          <span className={`task-stage ${dev.status === 'disabled' ? 'stage-ended' : dev.online ? 'stage-working' : 'stage-idle'}`}>
            {dev.status === 'disabled' ? '已停用' : dev.online ? '在线' : '离线'} · {dev.accessScope === 'private' ? `个人（${dev.ownerMemberId ?? ''}）` : '家庭共享'}
          </span>
          <h3>{dev.displayName}</h3>
          <p>{dev.surfaces.includes('voice') ? '语音终端 · ' : ''}{dev.approvedTools.length ? `已授权工具：${dev.approvedTools.map(t => t.name).join('、')}` : '无 MCP 工具'}</p>
          {dev.pendingToolsCount > 0 && <p className="hint">有 {dev.pendingToolsCount} 项待审批的新增或变更工具。</p>}
        </div>
        <div className="button-row">
          {dev.surfaces.includes('voice') && data.voice && <button className="secondary" disabled={busy || dev.status !== 'active'}
            onClick={() => void toggleSource(`${dev.id}/room-voice`, { enabled: !data.voice!.devices.includes(dev.id) })}>
            {data.voice.devices.includes(dev.id) ? '退出现场多人语音' : '用于现场多人语音'}</button>}
          {dev.pendingToolsCount > 0 && <button disabled={busy} onClick={() => void deviceAction(dev.id, 'approve')}>批准工具变更</button>}
          <button className="secondary" disabled={busy} onClick={() => void deviceAction(dev.id, 'toggle', dev.status)}>{dev.status === 'active' ? '停用' : '启用'}</button>
          <button className="text-button danger" disabled={busy} onClick={() => void deviceAction(dev.id, 'delete')}>移除</button>
        </div>
      </article>)}
    </section>
  </AdminLayout>
}

function Admin() {
  const load = useCallback(() => request<RegistrationView>(ADMIN, 'GET', undefined, true), [])
  const { data, error, reload } = useData(load)
  const [selected, select] = useState<string>(), [name, setName] = useState(''), [creating, setCreating] = useState(false)
  const [invite, setInvite] = useState<{ id: string; url: string }>(), [notice, setNotice] = useState<string>(), [filter, setFilter] = useState('')
  const members = data?.members ?? [], member = members.find(item => item.id === selected) ?? members[0]
  async function create(event: FormEvent) {
    event.preventDefault(); setCreating(true); setNotice(undefined)
    try { const result = await request<{ member: PersonalSpace; inviteUrl?: string }>(ADMIN, 'POST', { displayName: name }, true)
      select(result.member.id); setInvite(result.inviteUrl ? { id: result.member.id, url: result.inviteUrl } : undefined); setName(''); await reload()
      setNotice('个人空间已创建，请让对应成员完成微信扫码。')
    } catch (error) { setNotice((error as Error).message) } finally { setCreating(false) }
  }
  async function perform(action: string, body?: unknown) {
    if (!member) return
    try { const result = await request<{ inviteUrl?: string }>(`${ADMIN}/${member.id}/${action}`, 'POST', body, true)
      if (result.inviteUrl) setInvite({ id: member.id, url: result.inviteUrl }); await reload()
    } catch (error) { setNotice((error as Error).message) }
  }
  async function copy() {
    if (!invite) return
    try { await navigator.clipboard.writeText(invite.url); setNotice('个人访问链接已复制，请私下交给对应成员。') }
    catch { setNotice('请选中下方链接手动复制。') }
  }
  return <AdminLayout page="members">
    <div className="topline"><span>管理工作台 / 成员</span><span className="pill">管理员</span></div>
    <header className="hero"><span className="eyebrow">A SPACE FOR EVERYONE</span><h1>让每位成员拥有自己的空间</h1><p>创建成员，扫码连接微信。个人任务和结果只对本人可见。</p></header>
    <Notice text={notice || error?.message} />
    {error instanceof ApiFailure && error.status === 401 && <p><a href="/">先登录 DSH 管理端</a></p>}
    <div className="admin-grid"><section className="directory"><div className="section-heading"><h2>成员 <span className="count">{members.length}</span></h2></div>
      <form className="create-form" onSubmit={create}><label htmlFor="member-name">创建新成员</label><div className="inline-form"><input id="member-name" placeholder="输入成员名称" maxLength={100} required value={name} onChange={event => setName(event.target.value)} />
        <button disabled={creating}>{creating ? '创建中…' : '创建'}</button></div></form>
      {members.length > 5 && <input aria-label="搜索成员" placeholder="搜索成员" value={filter} onChange={event => setFilter(event.target.value)} />}
      <div className="member-list">{members.filter(item => item.displayName.includes(filter)).map(item => <button className={`member-row ${member?.id === item.id ? 'selected' : ''}`} key={item.id} onClick={() => { select(item.id); setNotice(undefined) }}>
        <span className="avatar">{item.displayName.slice(0, 1)}</span><span className="member-label"><strong>{item.displayName}</strong><Status member={item} /></span><span>›</span></button>)}</div>
      {!members.length && <div className="empty">创建第一位成员后，<br />这里将显示其微信绑定进度。</div>}</section>
      <div className="workspace">{member ? <><div className="member-heading"><div><h2>{member.displayName}的个人空间</h2><p>仅属于这位成员的微信连接与任务入口</p></div>
        <button className="text-button" onClick={() => void perform('status', { status: member.status === 'active' ? 'disabled' : 'active' })}>{member.status === 'active' ? '停用成员' : '启用成员'}</button></div>
        <Binding key={member.id} member={member} admin perform={perform} />
        <section className="access-card"><span className="eyebrow">PERSONAL ACCESS</span><h2>交付个人入口</h2><p>二维码负责连接微信；个人访问链接用于登录网页、查看和处理自己的任务。</p>
          {invite?.id === member.id ? <><label htmlFor="invite-url">一次性个人访问链接</label><textarea id="invite-url" readOnly value={invite.url} rows={3} />
            <div className="button-row"><button onClick={() => void copy()}>复制个人访问链接</button><a className="secondary link-button" href={invite.url} target="_blank" rel="noopener noreferrer">打开个人空间 ↗</a></div>
            <p className="hint">链接一天内有效且只能使用一次。请只交给对应成员。</p></>
            : <button className="secondary" disabled={member.status === 'disabled' || !data?.portalOrigin} onClick={() => void perform('invite')}>生成个人访问链接</button>}
        </section></> : <section className="welcome"><span>✦</span><h2>从一位成员开始</h2><p>创建后会自动生成微信二维码和个人入口。</p></section>}</div></div>
    <footer>CoNest · 每个人都有自己的空间</footer></AdminLayout>
}
const harnessCategories: Record<HarnessDraftView['category'], string> = {
  restock: '补货清单',
  prep_note: '备餐记录',
  reminder: '个人提醒',
  task: '个人任务',
}

function DeviceEventsSection({ base }: { base: string }) {
  const load = useCallback(() => request<DeviceEventMemberSummary>(`${base}/events`), [base])
  const { data } = useData(load, true, 3000)
  if (!data || !data.events.length) return null
  const typeSummary = Object.entries(data.todayByType).map(([type, count]) => `${type} ${count}次`).join(' · ')
  return <section className="task-section">
    <div className="section-heading">
      <h2>设备感知记录与诊断汇总</h2>
      <span className="hint">{data.todayDate} · 今日 {data.todayCount} 条{typeSummary ? `（${typeSummary}）` : ''}</span>
    </div>
    {data.events.map(ev => <article className="task-row" key={ev.eventId}>
      <div className="task-main">
        <span className={`task-stage ${ev.ticketStage === 'completed' ? 'stage-ended' : 'stage-working'}`}>
          {ev.title} · {ev.category}{ev.ticketStage === 'completed' ? ' · 已汇总' : ' · 诊断中'}
        </span>
        <h3>{ev.localTime} · {ev.summary}</h3>
        <p>{ev.diagnosisSummary || (ev.uncertaintyNote ? `视觉提示：${ev.uncertaintyNote}` : 'CoNest 正在生成诊断汇总…')}</p>
        <time>{ev.deviceName} · 置信度：{ev.confidence === 'high' ? '高' : ev.confidence === 'medium' ? '中' : '低'}</time>
      </div>
    </article>)}
  </section>
}

function HarnessDraftsSection({ base, onConfirmed, onNotice }: { base: string; onConfirmed: () => Promise<void>; onNotice: (text: string) => void }) {
  const load = useCallback(() => request<{ drafts: HarnessDraftView[] }>(`${base}/harness/drafts`), [base])
  const { data, reload } = useData(load, true, 1500)
  const [busyId, setBusyId] = useState<string>()
  const drafts = data?.drafts ?? []
  if (!drafts.length) return null
  async function act(draft: HarnessDraftView, kind: 'confirm' | 'dismiss') {
    setBusyId(draft.draftId)
    try {
      await request(`${base}/harness/drafts/${draft.deviceId}/${kind}`, 'POST', { draftId: draft.draftId, revision: draft.revision })
      onNotice(kind === 'confirm' ? `已确认「${draft.itemName}」并提交为个人任务。` : `已忽略候选「${draft.itemName}」。`)
      await Promise.all([reload(), onConfirmed()])
    } catch (error) {
      onNotice((error as Error).message)
    } finally {
      setBusyId(undefined)
    }
  }
  return <section className="task-section">
    <div className="section-heading"><h2>来自松果 CAM 的待确认候选</h2><span className="hint">{drafts.length} 条待你本人确认</span></div>
    {drafts.map(draft => <article className="task-row" key={draft.draftId}>
      <div className="task-main">
        <span className="task-stage stage-queued">{harnessCategories[draft.category]} · 第 {draft.revision} 版</span>
        <h3>{draft.itemName}{draft.itemCode ? ` · 编号 ${draft.itemCode}` : ''}</h3>
        <p>{draft.previewText}</p>
        <time>{draft.deviceName} · {new Date(draft.updatedAt).toLocaleTimeString('zh-CN')}</time>
      </div>
      <div className="button-row">
        <button disabled={busyId === draft.draftId} onClick={() => void act(draft, 'confirm')}>确认提交</button>
        <button className="secondary" disabled={busyId === draft.draftId} onClick={() => void act(draft, 'dismiss')}>忽略</button>
      </div>
    </article>)}
  </section>
}

function Tenant() {
  const id = boot.id!, base = `/t/${id}/api`
  const [ready, setReady] = useState(false), [loginError, setLoginError] = useState<string>(), [notice, setNotice] = useState<string>()
  const [tab, setTab] = useState<'tasks' | 'wechat'>('tasks'), [offset, setOffset] = useState(0), [text, setText] = useState(''), [busy, setBusy] = useState(false)
  const [selectedTask, setOpened] = useState<PersonalTask>(), [answer, setAnswer] = useState('')
  useEffect(() => {
    const invite = new URLSearchParams(location.hash.slice(1)).get('invite'); history.replaceState(null, '', location.pathname)
    void (async () => { try {
      if (invite) await request(`${base}/exchange`, 'POST', { invite })
      await request(`${base}/state`); setReady(true)
    } catch (error) { setLoginError((error as Error).message) } })()
  }, [base])
  const load = useCallback(() => request<PersonalView>(`${base}/state?offset=${offset}`), [base, offset])
  const { data, error, reload } = useData(load, ready)
  const opened = selectedTask && (data?.tasks.find(task => task.id === selectedTask.id) ?? selectedTask)
  async function perform(action: string, body?: unknown) { try { await request(`${base}/${action}`, 'POST', body); await reload() } catch (error) { setNotice((error as Error).message) } }
  async function submit(event: FormEvent, ticketId?: string) {
    event.preventDefault(); setBusy(true)
    try { await request(`${base}/tasks`, 'POST', { requestId: crypto.randomUUID(), text: ticketId ? answer : text, ...ticketId ? { ticketId } : {} })
      if (ticketId) { setAnswer(''); setOpened(undefined) } else setText('')
      setNotice(ticketId ? '回复已送到原工单。' : '任务已收到，正在安排处理。'); setOffset(0); await reload()
    } catch (error) { setNotice((error as Error).message) } finally { setBusy(false) }
  }
  if (!ready || !data || error instanceof ApiFailure && error.status === 401) return <div className="login-shell"><Brand /><section className="login-card"><span className="eyebrow">YOUR PERSONAL SPACE</span>
    <h1>{loginError || error ? '需要个人访问链接' : '正在打开你的空间'}</h1><p>{loginError || error?.message || '正在安全连接，请稍候…'}</p>
    {(loginError || error) && <p className="hint">请向管理员索取新的个人访问链接。无需填写微信密码。</p>}</section></div>
  const member = data.member
  return <div className="shell"><aside className="sidebar"><Brand /><div className="profile"><span className="avatar large">{member.displayName.slice(0, 1)}</span><strong>{member.displayName}</strong><span>我的个人空间</span></div>
    <button className={`nav-item ${tab === 'tasks' ? 'active' : ''}`} onClick={() => setTab('tasks')}>▤　我的任务</button><button className={`nav-item ${tab === 'wechat' ? 'active' : ''}`} onClick={() => setTab('wechat')}>◇　渠道连接</button>
    <button className="logout" onClick={() => void request(`${base}/logout`, 'POST').then(() => location.reload())}>退出个人空间</button></aside><main className="main">
    <div className="topline"><span>个人空间 / {tab === 'tasks' ? '我的任务' : '渠道连接'}</span><span className="pill">仅本人可见</span></div>
    <header className="hero"><span className="eyebrow">YOUR SPACE, YOUR PACE</span><h1>{tab === 'tasks' ? `你好，${member.displayName}` : '连接你的消息渠道'}</h1><p>{tab === 'tasks' ? '把需要处理的事情交给 CoNest，在这里查看进度与结果。' : '绑定你的账号，在消息中发起个人任务。'}</p></header>
    <Notice text={notice || error?.message} />
    {tab === 'wechat' ? <><Binding member={member} admin={false} perform={perform} /><FeishuConnection base={base} /><LanDeviceConnection base={base} /></> : <>
      <div className="stats"><div><span>我的任务</span><strong>{data.total}</strong></div><div><span>微信连接</span><strong className="small-value">{member.bound ? '已绑定' : '待扫码'}</strong></div><div><span>执行方式</span><strong className="small-value">按队列处理</strong></div></div>
      {!member.bound && <div className="connect-banner"><div><strong>把微信也连接进来</strong><p>网页和微信中的任务属于同一个个人空间。</p></div><button className="secondary" onClick={() => setTab('wechat')}>去扫码绑定</button></div>}
      <section className="composer"><h2>新任务</h2><form onSubmit={event => void submit(event)}><label className="sr-only" htmlFor="new-task">描述需要处理的事情</label><textarea id="new-task" placeholder="例如：帮我整理明天出行前的准备清单…" required maxLength={8000} value={text} onChange={event => setText(event.target.value)} rows={3} />
        <div className="composer-footer"><span>定时任务请注明首次执行时间、时区和是否重复</span><button disabled={busy}>{busy ? '提交中…' : '提交任务 →'}</button></div></form></section>
      <DeviceEventsSection base={base} />
      <HarnessDraftsSection base={base} onConfirmed={reload} onNotice={text => setNotice(text)} />
      <section className="task-section"><div className="section-heading"><h2>定时任务</h2><span className="hint">{data.schedules.length} 个待执行</span></div>
        {data.schedules.map(schedule => <article className="task-row" key={schedule.id}><div className="task-main"><h3>{schedule.title}</h3>
          <p>{{ once: '仅一次', daily: '每天', weekly: '每周' }[schedule.repeat]} · 下次执行（本地时间）</p><time dateTime={schedule.nextAt}>{new Date(schedule.nextAt).toLocaleString('zh-CN')}</time></div>
          <button className="secondary" onClick={() => void perform(`schedules/${schedule.id}/cancel`)}>取消定时</button></article>)}
      </section>
      <section className="task-section"><div className="section-heading"><h2>任务记录</h2><span className="hint">自动更新</span></div>
        {!data.tasks.length && <div className="empty">还没有任务。写下第一件想交给 CoNest 的事吧。</div>}
        {data.tasks.map(task => <article className="task-row" key={task.id}><div className="task-main"><span className={`task-stage stage-${task.stage}`}>{task.ended === 'completed' ? '已完成' : stages[task.stage]}</span>
          <h3>{task.title}</h3>{(task.question || task.summary) && <p>{task.question || task.summary.slice(0, 150)}</p>}<time>{new Date(task.createdAt).toLocaleString('zh-CN')}</time></div>
          <button className="secondary" onClick={() => { setOpened(task); setAnswer('') }}>{task.question ? '回复问题' : task.ended ? '查看结果' : '查看进度'}</button></article>)}
        <div className="pagination"><button className="text-button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>上一页</button><span>{data.total ? offset + 1 : 0}–{Math.min(offset + 20, data.total)} / {data.total}</span>
          <button className="text-button" disabled={data.nextOffset === null} onClick={() => setOffset(data.nextOffset!)}>下一页</button></div>
      </section></>}
    <footer>这是你的独立空间，其他成员无法查看这里的任务。</footer></main>
    {opened && <Modal title={opened.title} close={() => setOpened(undefined)}>
      <div className="section-heading"><h2>{opened.title}</h2><button className="text-button" aria-label="关闭" onClick={() => setOpened(undefined)}>✕</button></div>
      <p className="hint">{opened.ended === 'completed' ? '已完成' : stages[opened.stage]}{opened.turnElapsedMs === undefined ? '' : ` · 本轮执行 ${Math.floor(opened.turnElapsedMs / 1000)} 秒`}</p>
      {opened.summary && <div className="result-text">{opened.summary}</div>}
      {opened.question && <form onSubmit={event => void submit(event, opened.id)}><label htmlFor="answer">{opened.question}</label><textarea id="answer" value={answer} onChange={event => setAnswer(event.target.value)} required maxLength={8000} rows={3} /><button disabled={busy}>发送回复</button></form>}
      <div className="button-row">{opened.canRetry && <button className="secondary" onClick={() => void perform(`tasks/${opened.id}/retry`).then(() => setOpened(undefined))}>重试任务</button>}
        {opened.canStop && <button className="text-button danger" onClick={() => void perform(`tasks/${opened.id}/stop`).then(() => setOpened(undefined))}>停止任务</button>}</div>
    </Modal>}
  </div>
}
function VoicePickup() {
  const base = `/g/${boot.id}/api`
  const [code, setCode] = useState(new URLSearchParams(location.hash.slice(1)).get('code') ?? '')
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [answer, setAnswer] = useState('')
  useEffect(() => { history.replaceState(null, '', location.pathname) }, [])
  const load = useCallback(() => request<ReturnType<VoiceGuests['view']>>(`${base}/state`), [base])
  const { data, error, reload } = useData(load, true, 2500)
  const state = error instanceof ApiFailure && error.status === 401 ? undefined : data
  async function submit(event: FormEvent, action: 'exchange' | 'answer') {
    event.preventDefault(); setNotice(''); setBusy(true)
    try {
      await request(`${base}/${action}`, 'POST', action === 'exchange' ? { code: code.trim() } : { requestId: crypto.randomUUID(), text: answer })
      if (action === 'exchange') setCode(''); else setAnswer('')
      await reload()
    } catch (failure) { setNotice((failure as Error).message) } finally { setBusy(false) }
  }
  return <div className="login-shell"><Brand /><section className="login-card">
    <h1>语音工单取件</h1><Notice text={notice || (error instanceof ApiFailure && error.status === 401 ? undefined : error?.message)} />
    {state ? <><h2>{state.ticket?.title ?? '语音请求'}</h2>
      <p>{state.ticket?.ended === 'completed' ? '已完成' : stages[state.status] ?? (state.status === 'received' ? '已收到，等待评估' : '评估已结束')}</p>
      <div className="result-text">{state.text}</div>
      {state.ticket?.summary && <div className="result-text">{state.ticket.summary}</div>}
      {state.messages.map((message, index) => <p key={index}>{message}</p>)}
      {state.ticket?.question && <form onSubmit={event => void submit(event, 'answer')}><label htmlFor="voice-answer">{state.ticket.question}</label>
        <textarea id="voice-answer" rows={3} required maxLength={8000} value={answer} onChange={event => setAnswer(event.target.value)} />
        <button disabled={busy}>发送回复</button></form>}
    </> : <form onSubmit={event => void submit(event, 'exchange')}><label htmlFor="voice-code">本单取件码</label>
      <input id="voice-code" required autoComplete="off" maxLength={43} value={code} onChange={event => setCode(event.target.value)} />
      <button disabled={busy}>领取工单</button></form>}
  </section></div>
}
createRoot(document.getElementById('root')!).render(boot.mode === 'tenant' ? <Tenant /> : boot.mode === 'guest' ? <VoicePickup />
  : location.pathname.replace(/\/$/, '') === PERFORMANCE ? <PerformancePage />
  : location.pathname.replace(/\/$/, '') === DEVICES ? <DevicesPage /> : <Admin />)
