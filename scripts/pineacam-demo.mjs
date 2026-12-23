/** Isolated, fixture-only USB demo. Run with Node 24 --experimental-transform-types.
 * Reuses the real Store, pairing, gateway and MAP adapter. Never accepts sensor data.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Store } from '../src/app/store.ts'
import { DeviceRegistry } from '../src/app/devices/registry.ts'
import { LanGatewayServer } from '../src/app/devices/ws-gateway.ts'
import { PineacamGateway } from '../src/app/devices/pineacam.ts'
import { mapCamera } from '../src/sources/voice/map-camera.ts'

const [home, fixtures, host = '127.0.0.1', port = '18765'] = process.argv.slice(2)
if (!home || !fixtures || !process.stdin.isTTY) throw Error('Use a terminal and pass state-dir fixtures-dir [usb-ip]')
const hash = data => createHash('sha256').update(data).digest('hex')
const scenes = new Map()
const allowed = new Set([hash(Buffer.alloc(1280))])
for (const file of readdirSync(fixtures)) {
  if (/^(?:[a-d]-(?:front|far|masked)-(?:640|1280)|(?:carrot|pan)-0[0-8][0-9])\.jpg$/.test(file)) {
    allowed.add(hash(readFileSync(join(fixtures, file))))
  } else if (/^(ask|ask_long|ask2|ask3|short|scene|change|action|now|describe|watch|focus|wait)\.wav$/.test(file)) {
    const wav = readFileSync(join(fixtures, file))
    const pos = wav.indexOf('data') + 8
    const pcm = wav.subarray(pos, pos + wav.readUInt32LE(pos - 4))
    for (let i = 0; i < pcm.length; i += 1280) {
      const frame = Buffer.alloc(1280)
      pcm.copy(frame, 0, i, i+1280)
      allowed.add(hash(frame))
    }
  }
}
if (readdirSync(fixtures).includes('corpus')) {
  const root = join(fixtures, 'corpus')
  const frames = JSON.parse(readFileSync(join(root, 'frames.json'), 'utf8'))
  if (Object.keys(frames).length !== 1250) throw Error('Invalid public corpus')
  for (const [name, digest] of Object.entries(frames)) {
    if (!/^cam(?:0[1-9]|[1-4][0-9]|50)-(?:[01][0-9]|2[0-4])\.jpg$/.test(name) ||
        hash(readFileSync(join(root, name))) !== digest) throw Error('Changed public corpus')
    allowed.add(digest)
    scenes.set(digest, name.slice(0, 5))
  }
}
function fixture(data) {
  if (!allowed.has(hash(data))) throw Error('Only known test inputs allowed')
}
const store = new Store(join(home, 'demo.sqlite'))
const registry = new DeviceRegistry(store, { isActiveMember: () => false })
const log = (kind, fields = {}) => console.log(JSON.stringify({ at: Date.now(), kind, ...fields }))
let gateway, count = 0, images = 0
async function start(key) {
  const cloud = mapCamera(key, readFileSync(join(fixtures, 'ref.wav')),
    (kind, value) => log(kind, { value }))
  const pineacam = new PineacamGateway({
    async readLabel(jpeg, signal) {
      fixture(jpeg)
      if (++images > 60) throw Error('Demo limit')
      const start = Date.now()
      const text = await cloud.readLabel(jpeg, signal)
      log('label', { text, ms: Date.now()-start })
      return text
    },
    open(mode, callbacks) {
      const turn = ++count
      if (turn > 36) throw Error('Demo limit')
      let units = 0, played = 0, scene = ''
      log('open', { mode, turn })
      const stream = cloud.open(mode, {
        ...callbacks,
        ready() { log('ready', { turn }); callbacks.ready() },
        pcm(data) {
          if (!played++) log('audio', { turn })
          callbacks.pcm(data)
        },
        error() { log('cloud_error', { turn }); callbacks.error() },
      })
      return {
        append(pcm, jpeg) {
          if (++units > 70) throw Error('Demo limit')
          for (let i = 0; i < pcm.length; i+=1280) fixture(pcm.subarray(i, i+1280))
          if (jpeg) {
            fixture(jpeg)
            const next = scenes.get(hash(jpeg))
            if (next && scene !== next) { scene = next; log('scene', { turn, scene }) }
          }
          log('input', { turn, units, video: Boolean(jpeg) })
          stream.append(pcm, jpeg)
        },
        close() {
          log('closed', { turn, units, played })
          stream.close()
        },
      }
    },
  })
  gateway = new LanGatewayServer(registry, { host, port: Number(port), advertise: false,
    certFile: join(home, 'gateway.pem'), keyFile: join(home, 'server.key') }, { pineacam })
  await gateway.start()
  console.log('USB_READY')
}
async function stop() {
  process.stdin.setRawMode(false)
  await gateway?.stop()
  store.close()
  process.exit(0)
}
let buf = ''
process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  for (const c of chunk) {
    if (c === '\x03') { void stop(); return }
    if (c !== '\r' && c !== '\n') { if (buf.length < 256) buf += c; continue }
    const value = buf
    buf = ''
    if (value === 'exit') { void stop(); return }
    if (!gateway && /^sk-[a-zA-Z0-9_-]+$/.test(value)) {
      start(value).catch(() => { console.log('START_FAILED'); void stop() })
    } else if (gateway && /^\d{6}$/.test(value)) {
      try {
        registry.claimAsOperator(value, { access: { scope: 'household', allowControlForAll: false } })
        console.log('PAIRED')
      } catch { console.log('PAIR_FAILED') }
    }
  }
})
process.stdin.on('end', () => void stop())
setTimeout(() => void stop(), 45*60_000).unref()
console.log('MAP credential (hidden), then enter pair code if needed. Type exit to stop.')
