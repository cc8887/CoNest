import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface AcousticUtterance {
  startSample: number; endSample: number; text: string
  /** Ephemeral acoustic label. It carries no account privileges. */
  speaker?: string
}
export interface VoiceAnalyzer {
  analyze(pcm: Buffer, signal: AbortSignal): Promise<AcousticUtterance[]>
  close(): void
}
export type VoiceAnalyzerFactory = () => VoiceAnalyzer

interface PendingAnalysis {
  complete(spans?: AcousticUtterance[]): void
}

/** Shares one native inference child across active terminals and releases it when the last capture detaches. */
export function sherpaAnalysis(root: string | undefined): VoiceAnalyzerFactory | undefined {
  if (!root || !isAbsolute(root)) return undefined
  const worker = import.meta.url.endsWith('.ts') ? './sherpa-worker.ts' : './voice-sherpa-worker.js'
  const start = () => {
    const child = fork(fileURLToPath(new URL(worker, import.meta.url)), [root], {
      serialization: 'advanced', execArgv: [], env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    const pending = new Map<string, PendingAnalysis>()
    const stop = () => {
      for (const analysis of pending.values()) analysis.complete()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    child.on('error', stop).on('exit', stop)
    child.on('message', (result: { id: string; spans?: AcousticUtterance[] }) => pending.get(result.id)?.complete(result.spans))
    return { child, pending, stop }
  }
  let users = 0, service: ReturnType<typeof start> | undefined
  return () => {
    const capture = randomUUID(), detached = new AbortController()
    if (!service?.child.connected) service = start()
    users++
    return {
      analyze: (pcm, cancel) => {
        const signal = AbortSignal.any([cancel, detached.signal])
        if (signal.aborted) return Promise.resolve([])
        if (!service?.child.connected) service = start()
        const { child, pending, stop } = service
        if (pending.size >= 4) return Promise.resolve([])
        return new Promise((resolve, reject) => {
          const id = randomUUID()
          const timeout = setTimeout(stop, 10_000)
          // Keep the IPC reservation until the child completes even when this capture no longer wants its result.
          const abort = () => { resolve([]) }
          pending.set(id, { complete(spans) {
            pending.delete(id); clearTimeout(timeout); signal.removeEventListener('abort', abort)
            if (spans) resolve(spans); else reject(new Error('Local voice analysis unavailable'))
          } })
          signal.addEventListener('abort', abort, { once: true })
          child.send({ capture, id, pcm }, error => { if (error) pending.get(id)?.complete() })
        })
      },
      close: () => {
        if (detached.signal.aborted) return
        detached.abort()
        if (--users === 0) { service?.stop(); service = undefined }
        else if (service?.child.connected) service.child.send({ capture }, () => {})
      },
    }
  }
}
