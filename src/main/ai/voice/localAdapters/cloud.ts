import { appendFile, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { SpeechModelV3, TranscriptionModelV3 } from '@ai-sdk/provider'
import { application } from '@application'
import { app } from 'electron'

import type { SpeechOptions, TranscriptionOptions } from '@cherrystudio/ai-core'
import {
  CLOUD_ASR_MODEL_ID,
  CLOUD_TTS_MODEL_ID,
  DEFAULT_SPEECH_SPEED,
  LOCAL_VOICE_MODELS,
  MAX_SPEECH_SPEED,
  MIN_SPEECH_SPEED,
  VoiceModelSupport,
  type LocalSpeechVoice,
  type LocalVoiceModelFacts
} from '@shared/ai/localVoice'
import { SpeechInputKind, SpeechOutputKind, type SpeechPcmChunk } from '@shared/ai/voice'

import type { LocalVoiceStatus, SpeechModelDefinition, TranscriptionModelDefinition } from '../voiceModelTypes'
import type { VoiceEnvironment } from '../voicePlatform'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import type { SpeechOperation } from '../executionTypes'
import { completeSpeechOperation, completeTranscriptionOperation } from './sdkOperations'

/**
 * Cloud speech endpoints, configured outside the app in `cloud-voice.json`:
 *
 * {
 *   "protocol": "dashscope",                                  // "openai" (default) | "dashscope"
 *   "tts": { "baseUrl": "https://dashscope.aliyuncs.com", "apiKey": "sk-...",
 *            "model": "cosyvoice-v3-flash", "voice": "longanyang", "format": "wav" },
 *   "asr": { "baseUrl": "https://dashscope.aliyuncs.com", "apiKey": "sk-...",
 *            "model": "qwen3-asr-flash" }
 * }
 *
 * The file is looked up in userData, userData/Data, %APPDATA%/CherryStudio, the executable directory and the
 * working directory, or wherever `CHERRY_CLOUD_VOICE_CONFIG` points.
 *
 * - protocol "openai": POST {baseUrl}/audio/speech and POST {baseUrl}/audio/transcriptions (multipart).
 * - protocol "dashscope" (Aliyun Bailian): POST {root}/api/v1/services/audio/tts/SpeechSynthesizer, then download
 *   the returned audio URL; POST {root}/api/v1/services/aigc/multimodal-generation/generation with a base64 audio
 *   data URI for transcription.
 */
export const CLOUD_CONFIG_FILE = 'cloud-voice.json'
const CLOUD_LOG_FILE = 'cloud-voice-error.log'

// Measured against the Bailian SpeechSynthesizer endpoint with a 24 kHz WAV request:
// 475 chars took 53.6 s, 1000 chars took 101.2 s, i.e. about 0.1 s per character.
// 180 s therefore only covered ~1750 chars, which a full article exceeds; 600 s covers ~5900.
// Cancellation still works because the timeout races the caller's abort signal.
const REQUEST_TIMEOUT_MS = 600_000
const SPEECH_ENDPOINT = 'audio/speech'
const TRANSCRIPTION_ENDPOINT = 'audio/transcriptions'
const DASHSCOPE_TTS_PATH = 'api/v1/services/audio/tts/SpeechSynthesizer'
const DASHSCOPE_ASR_PATH = 'api/v1/services/aigc/multimodal-generation/generation'
const DASHSCOPE_MAX_AUDIO_BYTES = 10 * 1024 * 1024

/** Locales offered by the cloud transcription model; the API only receives the language subtag. */
export const CLOUD_ASR_LOCALES = ['zh-CN', 'en-US', 'ja-JP', 'ko-KR'] as const
export const CLOUD_ASR_DEFAULT_LOCALE = 'zh-CN'

type CloudProtocol = 'openai' | 'dashscope'

interface SpeechEndpointConfig {
  protocol?: string
  baseUrl?: string
  apiKey?: string
  model?: string
  voice?: string
  voices?: readonly { id: string; name?: string; locale?: string }[]
  /** OpenAI: `response_format`. DashScope: `format`. */
  responseFormat?: string
  format?: string
  speed?: number
  sampleRate?: number
}

interface TranscriptionEndpointConfig {
  protocol?: string
  baseUrl?: string
  apiKey?: string
  model?: string
  language?: string
}

interface CloudVoiceConfig {
  protocol?: string
  tts?: SpeechEndpointConfig
  asr?: TranscriptionEndpointConfig
}

let cached: { key: string; value: CloudVoiceConfig } | undefined
let resolvedConfigPath: string | undefined

function safePath(name: 'userData' | 'appData' | 'exe'): string | undefined {
  try {
    return app.getPath(name)
  } catch {
    return undefined
  }
}

/** Ordered candidates so a portable copy and an installed copy can share one file. */
function candidatePaths(): string[] {
  const paths: string[] = []
  const explicit = process.env.CHERRY_CLOUD_VOICE_CONFIG?.trim()
  if (explicit) paths.push(explicit)
  const userData = safePath('userData')
  if (userData) {
    paths.push(join(userData, CLOUD_CONFIG_FILE))
    paths.push(join(userData, 'Data', CLOUD_CONFIG_FILE))
  }
  const appData = safePath('appData')
  if (appData) paths.push(join(appData, 'CherryStudio', CLOUD_CONFIG_FILE))
  const exe = safePath('exe')
  if (exe) paths.push(join(dirname(exe), CLOUD_CONFIG_FILE))
  paths.push(join(process.cwd(), CLOUD_CONFIG_FILE))
  return paths
}

async function readConfig(): Promise<CloudVoiceConfig> {
  for (const path of candidatePaths()) {
    try {
      const info = await stat(path)
      const key = `${path}|${info.mtimeMs}`
      if (cached?.key === key) {
        resolvedConfigPath = path
        return cached.value
      }
      const parsed = JSON.parse(await readFile(path, 'utf8')) as CloudVoiceConfig
      const value = typeof parsed === 'object' && parsed !== null ? parsed : {}
      cached = { key, value }
      resolvedConfigPath = path
      return value
    } catch {
      continue
    }
  }
  cached = undefined
  return {}
}

/** Best-effort diagnostic trail; never throws and never blocks the voice pipeline. */
export async function logVoiceFailure(label: string, detail: Record<string, unknown>): Promise<void> {
  const directory = resolvedConfigPath ? dirname(resolvedConfigPath) : safePath('userData')
  if (!directory) return
  const line = `${new Date().toISOString()} ${label} ${JSON.stringify(detail).slice(0, 2000)}\n`
  try {
    await appendFile(join(directory, CLOUD_LOG_FILE), line, { mode: 0o600 })
  } catch {
    // diagnostics only
  }
}

function trimmed(value: string | undefined): string | undefined {
  const result = value?.trim()
  return result ? result : undefined
}

function protocolFor(root: CloudVoiceConfig, section: { protocol?: string } | undefined): CloudProtocol {
  const value = (trimmed(section?.protocol) ?? trimmed(root.protocol) ?? 'openai').toLowerCase()
  return value === 'dashscope' ? 'dashscope' : 'openai'
}

/** Accepts either an API base (`https://host/v1`) or the already complete endpoint URL. */
function endpointUrl(baseUrl: string, endpoint: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  return base.endsWith(`/${endpoint}`) ? base : `${base}/${endpoint}`
}

/** Strips OpenAI-compatible suffixes so Bailian service paths can be appended. */
function dashscopeUrl(baseUrl: string, path: string): string {
  let base = baseUrl.trim().replace(/\/+$/, '')
  const suffixes = ['/compatible-mode/v1', '/api/v1', '/v1']
  const lower = base.toLowerCase()
  for (const suffix of suffixes) {
    if (lower.endsWith(suffix)) {
      base = base.slice(0, base.length - suffix.length)
      break
    }
  }
  return `${base.replace(/\/+$/, '')}/${path}`
}

function authHeaders(apiKey: string | undefined): Record<string, string> {
  const key = trimmed(apiKey)
  return key ? { Authorization: `Bearer ${key}` } : {}
}

function isSpeechReady(config: SpeechEndpointConfig | undefined): boolean {
  return Boolean(trimmed(config?.baseUrl) && trimmed(config?.model))
}

function isTranscriptionReady(config: TranscriptionEndpointConfig | undefined): boolean {
  return Boolean(trimmed(config?.baseUrl) && trimmed(config?.model))
}

function clampSpeed(speed: number | undefined): number {
  if (speed === undefined || !Number.isFinite(speed)) return DEFAULT_SPEECH_SPEED
  return Math.min(MAX_SPEECH_SPEED, Math.max(MIN_SPEECH_SPEED, speed))
}

function voiceLocale(voice: { locale?: string } | undefined): string {
  return voice?.locale ?? CLOUD_ASR_DEFAULT_LOCALE
}

/** 实测 cosyvoice-v3-flash 仅 longanyang 返回 200，其余系统音色均 418 Invalid voice（2026-12-09 用真实 key 逐个验证）。 */
/**
 * 实测可用的音色（2026-12-10 用真实 key 逐个验证，全部 200 且拿到音频）。
 * cosyvoice 系列只有 longanyang 可用；其余英文名音色走 qwen3-tts-flash。
 * 桥按音色名分派上游：long* -> SpeechSynthesizer，其它 -> multimodal-generation。
 */
export const DASHSCOPE_TTS_VOICES: readonly { id: string; name: string; locale: string }[] = [
  { id: 'longanyang', name: '龙安阳 · 男声', locale: 'zh-CN' },
  { id: 'Cherry', name: 'Cherry', locale: 'zh-CN' },
  { id: 'Serena', name: 'Serena', locale: 'zh-CN' },
  { id: 'Ethan', name: 'Ethan', locale: 'zh-CN' },
  { id: 'Chelsie', name: 'Chelsie', locale: 'zh-CN' },
  { id: 'Dylan', name: 'Dylan', locale: 'zh-CN' },
  { id: 'Jada', name: 'Jada', locale: 'zh-CN' },
  { id: 'Sunny', name: 'Sunny', locale: 'zh-CN' },
  { id: 'Nofish', name: 'Nofish', locale: 'zh-CN' },
  { id: 'Katerina', name: 'Katerina', locale: 'zh-CN' },
  { id: 'Elias', name: 'Elias', locale: 'zh-CN' },
  { id: 'Li', name: 'Li', locale: 'zh-CN' },
  { id: 'Marcus', name: 'Marcus', locale: 'zh-CN' },
  { id: 'Roy', name: 'Roy', locale: 'zh-CN' },
  { id: 'Peter', name: 'Peter', locale: 'zh-CN' },
  { id: 'Rocky', name: 'Rocky', locale: 'zh-CN' },
  { id: 'Kiki', name: 'Kiki', locale: 'zh-CN' },
  { id: 'Eric', name: 'Eric', locale: 'zh-CN' },
  { id: 'Jennifer', name: 'Jennifer', locale: 'zh-CN' },
  { id: 'Ryan', name: 'Ryan', locale: 'zh-CN' }
]

/** 百炼常用合成/识别模型（写进配置的 model 字段）。 */
export const DASHSCOPE_TTS_MODELS: readonly string[] = ['cosyvoice-v3-flash', 'cosyvoice-v3-plus', 'qwen3-tts-flash']
// 2026-12-11 实测（真 key，走百炼原生 multimodal-generation 同步接口）：
//   qwen3-asr-flash              200 能出文字           ← 唯一可用
//   qwen-audio-3.0-asr-flash     400 UNSUPPORTED_FORMAT 需要另配 format/上传协议
//   fun-asr-flash-2026-06-15     400 同上
//   paraformer-v2                400 url error          异步任务 + 公网 URL，不是同步接口
//   qwen3-asr-flash-realtime     200 但只回 request_id，不出文字
// 所以清单只保留实测能出字的那一个，与设置页下拉保持单一真源。
export const DASHSCOPE_ASR_MODELS: readonly string[] = ['qwen3-asr-flash']

function configuredVoices(root: CloudVoiceConfig, config: SpeechEndpointConfig | undefined): LocalSpeechVoice[] {
  if (!config) return []
  if (config.voices?.length) {
    return config.voices
      .filter((voice) => typeof voice?.id === 'string' && voice.id.trim().length > 0)
      .map((voice) => ({
        id: voice.id.trim(),
        name: trimmed(voice.name) ?? voice.id.trim(),
        locale: voiceLocale(voice),
        languages: CLOUD_ASR_LOCALES
      }))
  }
  const id = trimmed(config.voice)
  if (!id) return []
  // 百炼：暴露完整音色列表，让设置页能真正挑音色；首个是当前配置值。
  if (protocolFor(root, config) === 'dashscope') {
    const presets = DASHSCOPE_TTS_VOICES.filter((voice) => voice.id !== id).map((voice) => ({
      ...voice,
      languages: CLOUD_ASR_LOCALES
    }))
    return [{ id, name: id, locale: CLOUD_ASR_DEFAULT_LOCALE, languages: CLOUD_ASR_LOCALES }, ...presets]
  }
  // OpenAI 协议同样暴露完整预设列表（首个是当前配置值），否则设置页只能选到一个音色。
  const presets = DASHSCOPE_TTS_VOICES.filter((voice) => voice.id !== id).map((voice) => ({
    ...voice,
    languages: CLOUD_ASR_LOCALES
  }))
  return [{ id, name: id, locale: CLOUD_ASR_DEFAULT_LOCALE, languages: CLOUD_ASR_LOCALES }, ...presets]
}

function languageSubtag(locale: string | undefined): string | undefined {
  const value = trimmed(locale)
  if (!value) return undefined
  const primary = value.split(/[-_]/)[0]?.toLowerCase()
  return primary && /^[a-z]{2,3}$/.test(primary) ? primary : undefined
}

function audioFileName(mediaType: string | undefined): string {
  const normalized = (mediaType ?? '').toLowerCase()
  if (normalized.includes('wav')) return 'recording.wav'
  if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'recording.mp3'
  if (normalized.includes('ogg') || normalized.includes('opus')) return 'recording.ogg'
  if (normalized.includes('mp4') || normalized.includes('m4a')) return 'recording.m4a'
  if (normalized.includes('flac')) return 'recording.flac'
  return 'recording.webm'
}

/** `audio/webm;codecs=opus` -> `audio/webm`, which is what data URIs and multipart both want. */
function baseMediaType(mediaType: string | undefined): string {
  const value = (mediaType ?? '').split(';')[0]?.trim().toLowerCase()
  return value && value.includes('/') ? value : 'audio/webm'
}

async function request(url: string, init: RequestInit, signal: AbortSignal | undefined, label: string): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(url, { ...init, signal: lifetime })
  } catch (error) {
    signal?.throwIfAborted()
    const reason = timeout.aborted ? 'timeout' : 'operation_failed'
    await logVoiceFailure(label, { url, phase: 'fetch', message: error instanceof Error ? error.message : String(error) })
    throw new VoiceRuntimeError(reason)
  }
  if (!response.ok) {
    // Drain the body so the underlying socket can be reused, then surface a stable reason.
    const detail = await response.text().catch(() => '')
    await logVoiceFailure(label, { url, phase: 'http', status: response.status, body: detail })
    const rejected = response.status === 400 || response.status === 401 || response.status === 403
    throw new VoiceRuntimeError(rejected ? 'invalid_request' : label === 'transcription' ? 'no_speech' : 'operation_failed')
  }
  return response
}

function facts(modelId: string): LocalVoiceModelFacts {
  return LOCAL_VOICE_MODELS.find((model) => model.id === modelId)!
}

export async function getCloudSpeechStatus(signal?: AbortSignal): Promise<LocalVoiceStatus> {
  checkAbort(signal)
  const config = await readConfig()
  const ready = isSpeechReady(config.tts) && Boolean(trimmed(config.tts?.voice) ?? config.tts?.voices?.length)
  return ready ? { status: 'ready' } : { status: 'not_installed', reason: 'model_required' }
}

export async function getCloudTranscriptionStatus(signal?: AbortSignal): Promise<LocalVoiceStatus> {
  checkAbort(signal)
  const config = await readConfig()
  return isTranscriptionReady(config.asr) ? { status: 'ready' } : { status: 'not_installed', reason: 'model_required' }
}

async function openAiSpeech(
  input: { text: string; outputFormat?: string; abortSignal?: AbortSignal; speed?: number },
  config: SpeechEndpointConfig,
  voice: string
): Promise<Uint8Array> {
  const responseFormat = trimmed(input.outputFormat) ?? trimmed(config.responseFormat) ?? 'wav'
  const response = await request(
    endpointUrl(trimmed(config.baseUrl)!, SPEECH_ENDPOINT),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(config.apiKey) },
      body: JSON.stringify({
        model: trimmed(config.model),
        input: input.text,
        voice,
        response_format: responseFormat,
        speed: clampSpeed(input.speed ?? config.speed)
      })
    },
    input.abortSignal,
    'speech'
  )
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    await logVoiceFailure('speech', { phase: 'content-type', contentType })
    throw new VoiceRuntimeError('operation_failed')
  }
  return new Uint8Array(await response.arrayBuffer())
}

async function dashscopeSpeech(
  input: { text: string; outputFormat?: string; abortSignal?: AbortSignal; speed?: number },
  config: SpeechEndpointConfig,
  voice: string
): Promise<Uint8Array> {
  const format = trimmed(input.outputFormat) ?? trimmed(config.format) ?? trimmed(config.responseFormat) ?? 'wav'
  const payload = {
    model: trimmed(config.model),
    input: {
      text: input.text,
      voice,
      format,
      sample_rate: config.sampleRate ?? 24_000
    },
    parameters: {
      rate: clampSpeed(input.speed ?? config.speed)
    }
  }
  const response = await request(
    dashscopeUrl(trimmed(config.baseUrl)!, DASHSCOPE_TTS_PATH),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(config.apiKey) },
      body: JSON.stringify(payload)
    },
    input.abortSignal,
    'speech'
  )
  const body = (await response.json().catch(() => undefined)) as
    | { output?: { audio?: { url?: string; data?: string } } }
    | undefined
  const audio = body?.output?.audio
  const inline = trimmed(audio?.data)
  if (inline) return new Uint8Array(Buffer.from(inline, 'base64'))
  const url = trimmed(audio?.url)
  if (!url) {
    await logVoiceFailure('speech', { phase: 'parse', body: JSON.stringify(body).slice(0, 800) })
    throw new VoiceRuntimeError('operation_failed')
  }
  const download = await request(url, { method: 'GET' }, input.abortSignal, 'speech')
  const bytes = new Uint8Array(await download.arrayBuffer())
  if (!bytes.byteLength) await logVoiceFailure('speech', { phase: 'download', url, status: download.status })
  return bytes
}

// --- streaming (Bailian SSE) -------------------------------------------------
// Measured 2026-12-10 against cosyvoice-v3-flash / longanyang: the SSE endpoint sends its
// first byte after ~3 s while the complete 1000-char clip needs ~112 s, so read-aloud can
// start playing almost immediately instead of waiting for the whole file. Each `data:` event
// carries base64 signed 16-bit little-endian mono PCM (~4000 frames, ~0.167 s at 24 kHz).
const DASHSCOPE_PCM_SAMPLE_RATE = 24_000
const DASHSCOPE_PCM_CHANNELS = 1
const PCM_FALLBACK_CHUNK_FRAMES = 4_000

function pcm16ToSamples(base64: string): Float32Array {
  const bytes = Buffer.from(base64, 'base64')
  const frames = Math.floor(bytes.byteLength / 2)
  const samples = new Float32Array(frames)
  for (let index = 0; index < frames; index += 1) {
    const value = bytes.readInt16LE(index * 2)
    samples[index] = value < 0 ? value / 32_768 : value / 32_767
  }
  return samples
}

/** Streams PCM frames straight out of the SSE body; the caller starts playing on the first frame. */
async function* dashscopePcmFrames(
  input: { text: string; speed?: number; signal?: AbortSignal },
  config: SpeechEndpointConfig,
  voice: string
): AsyncGenerator<Float32Array> {
  const response = await request(
    dashscopeUrl(trimmed(config.baseUrl)!, DASHSCOPE_TTS_PATH),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-DashScope-SSE': 'enable',
        ...authHeaders(config.apiKey)
      },
      body: JSON.stringify({
        model: trimmed(config.model),
        input: {
          text: input.text,
          voice,
          format: 'pcm',
          sample_rate: config.sampleRate ?? DASHSCOPE_PCM_SAMPLE_RATE
        },
        parameters: { rate: clampSpeed(input.speed ?? config.speed) }
      })
    },
    input.signal,
    'speech'
  )
  const body = response.body
  if (!body) throw new VoiceRuntimeError('operation_failed')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload) continue
        let event: { output?: { audio?: { data?: string } } } | undefined
        try {
          event = JSON.parse(payload) as { output?: { audio?: { data?: string } } }
        } catch {
          continue
        }
        const chunk = trimmed(event?.output?.audio?.data)
        if (chunk) yield pcm16ToSamples(chunk)
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/** Minimal 16-bit PCM WAV reader used when the endpoint has no SSE support at all. */
function decodePcmWav(audio: Uint8Array):
  | { sampleRate: number; samples: Float32Array }
  | undefined {
  if (audio.byteLength < 44) return undefined
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
  const tag = (offset: number) =>
    String.fromCharCode(audio[offset]!, audio[offset + 1]!, audio[offset + 2]!, audio[offset + 3]!)
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined
  let offset = 12
  let sampleRate = 0
  let channels = 0
  let bits = 0
  let dataOffset = 0
  let dataBytes = 0
  while (offset + 8 <= audio.byteLength) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    const payload = offset + 8
    if (id === 'fmt ' && size >= 16) {
      channels = view.getUint16(payload + 2, true)
      sampleRate = view.getUint32(payload + 4, true)
      bits = view.getUint16(payload + 14, true)
    } else if (id === 'data') {
      dataOffset = payload
      dataBytes = Math.min(size, Math.max(0, audio.byteLength - payload))
    }
    offset = payload + size + (size % 2)
  }
  if (!sampleRate || channels !== 1 || bits !== 16 || dataBytes < 2) return undefined
  const frames = Math.floor(dataBytes / 2)
  const samples = new Float32Array(frames)
  for (let index = 0; index < frames; index += 1) {
    const value = view.getInt16(dataOffset + index * 2, true)
    samples[index] = value < 0 ? value / 32_768 : value / 32_767
  }
  return { sampleRate, samples }
}

/**
 * Declaring `text -> pcm-stream` is what makes the read-aloud path ask for streaming at all
 * (`VoiceSessionService` checks the declared capabilities). Bailian streams for real; plain
 * OpenAI-compatible endpoints synthesize the clip and are sliced afterwards, so they keep working.
 */
export const cloudStreamingSpeech: SpeechOperation = {
  input: SpeechInputKind.Text,
  output: SpeechOutputKind.PcmStream,
  start(input, options, signal) {
    const controller = new AbortController()
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    let cancelled = false
    let settle: () => void = () => undefined
    const closed = new Promise<void>((resolve) => {
      settle = resolve
    })

    const preparation = (async () => {
      checkAbort(lifetime)
      const config = await readConfig()
      const tts = config.tts
      if (!isSpeechReady(tts) || !tts) throw new VoiceRuntimeError('model_required')
      const voice = trimmed(options.voice) ?? trimmed(tts.voice) ?? trimmed(tts.voices?.[0]?.id)
      if (!voice) throw new VoiceRuntimeError('voice_unavailable')
      await logVoiceFailure('speech', {
        phase: 'enter',
        voice,
        chars: input.text.length,
        transport: 'stream',
        protocol: protocolFor(config, tts)
      })
      return { config, tts, voice }
    })()

    const output = preparation.then(async ({ config, tts, voice }) => {
      if (protocolFor(config, tts) === 'dashscope') {
        const format = {
          sampleRate: tts.sampleRate ?? DASHSCOPE_PCM_SAMPLE_RATE,
          channels: DASHSCOPE_PCM_CHANNELS
        }
        return {
          kind: SpeechOutputKind.PcmStream,
          format,
          chunks: {
            async *[Symbol.asyncIterator]() {
              let frames = 0
              try {
                for await (const samples of dashscopePcmFrames(
                  { text: input.text, speed: options.speed, signal: lifetime },
                  tts,
                  voice
                )) {
                  if (cancelled) return
                  yield { startFrame: frames, samples } as SpeechPcmChunk
                  frames += samples.length
                }
                await logVoiceFailure('speech', {
                  phase: 'stream_end',
                  frames,
                  voice,
                  protocol: 'dashscope'
                })
              } finally {
                settle()
              }
            }
          }
        }
      }

      const audio = await openAiSpeech(
        { text: input.text, outputFormat: 'wav', abortSignal: lifetime },
        tts,
        voice
      )
      const decoded = decodePcmWav(audio)
      if (!decoded) throw new VoiceRuntimeError('invalid_audio')
      return {
        kind: SpeechOutputKind.PcmStream,
        format: { sampleRate: decoded.sampleRate, channels: 1 },
        chunks: {
          async *[Symbol.asyncIterator]() {
            try {
              for (let offset = 0; offset < decoded.samples.length; offset += PCM_FALLBACK_CHUNK_FRAMES) {
                if (cancelled) return
                yield {
                  startFrame: offset,
                  samples: decoded.samples.subarray(offset, offset + PCM_FALLBACK_CHUNK_FRAMES)
                } as SpeechPcmChunk
              }
            } finally {
              settle()
            }
          }
        }
      }
    })

    void output.catch(() => settle())
    return {
      output,
      completed: closed,
      closed,
      cancel: async () => {
        cancelled = true
        controller.abort()
        await closed
      }
    }
  }
}

export function createCloudSpeechModel(options: SpeechOptions): SpeechModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'cloud-voice',
    modelId: CLOUD_TTS_MODEL_ID,
    async doGenerate(input) {
      await logVoiceFailure('speech', { phase: 'enter', voice: options.voice, chars: input.text?.length ?? 0 })
      checkAbort(input.abortSignal)
      const config = await readConfig()
      const tts = config.tts
      if (!isSpeechReady(tts) || !tts) throw new VoiceRuntimeError('model_required')
      const voice = trimmed(options.voice) ?? trimmed(tts.voice) ?? trimmed(tts.voices?.[0]?.id)
      if (!voice) throw new VoiceRuntimeError('voice_unavailable')
      const audio =
        protocolFor(config, tts) === 'dashscope'
          ? await dashscopeSpeech(
              { text: input.text, outputFormat: input.outputFormat, abortSignal: input.abortSignal, speed: options.speed },
              tts,
              voice
            )
          : await openAiSpeech({ text: input.text, outputFormat: input.outputFormat, abortSignal: input.abortSignal }, tts, voice)
      checkAbort(input.abortSignal)
      await logVoiceFailure('speech', { phase: 'audio', bytes: audio.byteLength, voice, protocol: protocolFor(config, tts) })
      if (!audio.byteLength) throw new VoiceRuntimeError('invalid_audio')
      return { audio, warnings: [], response: { timestamp: new Date(), modelId: CLOUD_TTS_MODEL_ID } }
    }
  }
}

async function dashscopeTranscription(
  input: { audio: Uint8Array; mediaType?: string; abortSignal?: AbortSignal },
  config: TranscriptionEndpointConfig
): Promise<string> {
  const bytes = Uint8Array.from(input.audio)
  if (bytes.byteLength > DASHSCOPE_MAX_AUDIO_BYTES) throw new VoiceRuntimeError('invalid_audio')
  const mediaType = baseMediaType(input.mediaType)
  const dataUri = `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`
  const response = await request(
    dashscopeUrl(trimmed(config.baseUrl)!, DASHSCOPE_ASR_PATH),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(config.apiKey) },
      body: JSON.stringify({
        model: trimmed(config.model),
        input: { messages: [{ role: 'user', content: [{ audio: dataUri }] }] },
        parameters: { asr_options: { enable_itn: true } }
      })
    },
    input.abortSignal,
    'transcription'
  )
  const body = (await response.json().catch(() => undefined)) as
    | { output?: { choices?: { message?: { content?: unknown } }[]; text?: unknown } }
    | undefined
  const chunks: string[] = []
  for (const choice of body?.output?.choices ?? []) {
    const content = choice?.message?.content
    if (typeof content === 'string') chunks.push(content)
    else if (Array.isArray(content))
      for (const part of content as { text?: unknown }[])
        if (typeof part?.text === 'string') chunks.push(part.text)
  }
  if (!chunks.length && typeof body?.output?.text === 'string') chunks.push(body.output.text)
  const text = chunks.join('').trim()
  if (!text) {
    await logVoiceFailure('transcription', { phase: 'parse', body: JSON.stringify(body).slice(0, 800) })
    throw new VoiceRuntimeError('no_speech')
  }
  return text
}

export function createCloudTranscriptionModel(options: TranscriptionOptions): TranscriptionModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'cloud-voice',
    modelId: CLOUD_ASR_MODEL_ID,
    async doGenerate(input) {
      checkAbort(input.abortSignal)
      const config = await readConfig()
      const asr = config.asr
      if (!isTranscriptionReady(asr) || !asr) throw new VoiceRuntimeError('model_required')
      if (!(input.audio instanceof Uint8Array) || !input.audio.byteLength)
        throw new VoiceRuntimeError('invalid_audio')
      const language = languageSubtag(options.language) ?? trimmed(asr.language)
      let text: string
      if (protocolFor(config, asr) === 'dashscope') {
        text = await dashscopeTranscription(
          { audio: input.audio, mediaType: input.mediaType, abortSignal: input.abortSignal },
          asr
        )
      } else {
        const mediaType = input.mediaType ?? 'audio/webm'
        const bytes = Uint8Array.from(input.audio)
        const form = new FormData()
        form.append('file', new Blob([bytes.buffer as ArrayBuffer], { type: mediaType }), audioFileName(mediaType))
        form.append('model', trimmed(asr.model)!)
        form.append('response_format', 'json')
        if (language) form.append('language', language)
        const response = await request(
          endpointUrl(trimmed(asr.baseUrl)!, TRANSCRIPTION_ENDPOINT),
          { method: 'POST', headers: authHeaders(asr.apiKey), body: form },
          input.abortSignal,
          'transcription'
        )
        const payload = (await response.json().catch(() => undefined)) as
          | { text?: unknown; language?: unknown }
          | undefined
        text = typeof payload?.text === 'string' ? payload.text.trim() : ''
      }
      checkAbort(input.abortSignal)
      if (!text) throw new VoiceRuntimeError('no_speech')
      return {
        text,
        segments: [],
        language,
        durationInSeconds: 0,
        warnings: [],
        response: { timestamp: new Date(), modelId: CLOUD_ASR_MODEL_ID }
      }
    }
  }
}

export interface CloudVoiceSettings {
  protocol: CloudProtocol
  baseUrl: string
  apiKey: string
  ttsModel: string
  ttsVoice: string
  asrModel: string
}

/** Flat view of cloud-voice.json for the settings form. */
export async function getCloudVoiceSettings(): Promise<CloudVoiceSettings> {
  const config = await readConfig()
  const tts = config.tts
  const asr = config.asr
  const protocol = protocolFor(config, tts ?? asr)
  return {
    protocol,
    baseUrl: trimmed(tts?.baseUrl) ?? trimmed(asr?.baseUrl) ?? '',
    apiKey: trimmed(tts?.apiKey) ?? trimmed(asr?.apiKey) ?? '',
    ttsModel: trimmed(tts?.model) ?? '',
    ttsVoice: trimmed(tts?.voice) ?? '',
    asrModel: trimmed(asr?.model) ?? ''
  }
}

/** Writes both sections so the settings form stays the single source of truth. */
export async function saveCloudVoiceSettings(settings: CloudVoiceSettings): Promise<void> {
  const baseUrl = trimmed(settings.baseUrl) ?? ''
  const apiKey = trimmed(settings.apiKey) ?? ''
  // 保留已有 voice：表单里的 ttsVoice 可能是打开设置时拍的快照，
  // 用户后来用「朗读语音」换过音色，直接拿表单值写回会把选择覆盖回去。
  const previous = await readConfig()
  const keptVoice = trimmed(previous.tts?.voice) ?? trimmed(settings.ttsVoice) ?? ''
  const value: CloudVoiceConfig = {
    protocol: settings.protocol,
    tts: {
      baseUrl,
      apiKey,
      model: trimmed(settings.ttsModel) ?? '',
      voice: keptVoice,
      format: 'wav',
      sampleRate: 24_000
    },
    asr: { baseUrl, apiKey, model: trimmed(settings.asrModel) ?? '' }
  }
  await writeFile(candidatePaths()[0], `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  cached = undefined
  // 只在当前音色偏好真的失效（不在可选列表里）时才清，否则保留用户选的音色。
  // 以前这里无条件清空，导致改任何一个选项都会把「朗读语音」重置掉。
  try {
    const preference = application.get('PreferenceService')
    const chosen = await preference.get('feature.voice.speech.voice_id')
    const available = configuredVoices(value, value.tts).map((voice) => voice.id)
    if (typeof chosen !== 'string' || !chosen || !available.includes(chosen)) {
      await preference.set('feature.voice.speech.voice_id', '')
      await logVoiceFailure('cloud-config', { phase: 'voice-reset', chosen: chosen ?? '', available: available.length })
    }
  } catch {
    // preference 服务未就绪时忽略
  }
  await logVoiceFailure('cloud-config', { phase: 'saved', path: candidatePaths()[0], apiKeyLength: apiKey.length })
}

/** Synthesizes a short phrase so the settings form can prove the credentials work. */
export async function testCloudSpeech(): Promise<{ ok: boolean; message?: string }> {
  const config = await readConfig()
  const tts = config.tts
  if (!tts || !isSpeechReady(tts)) return { ok: false, message: 'missing_base_url_or_model' }
  const voice = trimmed(tts.voice)
  if (!voice) return { ok: false, message: 'missing_voice' }
  try {
    const audio =
      protocolFor(config, tts) === 'dashscope'
        ? await dashscopeSpeech({ text: '语音测试', speed: 1 }, tts, voice)
        : await openAiSpeech({ text: '语音测试' }, tts, voice)
    return audio.byteLength > 0 ? { ok: true } : { ok: false, message: 'empty_audio' }
  } catch (error) {
    return { ok: false, message: error instanceof VoiceRuntimeError ? error.reason : 'operation_failed' }
  }
}

export const cloudSpeechDefinition: SpeechModelDefinition = {
  id: CLOUD_TTS_MODEL_ID,
  adapterId: 'cloud-http',
  support: (_environment: VoiceEnvironment) => VoiceModelSupport.Supported,
  describe: () => ({ ...facts(CLOUD_TTS_MODEL_ID), localeSelection: null, resourceOperations: [] }),
  status: (_options, signal) => getCloudSpeechStatus(signal),
  // 2026-12-11：云端朗读不再注册流式（PcmStream）实现。实测流式路径在渲染进程侧不出声、
  // 不报错、播放条卡在「加载中」，而 12-10 验证过出声走的是非流式路径（整段 WAV → 播放器）。
  // 非流式仍然支持长文本：切段、并发、缓存都在本机桥里做。等流式真正验收通过再打开。
  speechOperations: [completeSpeechOperation(createCloudSpeechModel)],
  voices: async (signal) => {
    checkAbort(signal)
    const config = await readConfig()
    return configuredVoices(config, config.tts)
  },
  getDefaultVoice: async (language, signal) => {
    checkAbort(signal)
    const config = await readConfig()
    const voices = configuredVoices(config, config.tts)
    if (!voices.length) return null
    if (!language) return voices[0]
    return voices.find((voice) => voice.locale.toLowerCase() === language.toLowerCase()) ?? voices[0]
  }
}

export const cloudTranscriptionDefinition: TranscriptionModelDefinition = {
  id: CLOUD_ASR_MODEL_ID,
  adapterId: 'cloud-http',
  support: (_environment: VoiceEnvironment) => VoiceModelSupport.Supported,
  describe: () => ({
    ...facts(CLOUD_ASR_MODEL_ID),
    localeSelection: { defaultLocale: CLOUD_ASR_DEFAULT_LOCALE },
    resourceOperations: []
  }),
  status: (_options, signal) => getCloudTranscriptionStatus(signal),
  transcriptionOperations: [completeTranscriptionOperation(createCloudTranscriptionModel)],
  locales: async (signal) => {
    checkAbort(signal)
    const config = await readConfig()
    if (!isTranscriptionReady(config.asr)) return { supported: [], installed: [] }
    return { supported: [...CLOUD_ASR_LOCALES], installed: [...CLOUD_ASR_LOCALES] }
  }
}
