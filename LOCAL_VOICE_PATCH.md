# Cherry Studio 自用语音补丁 · 维护手册

> 给「下一个人/AI」看的操作手册。目标：**上游发新版后，用最少步骤把两个语音功能重新打上去**。
> 维护人：LeicaUman ｜ 最后更新：2026-12-08（基线 v2.2.7）

---

## 0. 一句话背景

Cherry Studio 桌面版（v2.x）的语音模块只有本地模型（Windows SAPI / FunASR / Qwen3-ASR / Kokoro / Qwen3-TTS），**没有云端 TTS/ASR 入口**。本补丁加了两样东西：

| 功能 | 模型 ID | 说明 |
|---|---|---|
| 云端语音合成 / 识别（OpenAI 兼容 + 阿里百炼原生） | `cloud-voice::openai-tts` / `cloud-voice::openai-asr` | 配置文件驱动，不写进设置 UI |
| Edge 在线神经音色朗读（替代 Windows 慧慧） | `cloud-voice::edge-tts` | 免 key，14 个音色 |

上游相关 issue（都还 OPEN，说明官方没做）：#14018（aiCore 缺 generateSpeech/generateTranscription）、#13826（插件系统 ASR+TTS）、#15382（桌面语音输入）、#12069 音频输入。

---

## 1. 仓库与分支

```
origin   = https://github.com/LeicaUman/cherry-studio   （公开 fork，只自用，不提 PR）
upstream = https://github.com/CherryHQ/cherry-studio
工作分支  = local/2026-12-08-cloud-voice
本地稀疏克隆 = C:\My Apps\CherryVoice   （--filter=blob:none --sparse，只检出 src/.github/根文件）
```

> 公开仓 + patches 对外可见：**不要**把真实路径、用户名、token、私人备注写进代码或 commit。

---

## 2. 改了哪些文件（10 个）

| 文件 | 作用 |
|---|---|
| `src/main/ai/voice/localAdapters/edgeTts.ts`（新增） | Edge 朗读 WebSocket 客户端 + `Sec-MS-GEC` **v2** token + 14 音色 |
| `src/main/ai/voice/localAdapters/edgeAudio.ts`（新增） | 宽松 Opus/WebM → 24k 单声道 16-bit WAV 解码器 |
| `src/main/ai/voice/localAdapters/cloud.ts`（新增） | 云端 TTS/ASR 适配器（OpenAI 兼容 + 百炼原生）+ 失败日志 |
| `src/main/ai/voice/localAdapters.ts` | 把上面三个 definition 注册进 `speechDefinitions` / `transcriptionDefinitions` |
| `src/shared/ai/localVoice.ts` | 三个模型 id 常量 + `LOCAL_VOICE_MODEL_IDS` + 联合类型 + `LOCAL_VOICE_MODELS` 条目 |
| `src/shared/ipc/schemas/voice.ts` | 把 id 加进三处 zod 枚举（`asrModelId` / `speechInput.modelId` / `speechModelId`） |
| `src/renderer/pages/settings/VoiceSettings/VoiceSettings.tsx` | `MODEL_LABEL_KEYS` 补键（`Record<LocalVoiceModelId,string>` 少键会编译失败） |
| `src/renderer/i18n/locales/zh-cn.json` / `en-us.json` | `settings.voice.model.cloud_asr/cloud_tts/edge_tts` 标签 |
| `.github/workflows/local-voice-build.yml`（新增） | 手动触发的 Windows 打包流水线（portable + setup，上传 artifact） |

**没有改**：`VoiceSessionService` 状态机、`decodeWebm.ts`（麦克风录音仍走它）、provider 层。

---

## 3. 跟版流程（上游发新版后照抄）

```powershell
cd "C:\My Apps\CherryVoice"

# 1) 取新 tag（tag 名按上游实际填）
git fetch --depth=1 upstream refs/tags/v2.2.8:refs/tags/v2.2.8

# 2) 只把「我们的提交」叠到新 tag 上；OLD_BASE 是我们当初的基线提交
#    先确认基线：git log --oneline 找到「上游 main 的最后一个提交」
git -c user.name=LeicaUman -c user.email=LeicaUman@users.noreply.github.com \
    rebase --onto v2.2.8 OLD_BASE

# 3) 强推（注意：--force-with-lease 在 remote-tracking 过期时会报 stale info，
#    这时要写死期望 sha）
git push --force-with-lease=local/2026-12-08-cloud-voice:<远端当前sha> \
    origin local/2026-12-08-cloud-voice

# 4) 触发构建（仓库设置里 workflow 文件必须在默认分支存在）
gh workflow run local-voice-build.yml --repo LeicaUman/cherry-studio `
   --ref local/2026-12-08-cloud-voice -f ref=local/2026-12-08-cloud-voice

# 5) 等结果 / 下载
gh run list --repo LeicaUman/cherry-studio --workflow local-voice-build.yml --limit 1
gh run download <runId> --repo LeicaUman/cherry-studio `
   -n cherry-studio-win-x64-cloud-voice -D "C:\My Apps\CherryVoice\_pkg"
```

**踩坑记录（别再试）**

| 坑 | 现象 | 正确做法 |
|---|---|---|
| `git rebase v2.2.x` 直接用 | 会连上游基线提交一起 replay（todo 里出现 base commit） | 必须 `rebase --onto <tag> <OLD_BASE>` |
| 工具中途被中断 | 残留 `.git/index.lock` + `rebase-merge`，`rebase --abort` 报 `could not move back to ...` | 先 `Remove-Item .git\index.lock`，再 `git rebase --abort` |
| `--force-with-lease` | `(stale info)` 推送被拒 | `--force-with-lease=<ref>:<期望sha>` 或先 `git fetch origin` |
| `gh` 不在 PATH | 命令找不到 | 用全路径 `C:\My Apps\Concat-Work\concat-toolchain\bin\gh.exe` |
| 本机 github.com:443 抖动 | `git push` 报 `Recv failure / timeout` | 重试循环；api 通就先用 `gh api` 做分支操作 |

---

## 4. 云端配置

**首选：设置 › 语音 › 底部「云端语音（API）」表单**（协议 / 接口地址 / API Key / TTS 模型 / 音色 / ASR 模型 + 保存 + 测试连通性）。
表单通过 IPC `ai.voice.cloud.get|set|test` 写入 `cloud-voice.json`（权限 600），**不需要手改 JSON**。

手改文件仍然可用（排障/批量导入时方便），查找顺序（第一个存在的生效）：
1. 环境变量 `CHERRY_CLOUD_VOICE_CONFIG`
2. `<userData>\cloud-voice.json`
3. `<userData>\Data\cloud-voice.json`
4. `%APPDATA%\CherryStudio\cloud-voice.json`
5. 安装目录（exe 同目录）
6. 当前工作目录

改完不用重启，下次朗读/听写自动生效。失败会写同目录 `cloud-voice-error.log`（含 status 和响应体）。

### 4.1 阿里百炼（protocol = dashscope）

```json
{
  "protocol": "dashscope",
  "tts": {
    "baseUrl": "https://dashscope.aliyuncs.com",
    "apiKey": "sk-xxx",
    "model": "cosyvoice-v3-flash",
    "voice": "longanyang",
    "format": "wav",
    "sampleRate": 24000
  },
  "asr": {
    "baseUrl": "https://dashscope.aliyuncs.com",
    "apiKey": "sk-xxx",
    "model": "qwen3-asr-flash"
  }
}
```

- TTS：`POST {root}/api/v1/services/audio/tts/SpeechSynthesizer` → 返回 `output.audio.url` → 二次下载
- ASR：`POST {root}/api/v1/services/aigc/multimodal-generation/generation`，音频用 `data:audio/webm;base64,...`（≤10 MB / ≤5 分钟）
- `baseUrl` 写 `.../compatible-mode/v1` 也行，内部会剥掉后缀再拼原生路径

### 4.2 任意 OpenAI 兼容（protocol = openai，默认）

```json
{
  "tts": { "baseUrl": "https://api.siliconflow.cn/v1", "apiKey": "sk-xxx",
           "model": "FunAudioLLM/CosyVoice2-0.5B", "voice": "FunAudioLLM/CosyVoice2-0.5B:alex",
           "responseFormat": "wav" },
  "asr": { "baseUrl": "https://api.siliconflow.cn/v1", "apiKey": "sk-xxx",
           "model": "FunAudioLLM/SenseVoiceSmall" }
}
```

- TTS：`POST {baseUrl}/audio/speech`（`response_format=wav`）
- ASR：`POST {baseUrl}/audio/transcriptions`（multipart）

> 不需要云端时，把 `cloudSpeechDefinition` / `cloudTranscriptionDefinition` 从
> `src/main/ai/voice/localAdapters.ts` 的两个数组里删掉即可（Edge 不受影响）。

---

## 5. Edge 语音：为什么这么写（别改坏）

微软 2026-10 换了锁：只有带 **`Sec-MS-GEC` v2 token** 的客户端才给 `101 Switching Protocols`。

- 算法：`<16 hex CS64 校验和>-<64 hex 加盐 SHA-256 摘要>`，按 `edge_tts/drm.py`(7.3.1) 用 BigInt 移植
- 请求头/参数：`TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4`、`Sec-MS-GEC-Version=2-143.0.3650.75`、`ConnectionId=<uuid>`
- 输出格式：**只接受** `webm-24khz-16bit-mono-opus` 或 `audio-24khz-{48,96}kbitrate-mono-mp3`
  （`riff-*` / `raw-*` / `ogg-*` 全部被拒：`Unsupported Edge output format`）
- 解码：**不能**用 `decodeWebm.ts`，它对 MediaRecorder 输出做了严格校验，Edge 的流会三条全中：
  `DocType == "webm\0"`、存在 `BlockGroup`+`DiscardPadding`、`codecDelay` 与 `preSkip` 不匹配 → `VOICE_AUDIO_INVALID`
  所以走 `edgeAudio.ts`（同样 mediabunny + opus-decoder，只做 demux/decode，输出 24k 单声道 WAV）

### 本地自测（不依赖客户端，用 bun）

```powershell
cd "C:\My Apps\CherryVoice\_stage"   # 目录可能已清理，按需重建
# 把 edgeTts.ts 里 token 段（const M = 0xffffffffn 到 // --- synthesis）抽成 token.part.ts
bun run .\probe.ts webm-24khz-16bit-mono-opus   # 期望 RESULT [...] OK bytes=xxxxx head=1a 45 df a3
```

**token 必须与参考实现逐位一致**：把 `Migushthe2nd/MsEdgeTTS` issue #44 里的 JS 参考实现存成 `ref.cjs`，
对同一 `unixSeconds` 比较 `generateSecMsGecV2` 输出，必须 `MATCH`。

---

## 6. 出包与安装

- 产物：`Cherry-Studio-<ver>-win-x64-portable.exe`（绿色）、`...-setup.exe`（安装）
- 桌面存放目录：`C:\Users\<user>\Desktop\CherryStudio-Edge语音版\`
- 未签名 → SmartScreen 拦一下：「更多信息 → 仍要运行」
- 覆盖安装（静默，安装目录含空格也没问题，**但 .cmd 里不能出现中文路径**，cmd 按 GBK 解析会把中文路径搞成乱码）：

```bat
"%TEMP%\cvsetup.exe" /S /D=C:\My Apps\Cherry Studio
```

- 校验是否真的换上了（比时间戳可靠）：

```powershell
findstr /M /C:"decodeEdgeAudio" "C:\My Apps\Cherry Studio\resources\app.asar"
# 退出码 0 = 命中
```

---

## 7. 验证清单（装完照做）

1. 设置 › 语音 › 文字朗读：模型下拉应有「Edge 在线语音（微软神经音色）」「云端语音合成 (OpenAI 兼容)」
2. 选 Edge + 晓晓，点「试听」→ 出声
3. 语音识别：下拉应有「云端语音识别 (OpenAI 兼容）」（需配好 cloud-voice.json）
4. 失败就看 `%APPDATA%\CherryStudio\cloud-voice-error.log`：
   - `phase: handshake status: 403` → token 算法或版本号过期
   - `phase: http status: 401` → apiKey 没填
   - `reason: invalid_audio` → 容器/解码问题（见第 5 节）

---

## 8. 变更日志

| 日期 | 基线 | 提交 | 内容 |
|---|---|---|---|
| 2026-12-08 | v2.2.6 | `6cbb102` 起 10 个提交 | 初版：百炼/OpenAI 兼容云端 TTS+ASR、Edge 神经音色、宽松解码器 |
| 2026-12-08 | **v2.2.7** | `5631c2b` | 上游发版，rebase 到 v2.2.7（语音模块零冲突），两个功能一起出包 |

---

## 9. 清理约定

任务结束要清：`_pkg`（产物，桌面留一份即可）、`_stage`（自测脚本）、`%TEMP%\cvswitch.*`、`%TEMP%\cvsetup.exe`、
计划任务 `CherryVoiceSwitch`、`cloud-voice-error.log`（排障完可删）。
**保留**：`C:\My Apps\CherryVoice` 稀疏克隆（105 MB，下次跟版要用）。
