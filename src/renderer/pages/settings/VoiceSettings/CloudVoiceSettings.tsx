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

const EMPTY: CloudVoiceSettingsState = {
  protocol: 'dashscope',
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

  useEffect(() => {
    let cancelled = false
    void voiceService
      .getCloudVoiceSettings()
      .then((settings) => {
        if (!cancelled) setValue({ ...settings, protocol: settings.protocol as CloudProtocol })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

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
            <SelectItem value="dashscope">{t('settings.voice.cloud.protocol_dashscope')}</SelectItem>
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
        <Input
          className="w-[420px] max-w-full"
          value={value.ttsModel}
          placeholder="cosyvoice-v3-flash"
          onChange={(event) => update({ ttsModel: event.target.value })}
        />
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.tts_voice')}</SettingRowTitle>
        <Input
          className="w-[420px] max-w-full"
          value={value.ttsVoice}
          placeholder="longanyang"
          onChange={(event) => update({ ttsVoice: event.target.value })}
        />
      </SettingRow>
      <SettingDivider />
      <SettingRow className="flex-wrap gap-3">
        <SettingRowTitle>{t('settings.voice.cloud.asr_model')}</SettingRowTitle>
        <Input
          className="w-[420px] max-w-full"
          value={value.asrModel}
          placeholder="qwen3-asr-flash"
          onChange={(event) => update({ asrModel: event.target.value })}
        />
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
