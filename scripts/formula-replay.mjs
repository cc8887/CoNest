/**
 * Continuous MP4 video-stream replay harness for CoNest's native Formula Ingress (`POST /lan/stream/formula`).
 *
 * Extracts a 2 fps JPEG stream from any local MP4 via ffmpeg and streams every frame sequentially
 * over HTTP into either:
 *   1. An ephemeral real CoNest Runtime + SQLite + LanGatewayServer + PortalServer (default), OR
 *   2. An already-running CoNest server (`--url http://<host>:<port>/lan/stream/formula --token-file <path>`).
 *
 * Reads the OpenBMB MAP API key strictly from `--map-key-file` / `CONEST_MAP_API_KEY_FILE` /
 * `~/.config/conest/map.key` and never prints or stores credentials.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenBmbFormulaProvider } from '../src/sources/formula.ts'

function arg(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined
}

const videoPath = arg('--video')
if (!videoPath || !existsSync(videoPath)) {
  console.error('Usage: node --experimental-transform-types scripts/formula-replay.mjs --video <path.mp4> [--fps 2] [--url <endpoint> --token-file <path>]')
  process.exit(1)
}

const fps = Number(arg('--fps') || 2)
const externalUrl = arg('--url')
const tokenFile = arg('--token-file')
const mapKeyFile = arg('--map-key-file') || process.env.CONEST_MAP_API_KEY_FILE || join(homedir(), '.config', 'conest', 'map.key')

// Extract continuous JPEG frames + tiny raw grayscale thumbnails for L0 motion score.
const workDir = mkdtempSync(join(tmpdir(), 'conest-formula-replay-'))
const framesDir = join(workDir, 'frames')
const thumbsDir = join(workDir, 'thumbs')
execFileSync('node', ['-e', `const fs=require('fs');fs.mkdirSync(${JSON.stringify(framesDir)});fs.mkdirSync(${JSON.stringify(thumbsDir)})`])

execFileSync('ffmpeg', [
  '-y', '-i', videoPath,
  '-vf', `fps=${fps},scale=448:-1`,
  '-q:v', '4',
  join(framesDir, 'f_%04d.jpg'),
], { stdio: 'ignore' })

execFileSync('ffmpeg', [
  '-y', '-i', videoPath,
  '-vf', `fps=${fps},scale=64:48,format=gray`,
  '-f', 'image2', '-vcodec', 'rawvideo',
  join(thumbsDir, 'g_%04d.raw'),
], { stdio: 'ignore' })

const frameNames = readdirSync(framesDir).sort()
const thumbNames = readdirSync(thumbsDir).sort()
console.log(`Extracted ${frameNames.length} frames @ ${fps} fps from video`)

function motionScore(prevBuf, curBuf) {
  if (!prevBuf || prevBuf.length !== curBuf.length) return 100
  let sum = 0
  for (let i = 0; i < curBuf.length; i++) sum += Math.abs(curBuf[i] - prevBuf[i])
  return Number(((sum / curBuf.length) * (100 / 255)).toFixed(2))
}

async function streamFrames(endpointUrl, bearerToken) {
  const flushUrl = endpointUrl.replace(/\/$/, '') + '/flush'
  const baseTs = Date.now()
  let prevThumb
  const events = []
  let lastPhase = 'idle'

  for (let i = 0; i < frameNames.length; i++) {
    const jpeg = readFileSync(join(framesDir, frameNames[i]))
    const thumb = i < thumbNames.length ? readFileSync(join(thumbsDir, thumbNames[i])) : undefined
    const motion = thumb ? motionScore(prevThumb, thumb) : 100
    prevThumb = thumb
    const sec = i / fps
    const tsMs = baseTs + Math.round(sec * 1000)

    const res = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'content-type': 'image/jpeg',
        'x-conest-timestamp-ms': String(tsMs),
        'x-conest-motion': String(motion),
      },
      body: jpeg,
    })
    if (!res.ok) throw new Error(`Frame ${i} failed (${res.status}): ${await res.text()}`)
    const data = await res.json()
    if (data.phase !== lastPhase) {
      console.log(`  [t=${sec.toFixed(1).padStart(4)}s] phase: ${lastPhase} -> ${data.phase} (motion=${motion}, scouts=${data.scouts})`)
      lastPhase = data.phase
    }
    if (data.event) {
      events.push({ event: data.event, triggerId: data.triggerId })
      console.log(`  [t=${sec.toFixed(1).padStart(4)}s] EVENT -> ${data.event.formulaGrams}g (${data.event.scoopCount} scoops x ${data.event.gramsPerScoop}g), time=${data.event.localTime}, conf=${data.event.confidence}, audited=${data.event.audited}, triggerId=${data.triggerId ?? 'none'}`)
    }
  }

  const flushed = await (await fetch(flushUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearerToken}` },
  })).json()
  if (flushed.event) {
    events.push({ event: flushed.event, triggerId: flushed.triggerId })
    console.log(`  [flush] EVENT -> ${flushed.event.formulaGrams}g (${flushed.event.scoopCount} scoops x ${flushed.event.gramsPerScoop}g), time=${flushed.event.localTime}, conf=${flushed.event.confidence}, audited=${flushed.event.audited}, triggerId=${flushed.triggerId ?? 'none'}`)
  }
  return events
}

try {
  if (externalUrl) {
    if (!tokenFile || !existsSync(tokenFile)) throw new Error('--url requires --token-file')
    const token = readFileSync(tokenFile, 'utf8').trim()
    const events = await streamFrames(externalUrl, token)
    console.log('REPLAY_DONE', JSON.stringify({ externalUrl, eventCount: events.length, events }, null, 2))
  } else {
    if (!existsSync(mapKeyFile)) throw new Error('Missing OpenBMB MAP key file for standalone replay')
    const apiKey = readFileSync(mapKeyFile, 'utf8').trim()
    const provider = createOpenBmbFormulaProvider({ apiKey })

    // Boot a real temporary CoNest Runtime (SQLite + Engine + Members + Portal + LanGateway)
    const { Context } = await import('@deepseek-ai/cordis')
    const { Runtime } = await import('../src/app/runtime.ts')
    const { Store } = await import('../src/app/store.ts')
    const { SettingsSchema } = await import('../src/policy.ts')
    const { Commands } = await import('../src/infra/commands.ts')

    const stateDir = join(workDir, 'state')
    const dbFile = join(stateDir, 'orchestrator.sqlite')
    execFileSync('node', ['-e', `require('fs').mkdirSync(${JSON.stringify(stateDir)},{recursive:true})`])
    const seeded = new Store(dbFile)
    seeded.saveSettings(SettingsSchema.parse({ ...seeded.settings(), sources: {} }))
    seeded.close()

    // Lightweight DSH host stubs matching tests/fixtures/host.ts (zero external GitHub/Feishu needed)
    const agents = new Map()
    const deliveries = []
    const ctx = new Context()
    const noop = () => () => {}
    ctx.reflect.provide('agents', agents)
    ctx.reflect.provide('llm', { resolveCallConfig: async v => v })
    ctx.reflect.provide('sessionController', {
      create: async ({ sessionId, agentPreset }) => {
        if (agents.has(sessionId)) return
        const actx = new Context()
        actx.reflect.provide('tools', { register: noop, get: () => undefined, restrict: noop, guard: noop })
        actx.reflect.provide('skills', { register: noop })
        actx.reflect.provide('systemPrompt', { section: noop })
        const deliver = mode => message => {
          deliveries.push({ sessionId, mode, id: message.id, text: message.content.map(b => b.text || '').join('') })
        }
        agents.set(sessionId, {
          id: sessionId, ctx: actx, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
          followup: deliver('queue'), steer: deliver('steer'), inject: () => {}, cancel: () => {},
          session: { id: sessionId, header: { agentPreset }, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
          options: {}, model: { select: () => {} }, whenIdle: () => Promise.resolve(),
        })
      },
      selectModel: async () => {},
      resolveAgent: async id => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      rename: async () => {},
    })
    ctx.reflect.provide('sessionQuery', { observeSession: async () => ({ events: [], [Symbol.dispose]: () => {} }) })
    ctx.reflect.provide('sessionPersistence', { flush: async () => {}, open: async () => ({ read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }) })
    ctx.reflect.provide('workspaceRegistry', { create: async cwd => ({ id: cwd }) })
    ctx.reflect.provide('permissionPresets', { set: () => {} })
    ctx.reflect.provide('subprocess', { spawn: () => ({ done: Promise.resolve({ exitCode: 0, signal: null }), collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } }) })
    ctx.reflect.provide('webServer', { host: '127.0.0.1', port: 0, register: noop })
    ctx.reflect.provide('jobs', { list: () => [], wait: async () => ({}), kill: () => 'requested', events: { subscribe: noop } })
    ctx.reflect.provide('subagents', { waitForChildren: async () => ({}), list: () => [], spawn: async () => '' })
    Commands.prototype.gh = async () => ({})
    Commands.prototype.lark = async () => ({ users: [], has_more: false })

    const runtime = new Runtime(ctx, {
      stateDir,
      maxWorkers: 1,
      gitEnabled: false,
      githubEnabled: false,
      promptMaxChars: { get: () => 200_000, set: () => {} },
      portal: { host: '127.0.0.1', port: 0 },
      lan: { host: '127.0.0.1', port: 0, advertise: false },
    }, () => {}, { formulaProvider: provider })
    await runtime.ready

    try {
      const alice = runtime.portal.create('Alice')
      const bob = runtime.portal.create('Bob')
      let paired
      const req = runtime.devices.requestPairing({
        name: '育儿台松果CAM',
        surfaces: ['pineacam'],
        onPaired: r => { paired = r },
      })
      runtime.devices.claimForMember(alice.member.id, req.code)
      const streamUrl = `http://127.0.0.1:${runtime.lanGateway.port}/lan/stream/formula`
      console.log(`CoNest Runtime ready · Alice=${alice.member.id} · LAN=${streamUrl}`)

      const events = await streamFrames(streamUrl, paired.token)
      await runtime.pump()
      await runtime.idle()

      const aliceEvents = runtime.formulaIngress.listEventsForMember(alice.member.id)
      const bobEvents = runtime.formulaIngress.listEventsForMember(bob.member.id)
      const triggerCount = runtime.store.db.prepare('SELECT COUNT(*) AS n FROM trigger').get().n
      const storedTrigger = aliceEvents[0] ? runtime.store.triggers.get(aliceEvents[0].triggerId) : undefined

      console.log('\n=== CONEST REAL RUNTIME E2E SUMMARY ===')
      console.log(JSON.stringify({
        ok: events.length === 1 && aliceEvents.length === 1 && bobEvents.length === 0 && triggerCount === 1,
        triggerCount,
        aliceEventCount: aliceEvents.length,
        bobEventCount: bobEvents.length,
        localTime: aliceEvents[0]?.localTime,
        formulaGrams: aliceEvents[0]?.formulaGrams,
        scoopCount: aliceEvents[0]?.scoopCount,
        gramsPerScoop: aliceEvents[0]?.gramsPerScoop,
        confidence: aliceEvents[0]?.confidence,
        audited: aliceEvents[0]?.audited,
        scoops: aliceEvents[0]?.scoops,
        triggerOwner: storedTrigger?.actor.id,
        triggerText: storedTrigger?.text,
      }, null, 2))
    } finally {
      await runtime.stop()
    }
  }
} finally {
  rmSync(workDir, { recursive: true, force: true })
}
