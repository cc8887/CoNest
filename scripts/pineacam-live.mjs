/** Dedicated USB or Wi-Fi listener for a pre-paired CoNest camera. Node 24 with --experimental-transform-types. */
import { fork } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { DeviceRegistry } from '../src/app/devices/registry.ts'
import { LanGatewayServer } from '../src/app/devices/ws-gateway.ts'
import { PineacamGateway } from '../src/app/devices/pineacam.ts'
import { mapCamera } from '../src/sources/voice/map-camera.ts'

// Share only the original pairing identity. Wi-Fi gets a separate TLS endpoint and private key.
const home = process.env.CONEST_CAM_USB_DIR || join(homedir(), '.config', 'conest', 'pineacam-usb-demo')
const wifi = process.argv.includes('--wifi')
const transport = wifi ? 'WIFI' : 'USB'
const endpoint = wifi ? join(home, 'wifi') : home
let host = process.env.CONEST_CAM_USB_HOST || '10.243.133.101'
let port = Number(process.env.CONEST_CAM_USB_PORT || 18766)
const db = join(home, 'demo.sqlite')
const voice = process.env.CONEST_CAM_WAV_FILE || join(home, 'voice.wav')
const diagnostics = join(endpoint, 'cam-status.jsonl')

// Only events with constant names and numeric measurements from the gateway.
// Do not enable MAP's text observer here or include any headers or exception strings.
function report(status) {
  try {
    const size = statSync(diagnostics, { throwIfNoEntry: false })?.size ?? 0
    writeFileSync(diagnostics, JSON.stringify({ at: new Date().toISOString(), ...status }) + '\n',
      { mode: 0o600, flag: size < 128 * 1024 ? 'a' : 'w' })
  } catch { /* A read-only or full log volume must not interrupt a call. */ }
}
const attached = () => Object.values(networkInterfaces()).some(list => list?.some(n => n.address === host))
function announce(state) {
  report({ event: state })
  const message = state + ' ' + host + ':' + port + ' PID ' + process.pid
  if (process.connected && process.send) process.send(message, () => process.disconnect())
  else console.log(message + ' · Ctrl+C to stop')
}

async function credential() {
  if (process.env.CONEST_MAP_API_KEY_FILE) return readFileSync(process.env.CONEST_MAP_API_KEY_FILE, 'utf8').trim()
  const input = process.stdin
  if (!input.isTTY) throw Error('A terminal or CONEST_MAP_API_KEY_FILE is required')
  input.setRawMode(true)
  input.setEncoding('utf8')
  console.log('MAP credential (hidden), press Enter to start')
  try {
    return await new Promise((resolve, reject) => {
      let buf = ''
      const receive = chunk => {
        for (const c of chunk) {
          if (c === '\x03' || c === '\r' || c === '\n') {
            input.off('data', receive)
            if (c === '\x03') reject(Error('Cancelled'))
            else resolve(buf.trim())
            buf = ''
            return
          }
          if (c === '\b' || c === '\x7f') buf = buf.slice(0, -1)
          else if (buf.length < 512) buf += c
        }
      }
      input.on('data', receive)
    })
  } finally {
    input.setRawMode(false)
    input.pause()
  }
}

async function serve(key) {
  const pineacam = new PineacamGateway(mapCamera(key, readFileSync(voice)), report)
  const store = new Store(db)
  const registry = new DeviceRegistry(store, { isActiveMember: () => false })
  const devices = registry.operatorOverview().devices.filter(d => d.status === 'active')
  if (devices.length !== 1 || devices[0].accessScope !== 'household' ||
      devices[0].kind !== 'inbound-ws' || devices[0].surfaces.join() !== 'pineacam') {
    store.close()
    throw Error('Expected one shared USB camera')
  }
  const gateway = new LanGatewayServer(registry, { host, port, advertise: false,
    certFile: join(endpoint, 'gateway.pem'), keyFile: join(endpoint, 'server.key') },
  { pineacam, pairedPineacamOnly: true })
  const stop = async () => {
    await gateway.stop()
    store.close()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    // Never fall back to another interface when the selected address is unavailable.
    // The device still has to obtain new touch consent for every call after reconnect.
    if (!attached()) {
      announce(transport + '_WAITING')
      do { await delay(1500) } while (!attached())
    }
    await gateway.start()
    announce(transport + '_READY')
  } catch (error) {
    report({ event: transport + '_START_FAILED', reason: error.code === 'EADDRINUSE' ? 'in_use' : 'listen_error' })
    store.close()
    throw error
  }
}

async function background(key) {
  // Transfer only over an inherited IPC channel. Never put the key on a command line or in a file.
  const worker = fork(import.meta.filename, wifi ? ['--wifi'] : [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true, windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('exit', () => reject(Error('Gateway failed to start')))
    worker.once('message', ready => {
      console.log(ready)
      worker.unref()
      resolve()
    })
    worker.send(key)
  })
}

try {
  if (wifi) {
    const { url } = JSON.parse(readFileSync(join(endpoint, 'gateway.json'), 'utf8'))
    const target = new URL(url)
    host = target.hostname
    port = Number(target.port)
    // The device and listener consume the same literal private IPv4 endpoint.
    if (url !== 'wss://' + host + ':' + port + '/lan/ws' ||
        !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) {
      throw Error('Expected a private Wi-Fi camera endpoint')
    }
  }
  if (!isIPv4(host) || host === '0.0.0.0' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      ![db, voice, join(endpoint, 'gateway.pem'), join(endpoint, 'server.key')].every(file => existsSync(file))) {
    throw Error('Check host, port, certificate, key, reference WAV and paired store')
  }
  if (process.send) {
    await serve(await new Promise(resolve => process.once('message', resolve)))
  } else if (process.argv.includes('--background')) {
    await background(await credential())
  } else {
    await serve(await credential())
  }
} catch (error) {
  console.error(transport + '_START_FAILED', error.code || 'Check address, port, pairing and MAP configuration')
  process.exit(1)
}
