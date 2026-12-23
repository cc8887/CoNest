import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { KV } from '../kv.ts'
import { personalTrigger } from '../sources/personal.ts'
import type { Store } from './store.ts'
import type { Portal } from './portal.ts'

const item = z.object({
  name: z.string().trim().min(2).max(24).regex(/^[\p{L}\p{N} ·-]+$/u),
  code: z.string().regex(/^[0-9]{4}$/),
}).strict()
const proof = z.object({ revision: z.number().int().positive(), requestId: z.uuid(), session: z.uuid() }).strict()
type Item = z.infer<typeof item>
export type CamProof = z.infer<typeof proof>
export type CamReceipt = CamProof & { owner: string; triggerId: string }
type Turn = CamProof & {
  proposal?: Item; image?: Item; call?: string; ended: boolean; shown: boolean; rejected: boolean
}
type Session = { owner: string; id: string; revision: number; deadline: number; turn?: Turn }

/** Offline P4 controller. No HTTP route, model tool or anonymous camera can call it.
 * Actor and access checks must come from the authenticated host, never a device message. */
export class CameraDrafts {
  private active?: Session
  constructor(private readonly store: Store, private readonly portal: Pick<Portal, 'submit'>,
    private readonly control: (actor: string) => boolean, private readonly now = Date.now) {}

  start(actor: string): string | undefined {
    if (this.active) this.check(this.active.owner)
    if (this.active || !actor || !this.control(actor)) return
    this.active = { owner: actor, id: randomUUID(), revision: 0, deadline: this.now()+900_000 }
    return this.active.id
  }

  private check(actor: string): Session | undefined {
    const s = this.active
    if (!s || s.owner !== actor) return
    if (!this.control(actor) || this.now() >= s.deadline) { this.active = undefined; return }
    return s
  }

  cancel(actor: string): void {
    if (this.check(actor)) this.active = undefined
  }

  // Opening the mouth or changing the package retires the previous revision immediately.
  begin(actor: string): CamProof | undefined {
    const s = this.check(actor)
    if (!s) return
    const key = { session: s.id, revision: ++s.revision, requestId: randomUUID() }
    s.turn = { ...key, shown: false, ended: false, rejected: false }
    return key
  }

  private match(actor: string, key: CamProof): Turn | undefined {
    const t = this.check(actor)?.turn
    if (t && t.session === key.session && t.requestId === key.requestId && t.revision === key.revision) return t
  }

  stage(actor: string, key: CamProof, call: string, args: unknown): boolean {
    const t = this.match(actor, key)
    if (!t || t.rejected || !call || call.length > 128) return false
    const parsed = item.safeParse(args)
    if (!parsed.success || (t.call && (t.call !== call || !same(t.proposal, parsed.data)))) {
      t.rejected = true
      return false
    }
    t.call = call
    t.proposal = parsed.data
    return true
  }

  verify(actor: string, key: CamProof, image: unknown): void {
    const t = this.match(actor, key)
    if (!t) return
    const parsed = item.safeParse(image)
    if (!parsed.success || (t.image && !same(t.image, parsed.data))) t.rejected = true
    else t.image = parsed.data
  }

  endSpeech(actor: string, key: CamProof): void {
    const t = this.match(actor, key)
    if (t) t.ended = true
  }

  preview(actor: string) {
    const t = this.check(actor)?.turn
    if (!t?.ended || t.rejected || !t.image || !same(t.proposal, t.image)) return
    t.shown = true
    return { name: t.image.name, code: t.image.code,
      proof: { revision: t.revision, requestId: t.requestId, session: t.session } }
  }

  // The caller supplies only the displayed version, never task text or a tenant ID.
  confirm(actor: string, input: unknown): CamReceipt | undefined {
    const parsed = proof.safeParse(input)
    if (!parsed.success || !actor || !this.control(actor)) {
      if (actor) this.check(actor)
      return
    }
    const key = parsed.data
    return this.store.atomic(() => {
      const record = KV.camReceipt(key.requestId)
      const old = this.store.get(record)
      if (old) return old.owner === actor && old.session === key.session && old.revision === key.revision ? old : undefined
      const t = this.match(actor, key)
      if (!t?.shown || !t.ended || t.rejected || !t.image || !same(t.proposal, t.image)) return
      const id = 'cam:' + key.requestId
      const text = '整理个人补货清单，仅记录以下商品，不采购或外发。品名 ' + t.image.name + '，编号 ' + t.image.code
      const triggerId = personalTrigger(actor, id, text).id
      if (this.store.triggers.get(triggerId)) return
      this.portal.submit(actor, id, text)
      const stored = this.store.triggers.get(triggerId)
      if (!stored || stored.text !== text || stored.actor.id !== actor) throw Error('Camera intake failed')
      const receipt = { ...key, owner: actor, triggerId }
      this.store.set(record, receipt)
      this.store.afterCommit(() => { if (this.active?.id === key.session) this.active = undefined })
      return receipt
    })
  }
}

function same(left: Item | undefined, right: Item): boolean {
  return left?.name === right.name && left.code === right.code
}
