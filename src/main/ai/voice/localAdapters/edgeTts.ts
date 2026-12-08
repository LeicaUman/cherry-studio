import { randomUUID } from 'node:crypto'

import type { SpeechModelV3 } from '@ai-sdk/provider'
import WebSocket from 'ws'

import type { SpeechOptions } from '@cherrystudio/ai-core'
import {
  DEFAULT_SPEECH_SPEED,
  EDGE_TTS_MODEL_ID,
  LOCAL_VOICE_MODELS,
  MAX_SPEECH_SPEED,
  MIN_SPEECH_SPEED,
  VoiceModelSupport,
  type LocalSpeechVoice,
  type LocalVoiceModelFacts
} from '@shared/ai/localVoice'

import type { SpeechModelDefinition } from '../voiceModelTypes'
import type { VoiceEnvironment } from '../voicePlatform'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import { logVoiceFailure } from './cloud'
import { decodeWebm } from './decodeWebm'
import { completeSpeechOperation } from './sdkOperations'

/**
 * Microsoft Edge "Read Aloud" online voices (the same neural voices the Edge browser uses), which replace the
 * robotic Windows SAPI voice (Huihui) for read-aloud. No key or configuration is required.
 *
 * The service rejects every client that cannot produce the current `Sec-MS-GEC` v2 token (October 2026 change), so
 * the token generator below is a direct port of `edge_tts/drm.py` from edge-tts 7.3.1.
 */

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const SEC_MS_GEC_VERSION = '2-143.0.3650.75'
const ENDPOINT = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'
/** Edge speaks WebM/Opus for this format; the bundled decoder turns it into canonical WAV. */
const OUTPUT_FORMAT = 'webm-24khz-16bit-mono-opus'
const SYNTHESIS_TIMEOUT_MS = 60_000
const CHROMIUM_VERSION = '143.0.3650.75'
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_VERSION} Safari/537.36 Edg/${CHROMIUM_VERSION}`
const ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'

export const EDGE_TTS_VOICES: readonly LocalSpeechVoice[] = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 女声（自然）', locale: 'zh-CN' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 女声（活泼）', locale: 'zh-CN' },
  { id: 'zh-CN-YunxiNeural', name: '云希 · 男声（阳光）', locale: 'zh-CN' },
  { id: 'zh-CN-YunyangNeural', name: '云扬 · 男声（播音）', locale: 'zh-CN' },
  { id: 'zh-CN-YunjianNeural', name: '云健 · 男声（解说）', locale: 'zh-CN' },
  { id: 'zh-CN-YunxiaNeural', name: '云夏 · 男声（少年）', locale: 'zh-CN' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北 · 女声（东北）', locale: 'zh-CN' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮 · 女声（陕西）', locale: 'zh-CN' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻 · 女聲（台灣）', locale: 'zh-TW' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼 · 女聲（粵語）', locale: 'zh-HK' },
  { id: 'en-US-AriaNeural', name: 'Aria (US, female)', locale: 'en-US' },
  { id: 'en-US-JennyNeural', name: 'Jenny (US, female)', locale: 'en-US' },
  { id: 'en-US-GuyNeural', name: 'Guy (US, male)', locale: 'en-US' },
  { id: 'ja-JP-NanamiNeural', name: 'Nanami (JP, female)', locale: 'ja-JP' }
]

// --- Sec-MS-GEC v2 token -------------------------------------------------------------------------------------
// Ported verbatim (BigInt throughout) from edge_tts/drm.py, edge-tts 7.3.1.

const M = 0xffffffffn
const SHA256_INITIAL = [0x6a09e667n, 0xbb67ae85n, 0x3c6ef372n, 0xa54ff53an, 0x510e527fn, 0x9b05688cn, 0x1f83d9abn, 0x5be0cd19n]
const SHA256_STATE = [0xfd9fbea2n, 0x91243ce7n, 0xbe499094n, 0xcd2e1e0an, 0x6c006f49n, 0x04bd35abn, 0xfeb0a7e4n, 0x03effbd2n]
const SHA256_SCHEDULE = [
  0xeb24bf9en, 0x1558691fn, 0xa0c09ee2n, 0x0cfa32ban, 0xa622ee8cn, 0xd1dd9491n, 0xc0dd25a0n, 0xf9e70ab6n,
  0xf0c31573n, 0x7058ce4en, 0x7188e606n, 0x00e5ab33n, 0xd258b060n, 0x72766564n
]
const K: readonly bigint[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2
].map((value) => BigInt(value))
const SHA256_ADJUSTMENT = 0xc9dc06a7n
const K_BLOCK = [...K.slice(0, 14), SHA256_ADJUSTMENT, ...K.slice(15)]
const SIGMA0_ADJUSTMENT = 0x059c0b80n
const SIGMA1_ADJUSTMENT = 0x000b92c0n
const CS64_COEFFICIENTS: readonly (readonly [bigint, bigint])[] = [
  [0xe82e91b1n, 0xb32700d0n], [0x44de24c6n, 0x88dff51dn], [0x3beb65bcn, 0x29514038n], [0xc89c5933n, 0xb328cbdfn],
  [0x8d1ec211n, 0xd405b4d5n], [0x314ef5d5n, 0x26e55f3cn], [0xe92491b1n, 0x607801c6n], [0xf0a5b9d5n, 0x82b2c1fbn],
  [0x06064cf3n, 0xfa51a3dan], [0xda79fa60n, 0x207cc464n], [0xbed20560n, 0x3c3c74f3n], [0x89f9c9f8n, 0xd2d14b61n],
  [0x35fa38c6n, 0xbb04a2c1n], [0xcb49e3c6n, 0xc5626167n]
]
const CS64_FACTOR = 0x82893933n
const CS64_ADJUSTMENT0 = 0xf2f90b1an
const CS64_ADJUSTMENT1 = 0x0b1a0000n

const rol16 = (value: bigint): bigint => {
  const masked = value & M
  return ((masked << 16n) | (masked >> 16n)) & M
}
const rotr = (value: bigint, shift: bigint): bigint => ((value >> shift) | (value << (32n - shift))) & M
const sigma0 = (value: bigint): bigint =>
  ((value >> 7n) ^ (value << 25n) ^ (value >> 18n) ^ (value << 14n) ^ (value >> 3n)) & M
const sigma1 = (value: bigint): bigint =>
  ((value >> 17n) ^ (value << 15n) ^ (value >> 19n) ^ (value << 13n) ^ (value >> 10n)) & M
const beWord = (bytes: Uint8Array, offset: number): bigint =>
  (BigInt(bytes[offset]) << 24n) |
  (BigInt(bytes[offset + 1]) << 16n) |
  (BigInt(bytes[offset + 2]) << 8n) |
  BigInt(bytes[offset + 3])
const beInt = (bytes: Uint8Array): bigint => bytes.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n)

function rounds(state: bigint[], words: bigint[], firstRound = 0): bigint[] {
  let [a, b, c, d, e, f, g, h] = state
  const constants = firstRound === 14 ? K_BLOCK : K
  for (let i = firstRound; i < 64; i++) {
    const t1 = h + (rotr(e, 6n) ^ rotr(e, 11n) ^ rotr(e, 25n)) + (g ^ (e & (f ^ g))) + constants[i] + words[i]
    const t2 = (rotr(a, 2n) ^ rotr(a, 13n) ^ rotr(a, 22n)) + ((a & b) | (c & (a | b)))
    const previous = [a, b, c, d, e, f, g, h]
    a = (t1 + t2) & M
    b = previous[0]
    c = previous[1]
    d = previous[2]
    e = (previous[3] + t1) & M
    f = previous[4]
    g = previous[5]
    h = previous[6]
  }
  return [a, b, c, d, e, f, g, h]
}

function expand(words: bigint[], first = 16): void {
  for (let i = first; i < 64; i++) {
    words.push((sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) & M)
  }
}

function sha256Init(head: Uint8Array): bigint[] {
  const words: bigint[] = [...Array(14).fill(0n), beInt(head.subarray(0, 3)), beInt(head.subarray(3, 7))]
  for (let i = 16; i < 30; i++) {
    let value = SHA256_SCHEDULE[i - 16]
    if (i - 2 >= 14) value += i === 16 ? sigma1(words[i - 2]) ^ SIGMA1_ADJUSTMENT : sigma1(words[i - 2])
    if (i - 7 >= 14) value += words[i - 7]
    if (i - 15 >= 14) value += i === 29 ? sigma0(words[i - 15]) ^ SIGMA0_ADJUSTMENT : sigma0(words[i - 15])
    words.push(value & M)
  }
  words.push((sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - K[14]) & M)
  expand(words, 31)
  const working = rounds(SHA256_STATE, words, 14)
  return SHA256_INITIAL.map((value, index) => (value + working[index]) & M)
}

function sha256Digest(data: Uint8Array): bigint[] {
  const length = 57 + data.length
  const padLength = (((55 - length) % 64) + 64) % 64
  const rest = data.subarray(7)
  const padded = new Uint8Array(rest.length + 1 + padLength + 8)
  padded.set(rest)
  padded[rest.length] = 0x80
  new DataView(padded.buffer).setBigUint64(padded.length - 8, BigInt(length * 8))
  let state = sha256Init(data.subarray(0, 7))
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words: bigint[] = []
    for (let index = 0; index < 16; index++) words.push(beWord(padded, offset + index * 4))
    expand(words)
    const working = rounds(state, words)
    state = state.map((value, index) => (value + working[index]) & M)
  }
  return state
}

function wordsLe4Even(data: Uint8Array): bigint[] {
  const padded = new Uint8Array(data.length + ((4 - (data.length % 4)) % 4))
  padded.set(data)
  const view = new DataView(padded.buffer)
  const words: bigint[] = []
  for (let offset = 0; offset < padded.length; offset += 4) words.push(BigInt(view.getUint32(offset, true)))
  if (words.length % 2) words.push(0n)
  return words
}

const bswap = (value: bigint): bigint =>
  ((value & 0xffn) << 24n) | ((value & 0xff00n) << 8n) | ((value >> 8n) & 0xff00n) | (value >> 24n)

function cs64Digest(data: Uint8Array, state: bigint[]): [bigint, bigint] {
  const keyA = bswap(state[0]) | 1n
  const keyB = bswap(state[1]) | 1n
  const factors = [(keyA * CS64_FACTOR) & M, (keyB * CS64_FACTOR) & M]
  const terms: bigint[] = CS64_COEFFICIENTS.map(([coefficient], index) => (coefficient * factors[index % 2]) & M)
  const offsets: bigint[] = CS64_COEFFICIENTS.map(([, offset]) => offset)
  const prefixed = new Uint8Array(data.length + 1)
  prefixed.set(data, 1)
  wordsLe4Even(prefixed).forEach((word, index) => {
    let term = word * (index % 2 === 0 ? keyA : keyB)
    let offset = rol16(word) * (index % 2 === 0 ? 0xef0569fbn : 0xc31713dbn)
    if (index === 0) {
      term += CS64_ADJUSTMENT0 * factors[0]
      offset += CS64_ADJUSTMENT1
    }
    terms.push(term & M)
    offsets.push(offset & M)
  })
  let swapAcc = 0n
  let swapLast = 0n
  let st = 0n
  let acc = 0n
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index]
    const y = terms[index + 1]
    let t = rol16((offsets[index] + x) & M)
    let q = (t * 0x76f50f34n) & M
    swapAcc += (rol16(q) * 0xc3efea97n + q) & M
    t = rol16((offsets[index + 1] + y) & M)
    q = (t * 0x1881ce3cn) & M
    swapLast = (rol16(q) * 0x35bd1ec9n + q) & M
    swapAcc = (swapAcc + swapLast) & M
    st = (st * keyA + x) & M
    st = (rol16(st) * 0xcf98b111n) & M
    st = (rol16(st) * 0x87085b9fn) & M
    st = (rol16(st) * 0x12ceb96dn) & M
    st = (rol16(st) * 0x257e1d83n) & M
    acc += st
    t = (st * keyB + y) & M
    t = (rol16(t) * 0xa27416f5n) & M
    t = (rol16(t) * 0xd38396ffn) & M
    st = (rol16((rol16(t) * 0x7c932b89n) & M) * 0xbfa49f69n) & M
    acc = (acc + st) & M
  }
  return [swapLast ^ st, swapAcc ^ acc]
}

const hex8 = (value: bigint): string => value.toString(16).padStart(8, '0').toUpperCase()

/** `<16 hex checksum>-<64 hex digest>` for the five-minute window holding `unixSeconds`. */
export function generateSecMsGecV2(unixSeconds: number, trustedClientToken = TRUSTED_CLIENT_TOKEN): string {
  const seconds = Math.floor(unixSeconds) + 11_644_473_600
  const rounded = seconds - (seconds % 300)
  const data = new TextEncoder().encode(`${BigInt(rounded) * 10_000_000n}${trustedClientToken}`)
  const state = sha256Digest(data)
  const [first, second] = cs64Digest(data, state)
  return `${hex8(bswap(first))}${hex8(bswap(second))}-${state.map(hex8).join('')}`
}

// --- synthesis ------------------------------------------------------------------------------------------------

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function ratePercent(speed: number | undefined): string {
  const value = speed === undefined || !Number.isFinite(speed) ? DEFAULT_SPEECH_SPEED : speed
  const clamped = Math.min(MAX_SPEECH_SPEED, Math.max(MIN_SPEECH_SPEED, value))
  const delta = Math.round((clamped - 1) * 100)
  return `${delta >= 0 ? '+' : ''}${delta}%`
}

function timestamp(): string {
  return new Date().toString()
}

/** Strips the 2-byte big-endian header length that prefixes every binary frame. */
export function extractAudioFrame(frame: Buffer): Buffer {
  if (frame.length < 2) return Buffer.alloc(0)
  const headerLength = frame.readUInt16BE(0)
  const start = 2 + headerLength
  return start >= frame.length ? Buffer.alloc(0) : frame.subarray(start)
}

function synthesize(text: string, voice: string, speed: number | undefined, signal?: AbortSignal): Promise<Uint8Array> {
  const connectionId = randomUUID().replace(/-/g, '')
  const requestId = randomUUID().replace(/-/g, '')
  const url =
    `${ENDPOINT}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${generateSecMsGecV2(Date.now() / 1000)}` +
    `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}` +
    `&ConnectionId=${connectionId}`

  return new Promise<Uint8Array>((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Origin: ORIGIN,
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache'
      }
    })
    const chunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => fail('timeout'), SYNTHESIS_TIMEOUT_MS)

    function cleanup(): void {
      clearTimeout(timer)
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate()
    }

    function fail(reason: 'timeout' | 'operation_failed' | 'aborted'): void {
      if (settled) return
      settled = true
      cleanup()
      reject(new VoiceRuntimeError(reason))
    }

    function succeed(): void {
      if (settled) return
      settled = true
      cleanup()
      const audio = Buffer.concat(chunks)
      if (!audio.length) {
        reject(new VoiceRuntimeError('operation_failed'))
        return
      }
      resolve(new Uint8Array(audio))
    }

    signal?.addEventListener('abort', () => fail('aborted'), { once: true })

    socket.on('open', () => {
      socket.send(
        `X-Timestamp:${timestamp()}\r\n` +
          'Content-Type:application/json; charset=utf-8\r\n' +
          'Path:speech.config\r\n\r\n' +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${OUTPUT_FORMAT}"}}}}`
      )
      socket.send(
        `X-RequestId:${requestId}\r\n` +
          'Content-Type:application/ssml+xml\r\n' +
          `X-Timestamp:${timestamp()}\r\n` +
          'Path:ssml\r\n\r\n' +
          "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
          `<voice name='${voice}'><prosody pitch='+0Hz' rate='${ratePercent(speed)}' volume='+0%'>` +
          `${escapeXml(text)}</prosody></voice></speak>`
      )
    })

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        const audio = extractAudioFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
        if (audio.length) chunks.push(audio)
        return
      }
      if (data.toString().includes('Path:turn.end')) succeed()
    })

    socket.on('error', (error: Error) => {
      void logVoiceFailure('edge-tts', { phase: 'websocket', message: error.message })
      fail('operation_failed')
    })
    socket.on('unexpected-response', (_request, response) => {
      void logVoiceFailure('edge-tts', { phase: 'handshake', status: response.statusCode })
      fail('operation_failed')
    })
    socket.on('close', () => {
      if (!settled) fail('operation_failed')
    })
  })
}

function facts(modelId: string): LocalVoiceModelFacts {
  return LOCAL_VOICE_MODELS.find((model) => model.id === modelId)!
}

export function createEdgeSpeechModel(options: SpeechOptions): SpeechModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'cloud-voice',
    modelId: EDGE_TTS_MODEL_ID,
    async doGenerate(input) {
      checkAbort(input.abortSignal)
      const voice = EDGE_TTS_VOICES.find((candidate) => candidate.id === options.voice) ?? EDGE_TTS_VOICES[0]
      const webm = await synthesize(input.text, voice.id, options.speed, input.abortSignal)
      checkAbort(input.abortSignal)
      const decoded = await decodeWebm({ audio: webm, mimeType: 'audio/webm;codecs=opus' }, input.abortSignal)
      checkAbort(input.abortSignal)
      return { audio: decoded.wav, warnings: [], response: { timestamp: new Date(), modelId: EDGE_TTS_MODEL_ID } }
    }
  }
}

export const edgeSpeechDefinition: SpeechModelDefinition = {
  id: EDGE_TTS_MODEL_ID,
  adapterId: 'edge-tts',
  support: (_environment: VoiceEnvironment) => VoiceModelSupport.Supported,
  describe: () => ({ ...facts(EDGE_TTS_MODEL_ID), localeSelection: null, resourceOperations: [] }),
  status: () => ({ status: 'ready' }),
  speechOperations: [completeSpeechOperation(createEdgeSpeechModel)],
  voices: async (signal) => {
    checkAbort(signal)
    return [...EDGE_TTS_VOICES]
  },
  getDefaultVoice: async (language, signal) => {
    checkAbort(signal)
    if (!language) return EDGE_TTS_VOICES[0]
    const prefix = language.toLowerCase()
    return (
      EDGE_TTS_VOICES.find((voice) => voice.locale.toLowerCase() === prefix) ??
      EDGE_TTS_VOICES.find((voice) => voice.locale.toLowerCase().startsWith(prefix.split('-')[0])) ??
      EDGE_TTS_VOICES[0]
    )
  }
}
