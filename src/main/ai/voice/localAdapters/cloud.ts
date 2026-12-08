import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { SpeechModelV3, TranscriptionModelV3 } from '@ai-sdk/provider'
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
import type { LocalVoiceStatus, SpeechModelDefinition, TranscriptionModelDefinition } from '../voiceModelTypes'
import type { VoiceEnvironment } from '../voicePlatform'
import { checkAbort, VoiceRuntimeError } from '../VoiceRuntimeError'
import { completeSpeechOperation, completeTranscriptionOperation } from './sdkOperations'

/**
 * Cloud (OpenAI-compatible) speech endpoints.
 *
 * Configuration lives next to the app data in `cloud-voice.json` so no settings UI is required:
 *
 * {
 *   "tts": { "baseUrl": "https://api.siliconflow.cn/v1", "apiKey": "sk-...", "model": "FunAudioLLM/CosyVoice2-0.5B",
 *            "voice": "FunAudioLLM/CosyVoice2-0.5B:alex", "responseFormat": "wav", "speed": 1 },
 *   "asr": { "baseUrl": "https://api.siliconflow.cn/v1", "apiKey": "sk-...", "model": "FunAudioLLM/SenseVoiceSmall" }
 * }
 *
 * `baseUrl` may also be the full endpoint (`.../v1/audio/speech`); an empty `apiKey` is allowed for local gateways.
 */
export const CLOUD_CONFIG_FILE = 'cloud-voice.json'

const REQUEST_TIMEOUT_MS = 60_000
const SPEECH_ENDPOINT = 'audio/speech'
const TRANSCRIPTION_ENDPOINT = 'audio/transcriptions'

/** Locales offered by the cloud transcription model; the API only receives the language subtag. */
export const CLOUD_ASR_LOCALES = ['zh-CN', 'en-US', 'ja-JP', 'ko-KR'] as const
export const CLOUD_ASR_DEFAULT_LOCALE = 'zh-CN'

interface SpeechEndpointConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
  voice?: string
  voices?: readonly { id: string; name?: string; locale?: string }[]
  responseFormat?: string
  speed?: number
}

interface TranscriptionEndpointConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
  language?: string
}

interface CloudVoiceConfig {
  tts?: SpeechEndpointConfig
  asr?: TranscriptionEndpointConfig
}

let cached: { key: string; value: CloudVoiceConfig } | undefined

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
      if (cached?.key === key) return cached.value
      const parsed = JSON.parse(await readFile(path, 'utf8')) as CloudVoiceConfig
      const value = typeof parsed === 'object' && parsed !== null ? parsed : {}
      cached = { key, value }
      return value
    } catch {
      continue
    }
  }
  cached = undefined
  return {}
}

function trimmed(value: string | undefined): string | undefined {
  const result = value?.trim()
  return result ? result : undefined
}

/** Accepts either an API base (`https://host/v1`) or the already complete endpoint URL. */
function endpointUrl(baseUrl: string, endpoint: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  return base.endsWith(`/${endpoint}`) ? base : `${base}/${endpoint}`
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

function configuredVoices(config: SpeechEndpointConfig | undefined): LocalSpeechVoice[] {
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
  return id ? [{ id, name: id, locale: CLOUD_ASR_DEFAULT_LOCALE, languages: CLOUD_ASR_LOCALES }] : []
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

async function request(url: string, init: RequestInit, signal: AbortSignal | undefined, label: string): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(url, { ...init, signal: lifetime })
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new VoiceRuntimeError('timeout')
    throw error
  }
  if (!response.ok) {
    // Drain the body so the underlying socket can be reused, then surface a stable reason.
    await response.text().catch(() => '')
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
  return isSpeechReady(config.tts) ? { status: 'ready' } : { status: 'not_installed', reason: 'model_required' }
}

export async function getCloudTranscriptionStatus(signal?: AbortSignal): Promise<LocalVoiceStatus> {
  checkAbort(signal)
  const config = await readConfig()
  return isTranscriptionReady(config.asr) ? { status: 'ready' } : { status: 'not_installed', reason: 'model_required' }
}

export function createCloudSpeechModel(options: SpeechOptions): SpeechModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'cloud-voice',
    modelId: CLOUD_TTS_MODEL_ID,
    async doGenerate(input) {
      checkAbort(input.abortSignal)
      const config = await readConfig()
      const tts = config.tts
      if (!isSpeechReady(tts) || !tts) throw new VoiceRuntimeError('model_required')
      const voice = trimmed(options.voice) ?? trimmed(tts.voice)
      if (!voice) throw new VoiceRuntimeError('voice_unavailable')
      const responseFormat = trimmed(input.outputFormat) ?? trimmed(tts.responseFormat) ?? 'wav'
      const body = {
        model: trimmed(tts.model)!,
        input: input.text,
        voice,
        response_format: responseFormat,
        speed: clampSpeed(options.speed ?? tts.speed)
      }
      const response = await request(
        endpointUrl(trimmed(tts.baseUrl)!, SPEECH_ENDPOINT),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders(tts.apiKey) },
          body: JSON.stringify(body)
        },
        input.abortSignal,
        'speech'
      )
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('application/json')) throw new VoiceRuntimeError('operation_failed')
      const audio = new Uint8Array(await response.arrayBuffer())
      checkAbort(input.abortSignal)
      if (!audio.byteLength) throw new VoiceRuntimeError('invalid_audio')
      return { audio, warnings: [], response: { timestamp: new Date(), modelId: CLOUD_TTS_MODEL_ID } }
    }
  }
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
      const mediaType = input.mediaType ?? 'audio/webm'
      const bytes = Uint8Array.from(input.audio)
      const form = new FormData()
      form.append('file', new Blob([bytes.buffer as ArrayBuffer], { type: mediaType }), audioFileName(mediaType))
      form.append('model', trimmed(asr.model)!)
      form.append('response_format', 'json')
      const language = languageSubtag(options.language) ?? trimmed(asr.language)
      if (language) form.append('language', language)
      const response = await request(
        endpointUrl(trimmed(asr.baseUrl)!, TRANSCRIPTION_ENDPOINT),
        { method: 'POST', headers: authHeaders(asr.apiKey), body: form },
        input.abortSignal,
        'transcription'
      )
      const payload = (await response.json().catch(() => undefined)) as { text?: unknown; language?: unknown } | undefined
      checkAbort(input.abortSignal)
      const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
      if (!text) throw new VoiceRuntimeError('no_speech')
      return {
        text,
        segments: [],
        language: language ?? (typeof payload?.language === 'string' ? payload.language : undefined),
        durationInSeconds: 0,
        warnings: [],
        response: { timestamp: new Date(), modelId: CLOUD_ASR_MODEL_ID }
      }
    }
  }
}

export const cloudSpeechDefinition: SpeechModelDefinition = {
  id: CLOUD_TTS_MODEL_ID,
  adapterId: 'cloud-http',
  support: (_environment: VoiceEnvironment) => VoiceModelSupport.Supported,
  describe: () => ({ ...facts(CLOUD_TTS_MODEL_ID), localeSelection: null, resourceOperations: [] }),
  status: (_options, signal) => getCloudSpeechStatus(signal),
  speechOperations: [completeSpeechOperation(createCloudSpeechModel)],
  voices: async (signal) => {
    checkAbort(signal)
    return configuredVoices((await readConfig()).tts)
  },
  getDefaultVoice: async (language, signal) => {
    checkAbort(signal)
    const voices = configuredVoices((await readConfig()).tts)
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
