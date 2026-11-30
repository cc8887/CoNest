/** Facts from a live, authenticated group connection. Topic, reply and mention IDs are transport metadata. */
import type { ChannelRef, ThreadRef } from '../core/model.ts'

export interface GroupOrigin {
  scope: 'group'
  channel: ChannelRef
  account: string
  conversation: string
  messageId: string
  participant: string
  at: string
}

export interface GroupMessage extends GroupOrigin {
  topic?: string
  /** The Source's Engine thread for this message, when it can resolve the current discussion. */
  thread?: ThreadRef
  replyTo?: string
  mentions?: readonly string[]
  text: string
  withdrawn?: true
}

export interface GroupDelivery {
  origin: GroupOrigin
  expiresAt: number
  ticketId?: string
  evidence?: string[]
}
