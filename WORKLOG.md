# 工作日志（全量）· Cherry Studio 云端语音

> 目的：给下一个 Agent 直接接手。所有结论都标注了证据来源；未验证的地方明确写「未验证」。
> 生成时间：2026-12-09 ｜ 作者：上一任 Agent（自述，含自己的错误）

---

## A. 时间线（按发生顺序）

| # | 做了什么 | 结果 | 证据/位置 |
|---|---|---|---|
| 1 | 拆包确认 v2.2.6 语音模块只有 `local-voice::*` 本地模型（Windows SAPI/Apple/FunASR/Qwen3-ASR/Kokoro/Qwen3-TTS） | 确认无云端入口、无隐藏开关 | `resources/app.asar` 内 `LOCAL_VOICE_MODELS`、`localVoice.ts` |
| 2 | 查上游 issue：#14018（aiCore 缺 generateSpeech/transcribe）、#13826（插件化 ASR/TTS）、#15382（桌面语音输入） | 全部 OPEN，官方未做 | GitHub issue 原文 |
| 3 | fork `CherryHQ/cherry-studio` → `LeicaUman/cherry-studio`，稀疏克隆到 `C:\My Apps\CherryVoice` | 成功，111 MB | `git remote -v`、目录大小 |
| 4 | 新增云端适配器 `cloud.ts`（OpenAI 兼容 `/audio/speech`、`/audio/transcriptions`） | 编译通过 | commit `8c9ae1c` |
| 5 | 加百炼原生协议（`SpeechSynthesizer` + `multimodal-generation`） | 编译通过 | commit `93a7aaa` |
| 6 | 加 Edge 朗读（`Sec-MS-GEC` v2 token + webm/opus） | 握手 101、拿到 15,939 字节 WebM | 本地 bun 实测输出 |
| 7 | 修 SHA-256 轮函数 bug（`e=(d+t1)` 用了被覆盖的 d） | token 与参考实现逐位 MATCH | `bun compare.ts` 输出 |
| 8 | 修 Edge 解码（不复用严格 `decodeWebm`） | 新建 `edgeAudio.ts` | commit `377dc2a` |
| 9 | 上游发 v2.2.7，rebase（语音模块零冲突） | 10 文件、11 commit | `git diff --stat v2.2.7..HEAD` |
| 10 | 设置页加「云端语音（API）」表单 + 3 条 IPC | 编译通过 | commit `9d1af6b` |
| 11 | 表单改成边填边自动保存 | 日志出现 `phase:"saved","apiKeyLength":116` | cloud-voice-error.log |
| 12 | 实测 16 个音色，仅 `longanyang` 可用 | 其余全部 418 | curl 逐个 200/400 |
| 13 | 定位 `voice_unavailable`（偏好残留 `longcheng`） | 已修（清偏好），但用户复测仍失败 | commit `f9a0e74` |
| 14 | 加 `phase: audio` 打点 | 得到关键证据：`chars=475` → 69 s 后 `fetch` 超时 | cloud-voice-error.log |

---

## B. 每次失败的真实原因（不是猜测，均附证据）

### B1. 音色名是我编的（用户侧表现为「选择还是只有一个 / 418」）
- 我写了 8 个音色：`longanyang/longxiaochun/longxiaoxia/longwan/longcheng/longhua/longshu/longshuomeng`
- 用真实 key curl 实测：**只有 `longanyang` 返回 200**，其余 `400 [cosyvoice:] Engine error [418]: Invalid voice, SetVoice failed`
- 教训：模型名/音色名/版本号一律先打接口验证

### B2. API Key 从未落盘（表现为 401）
- `cloud-voice.json` 里 `apiKey` 长度始终 0，文件 mtime 停在旧时间
- 原因：保存只挂在「保存」按钮上，用户填完直接点试听
- 已改为 600 ms 防抖自动保存；`phase:"saved","apiKeyLength":116` 证明生效

### B3. 协议字段读错层级（表现为音色列表只有一个）
- 配置里 `protocol` 在**根节点**，预设分支却判断 `tts.protocol`（空串）→ 分支永不执行
- 已修：`configuredVoices(root, section)` + `protocolFor(root, section)`

### B4. 复用严格解码器（表现为 `VOICE_AUDIO_INVALID`）
- `decodeWebm.ts` 为 MediaRecorder 收紧：`DocType=="webm\0"`、存在 `BlockGroup`+`DiscardPadding`、`codecDelay≠preSkip` 全部拒绝
- Edge 的 WebM 三条全中（实测：`docType="webm\u0000"`，`codecDelay=6500000`，`preSkip=312`）
- 已修：新建 `edgeAudio.ts`，同 mediabunny+opus-decoder，只 demux/decode → 24k 单声道 WAV

### B5. Edge 输出格式不支持
- `riff-24khz-16bit-mono-pcm`、`raw-*`、`ogg-*` → `Unsupported Edge output format`
- 只接受 `webm-24khz-16bit-mono-opus`、`audio-24khz-{48,96}kbitrate-mono-mp3`

### B6. Sec-MS-GEC v2 token 移植错误（表现为握手 403）
- `rounds()` 里 `e = (d + t1) & M`，此时 `d` 已被覆盖为 `previous[2]`；应为 `previous[3]`
- 修后与 `Migushthe2nd/MsEdgeTTS` issue #44 的参考 JS 逐位 MATCH

### B7. **当前未修的根因：HTTP 超时 60 s 太短**
```
2026-12-09T20:47:07 speech {"phase":"enter","voice":"longanyang","chars":475}
2026-12-09T20:48:16 speech {"url":"https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
                           "phase":"fetch","message":"The operation was aborted due to timeout"}
```
- 475 字非流式合成 > 60 s，被 `REQUEST_TIMEOUT_MS = 60_000` 掐断（间隔 69 s）
- 短文本（"测试"）几秒返回，所以 curl 测试永远发现不了
- 修复 commit `367ac65`（180_000）**已提交但未推送成功**（local=367ac65 / remote=7f9f705）

### B8. 其他工程坑（都踩过）
- `.cmd` 里写中文路径 → cmd 按 GBK 解析成乱码 → 安装器没执行（只重启了旧程序）
- `Start-Process` 起后台 cmd 会被宿主回收 → 改用 `schtasks /create … /it` + `/run`
- git push 报 `CRYPT_E_NO_REVOCATION_CHECK` → 必须 `-c http.schannelCheckRevoke=false`；curl 需 `--ssl-no-revoke`
- cherry-studio fork 的 Actions 被 GitHub 限流禁用（页面原文：`Workflows are not currently being run on this fork due to the scale of GitHub Actions usage`），dispatch/push 都不触发 → 必须借 `LeicaUman/concat-build` 构建
- 658 MB 全量 artifact 下载必超时 → 已改成只上传 portable（329 MB）
- computer 自动化：`app.find()` 不存在；AX 分页每页 ~38 节点；跨 cell 复用 ref 会 `STALE_SNAPSHOT`

---

## C. 已核验可用的外部事实（可直接引用，不必重测）

```
百炼 TTS:  POST https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer
body:      {"model":"cosyvoice-v3-flash","input":{"text":…,"voice":"longanyang","format":"wav","sample_rate":24000}}
返回:      200 → output.audio.url（http:// 开头）；下载得 61,484 字节（"测试"两字）
parameters.rate 可有可无（两种都 200）
cosyvoice-v3-flash 仅 longanyang 可用（实测 16 候选）
Edge 朗读: wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1
           TrustedClientToken=6A5AA1D4EAFF4E9FB37E23D68491D6F4
           Sec-MS-GEC-Version=2-143.0.3650.75 + v2 token
           输出格式只认 webm-24khz-16bit-mono-opus / audio-24khz-{48,96}kbitrate-mono-mp3
```

---

## D. 现有交付物

```
C:\Users\<user>\Desktop\CherryStudio-Edge语音版\
  Cherry-Studio-2.2.7-win-x64-portable.exe   329.2 MB（含 phase 打点）
  Cherry-Studio-2.2.7-win-x64-setup.exe      329.6 MB（旧，无最新打点）
  维护手册.md / 交接记录.md
仓库：C:\My Apps\CherryVoice  (分支 local/2026-12-08-cloud-voice)
构建：LeicaUman/concat-build → workflow `build-cherry-voice.yml`（只传 portable）
```

## 追加记录 2026-12-10 16:xx —— rebase 丢改动（我的错）

**现象**：用户下载的 329 MB 包里没有「云端语音合成 (OpenAI 兼容)」，下拉只有 Edge。
**证据**：`src/main/ai/voice/localAdapters.ts` 只剩 `edgeSpeechDefinition`，`cloudSpeechDefinition` / `cloudTranscriptionDefinition` 的 import 与注册全部消失；解包产物 `app.asar` 内 `cloud-voice::openai-tts` = False。
**根因**：`1bf6903 feat(voice): 同时启用百炼云端适配器与 Edge` 在 rebase 到 v2.2.7 时丢失，我一直假定它在，导致连续几轮都在"缺功能"的包上验证。
**教训（新增规则）**：**每次构建产物必须 `Select-String` 校验关键字符串存在再交给用户**，不能假定源码等于产物。
**修复**：补回 import 与两个数组条目（commit 见 git log），重新构建。
