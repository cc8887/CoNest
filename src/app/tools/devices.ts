/**
 * Decoupled AI Agent tool bridge for LAN devices (`lan_device_list` and `lan_device_call`).
 * Resolves caller identity strictly from the host-authenticated Session (`resolveMember`), never from model arguments,
 * and keeps token overhead constant regardless of how many household appliances are registered.
 */
import { z } from 'zod'
import type { DeviceRegistry } from '../devices/registry.ts'
import { tool, type Tool } from './tool.ts'

export const LAN_DEVICE_TOOLS = ['lan_device_list', 'lan_device_call'] as const

export function lanDeviceTools(
  registry: DeviceRegistry,
  resolveMember: () => string | undefined,
): Tool[] {
  const requireActiveMember = (): string => {
    const memberId = resolveMember()
    if (!memberId) throw new Error('Unknown or inaccessible member resource')
    return memberId
  }

  return [
    tool({
      name: 'lan_device_list',
      description: 'List LAN devices and smart-home appliances authorized for this member, including online state and callable MCP tools with their JSON input schemas.',
      schema: z.object({}).strict(),
      execute: async () => {
        const memberId = requireActiveMember()
        const devices = registry.callableToolsForMember(memberId)
        return { devices }
      },
    }),
    tool({
      name: 'lan_device_call',
      description: 'Invoke an approved MCP tool on an authorized LAN device (such as a voice terminal screen/audio alert or a household smart appliance). Inspect available device_id, tool names, and parameter schemas with lan_device_list first.',
      schema: z.object({
        device_id: z.string().trim().min(1).max(80).describe('Target deviceId returned by lan_device_list.'),
        tool: z.string().trim().min(1).max(64).describe('Approved MCP tool name on that device.'),
        arguments: z.record(z.string(), z.unknown()).default({}).describe('Tool arguments matching the tool\'s inputSchema.'),
      }).strict(),
      execute: async (args, signal) => {
        const memberId = requireActiveMember()
        return await registry.callToolForMember(memberId, args.device_id, args.tool, args.arguments, signal)
      },
    }),
  ]
}
