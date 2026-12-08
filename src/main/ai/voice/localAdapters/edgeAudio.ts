import {
  BufferSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  Input,
  Output,
  WavOutputFormat,
  WEBM
} from 'mediabunny'
import { OpusDecoder } from 'opus-decoder'

import { VoiceRuntimeError } from '../VoiceRuntimeError'

/**
 * Lenient Opus/WebM decoder for audio produced by Edge read-aloud.
 *
 * `decodeWebm` (the recording decoder) intentionally validates MediaRecorder output strictly: it rejects container
 * document types with trailing padding, `BlockGroup`/`DiscardPadding` elements and any codec-delay mismatch. Edge's
 * stream carries all three, so it needs its own decoder. Output is 16-bit mono WAV at Edge's 24 kHz.
 */
const SAMPLE_RATE = 24_000
const MAX_INPUT_BYTES = 32 * 1024 * 1024

export interface DecodedAudio {
  wav: Uint8Array
  sampleRate: number
  channels: 1
  durationSeconds: number
}

function invalidAudio(): VoiceRuntimeError {
  return new VoiceRuntimeError('invalid_audio')
}

function toPcm16(decoded: { channelData: Float32Array[]; samplesDecoded: number }, channels: number): Uint8Array {
  const chunk = new Uint8Array(decoded.samplesDecoded * 2)
  const view = new DataView(chunk.buffer)
  for (let index = 0; index < decoded.samplesDecoded; index++) {
    let sample = 0
    for (const channel of decoded.channelData) sample += channel[index] ?? 0
    sample /= channels
    const clipped = Math.max(-1, Math.min(1, sample))
    view.setInt16(index * 2, Math.round(clipped * (clipped < 0 ? 32768 : 32767)), true)
  }
  return chunk
}

export async function decodeEdgeAudio(audio: Uint8Array, signal?: AbortSignal): Promise<DecodedAudio> {
  signal?.throwIfAborted()
  if (!(audio instanceof Uint8Array) || audio.length === 0 || audio.length > MAX_INPUT_BYTES) throw invalidAudio()

  const media = new Input({ source: new BufferSource(audio), formats: [WEBM] })
  let decoder: OpusDecoder<typeof SAMPLE_RATE> | undefined
  let ready = false
  try {
    const [track] = await media.getAudioTracks()
    if (!track) throw invalidAudio()
    const channels = await track.getNumberOfChannels()
    if (channels !== 1 && channels !== 2) throw invalidAudio()

    decoder = new OpusDecoder({ sampleRate: SAMPLE_RATE, channels })
    await decoder.ready
    ready = true

    const chunks: Uint8Array[] = []
    let totalSamples = 0
    for await (const packet of new EncodedPacketSink(track).packets()) {
      signal?.throwIfAborted()
      const decoded = decoder.decodeFrame(packet.data)
      if (!decoded.samplesDecoded) continue
      chunks.push(toPcm16(decoded, channels))
      totalSamples += decoded.samplesDecoded
    }
    if (!totalSamples) throw invalidAudio()

    const pcm = new Uint8Array(totalSamples * 2)
    let offset = 0
    for (const chunk of chunks) {
      pcm.set(chunk, offset)
      offset += chunk.length
    }

    const target = new BufferTarget()
    const output = new Output({ format: new WavOutputFormat(), target })
    const source = new EncodedAudioPacketSource('pcm-s16')
    output.addAudioTrack(source)
    await output.start()
    const durationSeconds = totalSamples / SAMPLE_RATE
    await source.add(new EncodedPacket(pcm, 'key', 0, durationSeconds), {
      decoderConfig: { codec: 'pcm-s16', sampleRate: SAMPLE_RATE, numberOfChannels: 1 }
    })
    await output.finalize()
    signal?.throwIfAborted()
    return { wav: new Uint8Array(target.buffer!), sampleRate: SAMPLE_RATE, channels: 1, durationSeconds }
  } catch (error) {
    if (error instanceof VoiceRuntimeError) throw error
    throw invalidAudio()
  } finally {
    if (ready) decoder?.free()
    media.dispose()
  }
}
