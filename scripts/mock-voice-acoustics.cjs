/** Deterministic sherpa API fixture. Distinct PCM peaks stand for labeled utterances. */
const { appendFileSync } = require('node:fs')
const { resolve } = require('node:path')

function peak(samples) {
  let result = 0
  for (const sample of samples) result = Math.max(result, Math.round(Math.abs(sample) * 32768))
  return result
}

function stream() { return { acceptWaveform({ samples }) { this.samples = samples } } }

exports.OfflineRecognizer = class {
  createStream() { return stream() }
  decode() {}
  getResult(input) {
    const level = peak(input.samples)
    appendFileSync(resolve(__dirname, '../../analysis.jsonl'), `${level}\n`)
    const text = {
      1000: '我们自己讨论这件事吧。',
      2000: '共栖，请问你好。',
      3000: '共栖，帮我准备会议议程 VOICE_CASE_A。',
      4000: '共栖，帮我写一份参观清单 VOICE_CASE_B。',
      5000: '共栖，帮我听听这里。',
    }[level] ?? ''
    return { text }
  }
}

exports.OfflineSpeakerDiarization = class {
  sampleRate = 16000
  process(samples) {
    return peak(samples) === 5000 ? [{ start: 0, end: 0.6, speaker: 0 }, { start: 0.3, end: 0.6, speaker: 1 }]
      : [{ start: 0, end: 0.6, speaker: 0 }]
  }
}

exports.SpeakerEmbeddingExtractor = class {
  createStream() { return stream() }
  compute(input) { return peak(input.samples) === 4000 ? Float32Array.of(0, 1) : Float32Array.of(1, 0) }
}
