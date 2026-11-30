import { readFileSync } from 'node:fs'
import type { Ticket } from '../../src/core/index.ts'

export interface ReplayMessage { id: string; actor: string; text: string; replyTo?: string; addressee?: string }
export type ReplayEvent = ReplayMessage | { type: 'clock'; at: string }
  | { type: 'work_blocked'; ticket: string; missing: string; choices: string[] }
  | { type: 'work_progress'; ticket: string; stage: string }
  | { type: 'cancel_schedule'; actor: string; plan: string }
  | { type: 'member_disabled'; actor: string }
interface SeedTicket { id: string; owner: string; goal: string; subscribedToCurrentConversation?: boolean }
export interface ReplayPlan { id: string; owner: string; firstAt: string; instructions: string; repeat: 'once' | 'daily' | 'weekly'; lastTicket?: string }
export interface ReplayCase {
  id: string; title: string; area: 'interruption' | 'ticket' | 'schedule'
  input: {
    conversation: 'shared' | 'private'; clock?: string; events: ReplayEvent[]; context?: ReplayMessage[]
    facts?: (string | { from: string; ticket: string; text: string })[]; tickets?: SeedTicket[]; schedules?: ReplayPlan[]
    policy?: { scopeAllowed: boolean; observesUnaddressed: boolean; allowsInferred?: boolean; allowsProactiveReplies?: boolean
      mode?: 'off' | 'observe' | 'auto'; enabledRules?: string[] }
    fault?: { stage: 'addressing_model'; kind: 'invalid_output' }
    pendingQuestion?: { ticket: string; recipient: string; text: string; delivery: 'sent' }; knownTimeZone?: string | null
  }
  expected: {
    action?: string; actionsAllowed?: string[]; replies?: number; questions?: number; newTickets: number; newSchedules: number
    agent?: string; replyTo?: string; recipient?: string; ticket?: string; owner?: string; mandate?: Ticket['mandate']['strength']
    assessmentCalls?: number; wouldAccept?: boolean; diagnostic?: string; preserveTicket?: string; acknowledgementsAtMost?: number
    scope?: string; requestedFields?: string[]; mustConvey?: string; mustNotConvey?: string
    firstAt?: string; repeat?: ReplayPlan['repeat']; instructions?: string; plan?: string; planStatus?: string
    ticketsAfterEvents?: number[]; repliesAfterEvents?: number[]; enqueuesAfterEvents?: number[]; acknowledgementsAtMostAfterEvents?: number[]
    dispatches?: { at: string; plan?: string; planCreatedBy?: string }[]
  }
}

export const evaluation = JSON.parse(readFileSync(new URL('./proactive-evaluation.json', import.meta.url), 'utf8')) as {
  clock: string; rules: Record<string, string>; cases: ReplayCase[]
}

export const isAssistant = (id: string) => id === 'assistant' || id === 'assistant-b'
export const factText = (test: ReplayCase) => (test.input.facts ?? []).map(fact => typeof fact === 'string' ? fact : fact.text)
