export const bytesPerMs = 32 // 16 kHz, mono, signed PCM16

export interface VadConfig { vadRmsThreshold: number; vadSilenceMs: number; maxUtteranceMs: number }

export function rms(frame: Buffer): number {
  let energy = 0
  for (let i = 0; i + 1 < frame.length; i += 2) energy += frame.readInt16LE(i) ** 2
  return Math.sqrt(energy / (frame.length / 2))
}

/** Bounded preroll and silence endpointing shared by private and ambient voice. */
export class VoiceVad {
  private preroll: Buffer[] = []
  private speech: Buffer[] = []
  private bytes = 0
  private silenceMs = 0
  private lastVoice = 0

  reset(): void { this.preroll = []; this.speech = []; this.bytes = this.silenceMs = this.lastVoice = 0 }

  frame(frame: Buffer, config: VadConfig): { pcm: Buffer; lastVoice: number } | undefined {
    const voiced = rms(frame) >= config.vadRmsThreshold
    if (voiced) this.lastVoice = performance.now()
    if (!this.speech.length) {
      this.preroll.push(frame)
      if (this.preroll.length > 10) this.preroll.shift()
      if (!voiced) return undefined
      this.speech = this.preroll
      this.preroll = []
      this.bytes = this.speech.reduce((sum, chunk) => sum + chunk.length, 0)
      return undefined
    }
    this.speech.push(frame)
    this.bytes += frame.length
    this.silenceMs = voiced ? 0 : this.silenceMs + frame.length / bytesPerMs
    if (this.silenceMs < config.vadSilenceMs && this.bytes / bytesPerMs < config.maxUtteranceMs) return undefined
    const utterance = { pcm: Buffer.concat(this.speech, this.bytes), lastVoice: this.lastVoice }
    this.reset()
    return utterance
  }
}
