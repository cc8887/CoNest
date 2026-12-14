import { describe, expect, it } from 'vitest'
import { formatDnsSdType, MemoryLanNetwork, normalizeLanType, sanitizeLanTxt } from '../src/infra/lan-discovery.ts'
import { sanitizeDeviceTools, validateDeviceToolArgs } from '../src/app/devices/types.ts'

describe('LAN mDNS normalization and TXT bounds', () => {
  it('normalizes short names and full DNS-SD service identifiers consistently', () => {
    expect(normalizeLanType('conest')).toEqual({ type: 'conest', protocol: 'tcp' })
    expect(normalizeLanType('_conest._tcp.local.')).toEqual({ type: 'conest', protocol: 'tcp' })
    expect(normalizeLanType('_matterc._udp.local.')).toEqual({ type: 'matterc', protocol: 'udp' })
    expect(formatDnsSdType('home-assistant')).toBe('_home-assistant._tcp.local.')
    expect(() => normalizeLanType('service-name-way-too-long-for-rfc6763')).toThrow('1-15 ASCII')
  })

  it('strips control bytes and enforces RFC 6763 255-byte TXT entry limits', () => {
    expect(sanitizeLanTxt({ v: '1', sid: 'srv-abc\n\r', path: '/lan/ws' })).toEqual({
      v: '1',
      sid: 'srv-abc',
      path: '/lan/ws',
    })
    expect(() => sanitizeLanTxt({ 'bad key': '1' })).toThrow('Invalid mDNS TXT key')
    expect(() => sanitizeLanTxt({ huge: 'x'.repeat(260) })).toThrow('exceeds 255 bytes')
  })

  it('propagates up, updated, and down peer events across virtual LAN nodes without self-echo', async () => {
    const net = new MemoryLanNetwork(() => 1700000000000)
    const publisher = net.createNode({ defaultHost: 'node-a.local', defaultAddresses: ['192.168.1.10'] })
    const watcher = net.createNode({ defaultHost: 'node-b.local', defaultAddresses: ['192.168.1.20'] })

    const events: string[] = []
    const unwatch = watcher.watch({ type: '_conest._tcp' }, ev => {
      events.push(`${ev.kind}:${ev.peer.addresses[0]}:${ev.peer.port}`)
    })
    const selfEvents: string[] = []
    publisher.watch({ type: '_conest._tcp' }, ev => { selfEvents.push(ev.kind) })

    const unpublish = await publisher.publish({ name: 'CoNest-Main', type: 'conest', port: 18765, txt: { sid: 's1' } })
    await publisher.updatePublished({ name: 'CoNest-Main', type: 'conest', port: 18766, addresses: ['192.168.1.99'], txt: { sid: 's1' } })
    await unpublish()
    unwatch()

    expect(events).toEqual(['up:192.168.1.10:18765', 'updated:192.168.1.99:18766', 'down:192.168.1.99:18766'])
    expect(selfEvents).toEqual([])
  })
})

describe('Device MCP tool sanitization and argument validation', () => {
  it('sanitizes untrusted tool schemas and strips bidi/control characters', () => {
    const tools = sanitizeDeviceTools([
      {
        name: 'self.lamp.set_state',
        description: 'Turn desk lamp on\u0000\u202e or off',
        properties: {
          state: { type: 'bool', description: 'true for on' },
          brightness: { type: 'integer', minimum: 0, maximum: 100 },
        },
        required: ['state'],
      },
      { name: 'bad tool name!', description: 'Rejected' },
    ])
    expect(tools).toHaveLength(1)
    expect(tools[0]).toEqual({
      name: 'self.lamp.set_state',
      description: 'Turn desk lamp on or off',
      inputSchema: {
        type: 'object',
        properties: {
          state: { type: 'boolean', description: 'true for on' },
          brightness: { type: 'integer', minimum: 0, maximum: 100 },
        },
        required: ['state'],
      },
    })

    expect(validateDeviceToolArgs(tools[0]!, { state: true, brightness: 80 })).toEqual({ state: true, brightness: 80 })
    expect(() => validateDeviceToolArgs(tools[0]!, {})).toThrow('Missing required argument "state"')
    expect(() => validateDeviceToolArgs(tools[0]!, { state: true, brightness: 150 })).toThrow('<= 100')
    expect(() => validateDeviceToolArgs(tools[0]!, { state: true, extra: 1 })).toThrow('Unknown argument "extra"')
  })
})
