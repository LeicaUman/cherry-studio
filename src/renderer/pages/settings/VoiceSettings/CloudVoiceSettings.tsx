import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@cherrystudio/ui'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import { voiceService } from '@renderer/services/voice'

type CloudProtocol = 'openai' | 'dashscope'

interface CloudVoiceSettingsState {
  protocol: CloudProtocol
  baseUrl: string
  apiKey: string
  ttsModel: string
  ttsVoice: string
  asrModel: string
}

// 只列实测存在的模型（2026-12-10 用真实 key 逐个验证）：
//   cosyvoice-v2 / wqen-tts 实测 404 Model not exist，已从下拉移除
const TTS_MODELS = ['cosyvoice-v3-flash', 'cosyvoice-v3-plus', 'qwen3-tts-flash']
// 实测能拿到音频的 20 个音色；桥按音色名分派上游，模型字段不参与路由
const TTS_VOICES = [
  'longanyang',
  'Cherry', 'Serena', 'Ethan', 'Chelsie', 'Dylan', 'Jada', 'Sunny',
  'Nofish', 'Katerina', 'Elias', 'Li', 'Marcus', 'Roy', 'Peter',
  'Rocky', 'Kiki', 'Eric', 'Jennifer', 'Ryan'
]
// paraformer-v2 / qwen-audio-asr 未实测，先不列，避免又出现“选了就不工作”
const ASR_MODELS = ['qwen3-asr-flash']

const EMPTY: CloudVoiceSettingsState = {
  protocol: 'openai',
  baseUrl: 'https://dashscope.aliyuncs.com',
  apiKey: '',
  ttsModel: 'cosyvoice-v3-flash',
  ttsVoice: 'longanyang',
  asrModel: 'qwen3-asr-flash'
}

type Feedback = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'ok' } | { kind: 'error'; detail: string }

/**
 * Cloud speech (Aliyun Bailian / any OpenAI-compatible endpoint) credentials form.
 * Values are persisted by the main process into `cloud-voice.json`; the adapter reads that file on each call.
 */
export function CloudVoiceSettings() {
  const { t } = useTranslation()
  const [value, setValue] = useState<CloudVoiceSettingsState>(EMPTY)
  const [feedback, setFeedback] = useState<Feedback>({ kind: 'idle' })
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void voiceService
      .getCloudVoiceSettings()
      .then((settings) => {
        if (cancelled) return
        setValue({ ...settings, protocol: settings.protocol as CloudProtocol })
        setLoaded(true)
      })
      .catch(() => setLoaded(true))
    return () => {
      cancelled = true
    }
  }, [])

  // 边填边存：不再依赖用户点「保存」，否则填完直接点试听会拿到空 key。
  useEffect(() => {
    if (!loaded) return
    const timer = setTimeout(() => {
      void voiceService
        .saveCloudVoiceSettings(value)
        .then(() => setFeedback({ kind: 'saved' }))
        .catch((error: unknown) =>
          setFeedback({ kind: 'error', detail: error instanceof Error ? error.message : String(error) })
        )
    }, 600)
    return () => clearTimeout(timer)
  }, [loaded, value])

  const update = (patch: Partial<CloudVoiceSettingsState>) => setValue((current) => ({ ...current, ...patch }))

  const save = async () => {
    setFeedback({ kind: 'saving' })
    try {
      await voiceService.saveCloudVoiceSettings(value)
      setFeedback({ kind: 'saved' })
    } catch (error) {
      setFeedback({ kind: 'error', detail: error instanceof Error ? error.message : String(error) })
    }
  }

  const test = async () => {
    setFeedback({ kind: 'saving' })
    try {
      // 先落盘再测：否则测的是上一次保存的配置，容易误判成 key 不对。
      await voiceService.saveCloudVoiceSettings(value)
      const result = await voiceService.testCloudVoice()
      setFeedback(result.ok ? { kind: 'ok' } : { kind: 'error', detail: result.message ?? 'failed' })
    } catch (error) {
      setFeedback({ kind: 'error', detail: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <SettingGroup>
      <SettingTitle>{t('settings.voice.cloud.title')}</SettingTitle>
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.protocol')}</SettingRowTitle>
        <Select value={value.protocol} onValueChange={(protocol) => update({ protocol: protocol as CloudProtocol })}>
          <SelectTrigger variant="ghost" size="sm" className={settingsControlClasses.select}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="openai">{t('settings.voice.cloud.protocol_openai')}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.base_url')}</SettingRowTitle>
        <Input
          className="w-[420px] max-w-full"
          value={value.baseUrl}
          placeholder="https://dashscope.aliyuncs.com"
          onChange={(event) => update({ baseUrl: event.target.value })}
        />
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.api_key')}</SettingRowTitle>
        <Input
          className="w-[420px] max-w-full"
          type="password"
          value={value.apiKey}
          placeholder="sk-..."
          onChange={(event) => update({ apiKey: event.target.value })}
        />
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.tts_model')}</SettingRowTitle>
        <Select value={value.ttsModel} onValueChange={(ttsModel) => update({ ttsModel })}>
          <SelectTrigger variant="ghost" size="sm" className={settingsControlClasses.select}>
            <SelectValue placeholder="cosyvoice-v3-flash" />
          </SelectTrigger>
          <SelectContent>
            {TTS_MODELS.map((model) => (
              <SelectItem key={model} value={model}>
                {model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.tts_voice')}</SettingRowTitle>
        <Select value={value.ttsVoice} onValueChange={(ttsVoice) => update({ ttsVoice })}>
          <SelectTrigger variant="ghost" size="sm" className={settingsControlClasses.select}>
            <SelectValue placeholder="longanyang" />
          </SelectTrigger>
          <SelectContent>
            {TTS_VOICES.map((voice) => (
              <SelectItem key={voice} value={voice}>
                {voice}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.asr_model')}</SettingRowTitle>
        <Select value={value.asrModel} onValueChange={(asrModel) => update({ asrModel })}>
          <SelectTrigger variant="ghost" size="sm" className={settingsControlClasses.select}>
            <SelectValue placeholder="qwen3-asr-flash" />
          </SelectTrigger>
          <SelectContent>
            {ASR_MODELS.map((model) => (
              <SelectItem key={model} value={model}>
                {model}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap items-center gap-3">
        <Button onClick={() => void save()} disabled={feedback.kind === 'saving'}>
          {t('settings.voice.cloud.save')}
        </Button>
        <Button variant="secondary" onClick={() => void test()} disabled={feedback.kind === 'saving'}>
          {t('settings.voice.cloud.test')}
        </Button>
        <span role="status" className="text-sm text-muted-foreground">
          {feedback.kind === 'saving'
            ? t('common.loading')
            : feedback.kind === 'saved'
              ? t('settings.voice.cloud.saved')
              : feedback.kind === 'ok'
                ? t('settings.voice.cloud.test_ok')
                : feedback.kind === 'error'
                  ? `${t('settings.voice.cloud.test_failed')}：${feedback.detail}`
                  : ''}
        </span>
      </SettingRow>
    </SettingGroup>
  )
}

export default CloudVoiceSettings
