/** Process boundary for native sherpa-onnx inference. Only PCM and ephemeral labels cross IPC. */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { AcousticUtterance } from './analysis.ts'

interface WaveformStream { acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void }
interface Sherpa {
  OfflineRecognizer: new (config: object) => { createStream(): WaveformStream; decode(stream: WaveformStream): void;
    getResult(stream: WaveformStream): { text: string; event?: string } }
  OfflineSpeakerDiarization: new (config: object) => { sampleRate: number;
    process(samples: Float32Array): { start: number; end: number; speaker: number }[] }
  SpeakerEmbeddingExtractor: new (config: object) => { createStream(): WaveformStream; compute(stream: WaveformStream): Float32Array }
}

const root = process.argv[2]!
const api = createRequire(join(root, 'package.json'))('sherpa-onnx-node') as Sherpa
const cpu = { provider: 'cpu', numThreads: 1 }
const embedding = { ...cpu, model: join(root, 'speaker.onnx') }
const recognition = new api.OfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig: {
  ...cpu, senseVoice: { model: join(root, 'sense-voice.onnx'), useInverseTextNormalization: 1 }, tokens: join(root, 'tokens.txt'),
} })
const diarization = new api.OfflineSpeakerDiarization({ segmentation: { ...cpu, pyannote: { model: join(root, 'segmentation.onnx'), windowShiftRatio: 0.25 } },
  embedding, clustering: { numClusters: -1, threshold: 0.5 }, minDurationOn: 0.16, minDurationOff: 0.15 })
const extractor = new api.SpeakerEmbeddingExtractor(embedding)
if (diarization.sampleRate !== 16000) throw new Error('Wrong diarization sample rate')

function transcribe(samples: Float32Array): string {
  const stream = recognition.createStream()
  stream.acceptWaveform({ sampleRate: 16000, samples })
  recognition.decode(stream)
  return recognition.getResult(stream).text.trim()
}

const captures = new Map<string, Map<string, Float32Array>>()
function speakerOf(samples: Float32Array, speakers: Map<string, Float32Array>): string | undefined {
  if (samples.length < 8000) return undefined
  const stream = extractor.createStream()
  stream.acceptWaveform({ sampleRate: 16000, samples })
  const embedding = extractor.compute(stream)
  const norm = Math.hypot(...embedding)
  if (!norm || !Number.isFinite(norm)) return undefined
  const unit = embedding.map(value => value / norm)
  const [best, runnerUp] = [...speakers].map(([label, known]) => ({ label, similarity: known.reduce((sum, value, i) => sum + value * unit[i]!, 0) }))
    .sort((a, b) => b.similarity - a.similarity)
  if (best && best.similarity >= 0.72 && best.similarity - (runnerUp?.similarity ?? 0) >= 0.10) return best.label
  if ((best?.similarity ?? 0) > 0.42 || speakers.size >= 32) return undefined
  const label = randomUUID()
  speakers.set(label, unit)
  return label
}

function analyze(pcm: Buffer, capture: string): AcousticUtterance[] {
  const samples = new Float32Array(pcm.length / 2)
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
  const spans = diarization.process(samples).map(segment => ({
    startSample: Math.max(0, Math.round(segment.start * 16000)),
    endSample: Math.min(samples.length, Math.round(segment.end * 16000)),
  })).filter(span => span.endSample > span.startSample).sort((a, b) => a.startSample - b.startSample)
  const speakers = captures.get(capture) ?? new Map<string, Float32Array>()
  captures.set(capture, speakers)
  if (!spans.length || spans.some((span, i) => i > 0 && span.startSample < spans[i - 1]!.endSample)) {
    // Mixed or undetected speech can prompt a repetition after a name call, but cannot be sent upstream.
    return [{ startSample: 0, endSample: samples.length, text: transcribe(samples) }]
  }
  return spans.map(span => {
    const segment = samples.subarray(span.startSample, span.endSample)
    const text = transcribe(segment)
    return { ...span, text, speaker: text ? speakerOf(segment, speakers) : undefined }
  })
}

process.on('disconnect', () => process.exit())
process.on('message', (message: { capture: string; id?: string; pcm?: Buffer }) => {
  if (!message.id || !message.pcm) { captures.delete(message.capture); return }
  try { process.send?.({ id: message.id, spans: analyze(message.pcm, message.capture) }) }
  catch { process.send?.({ id: message.id }) }
})
