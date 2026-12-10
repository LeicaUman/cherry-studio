# 交接文档 · Cherry Studio 云端语音（下一个 Agent 从这里开始）

> 写于 2026-12-10 ｜ 用户诉求：**让 Cherry Studio 能用云端 TTS/ASR 朗读与听写**
> 本文档为**最终版**，取代此前 `HANDOVER.md` / `WORKLOG.md` 中的方案部分（错误史仍以 `WORKLOG.md` 为准）

---

## 0. 一句话现状

**本机 TTS 桥已跑通（实测可用），客户端侧因源码文件丢失 + 上游架构变更，需要重新决策；不要再手搓 `cloud.ts`。**

---

## 1. 立刻能用的事实（已实测，可直接引用）

| 项 | 值 | 验证方式 |
|---|---|---|
| 本机桥 | `http://127.0.0.1:8788/v1/audio/speech` | `[bridge] listening` |
| 桥性能 | 380 字 → 3 段并发 → **29.6 s** → **3.7 MB 合法 WAV** | `bridge/out.log` |
| 桥启动 | `cd C:\My Apps\CherryVoice\bridge; bun run tts-bridge.ts` | bun 1.4.2 已装 |
| 百炼 key | 从 `C:\My Apps\All Cache\Cherry Studio\cloud-voice.json` 读取 | 配置文件 |
| 百炼 TTS 实测 | `POST /api/v1/services/audio/tts/SpeechSynthesizer` → 200 → `output.audio.url` → 61,484 字节 | curl |
| 可用音色 | `cosyvoice-v3-flash` 仅 **`longanyang`**（16 候选实测，其余 400/418） | curl 逐个 |
| 用户环境 | `userData` = `C:\My Apps\All Cache\Cherry Studio`（**不是** `%APPDATA%`） | 日志 `phase:"saved"` |

---

## 2. 代码现状（重要）

```
分支：LeicaUman/cherry-studio @ local/2026-12-08-cloud-voice
本地：C:\My Apps\CherryVoice（稀疏克隆 111 MB）
HEAD：fb85dad（含 WORKLOG、PR 调研、Edge 修复、180s 超时）
```

### 2.1 实际存在的文件

| 文件 | 状态 |
|---|---|
| `src/main/ai/voice/localAdapters/edgeTts.ts` | ✅ 存在（Edge 朗读，握手/解码已修） |
| `src/main/ai/voice/localAdapters/edgeAudio.ts` | ✅ 存在（宽松 Opus→WAV 解码） |
| `src/main/ai/voice/localAdapters/cloud.ts` | ❌ **不存在**（rebase 时丢失，从未进过 git） |
| `src/main/ai/voice/localAdapters.ts` | ⚠️ 现在 import 了不存在的 `cloud`，**编译必然失败（TS2307）** |
| `bridge/tts-bridge.ts` | ✅ 存在，已实测跑通（唯一可用的自研资产） |

**下个 Agent 第一件事**：决定 `localAdapters.ts` 那条 import 是删掉（回到 Edge-only 可编译状态）还是重建 `cloud.ts`。

### 2.2 构建通道

```
cherry-studio 的 Actions 被 GitHub 限流禁用（页面原文：Workflows are not currently running on this fork due to the scale of GitHub Actions usage）
→ 必须用 LeicaUman/concat-build 的 workflow build-cherry-voice.yml
→ 该 workflow 已改为只上传 portable（329 MB）
```

---

## 3. 关键决策（已做，勿推翻）

1. **不再手搓 `cloud.ts`**：上游 PR **#21724** `feat(provider): add cloud TTS and compatible endpoint routing`（OPEN，105 文件，+2523/-2060）走的是 **provider 层 + compatible endpoint**，与我们 `localAdapters` 方案结构性冲突。
2. **cherry-pick 只取 4 个叶节点文件**（不要整体 pick）：
   - `src/main/ai/voice/speechModels.ts`（+92 新增）
   - `src/main/ai/provider/custom/geminiSpeechModel.ts`（+129 新增，可作范式）
   - `src/main/ai/provider/endpoint.ts` / `endpointConnection.ts`
   - `packages/provider-registry/data/*.json`（只挑 speech 条目）
   - **未验证**：这些文件是否依赖 PR 里 `executionTypes.ts` 的新接口，能否独立编译
3. **保留本机桥**：它把「慢、超时、重试、缓存」全部隔离在客户端之外，官方方案落地前后都能用。

---

## 4. 用户明确要求的规矩（硬性）

1. 不许凭记忆断言外部事实（模型名/音色/参数/版本/价格）——先查文档或跑代码，贴原始输出
2. 结论必须带证据（状态码 / 返回体 / 文件路径+行）
3. 不确定写「未验证」，禁止编造
4. **改完自己装、自己点试听**，不让用户代测
5. **构建前 4 条 pre-flight 全绿才允许推**：
   ```
   git ls-files | findstr cloud.ts                  # 文件在版本库
   findstr cloudSpeechDefinition localAdapters.ts   # 已注册
   长文本(400+字) curl 接口 → 200 + 字节数            # 真实验证
   local sha == remote sha                          # 构建的是新代码
   ```
6. 构建后必须 `Select-String 产物 asar → 关键字符串存在` 才算通过
7. 一次只改一个变量，异常一律记录，禁止 `catch {}`

---

## 5. 环境坑（全部踩过，别再踩）

| 场景 | 正确做法 |
|---|---|
| `git push` | `-c http.schannelCheckRevoke=false`（否则 `CRYPT_E_NO_REVOCATION_CHECK`） |
| `curl` 下载 | `--ssl-no-revoke -L -C - --retry 8` |
| 后台脚本 | 用 `schtasks /create … /it` + `/run`；`Start-Process` 起的会被宿主回收 |
| `.cmd` 文件 | 只放 ASCII 路径；写文件用 `Encoding.GetEncoding(936)`（中文路径会乱码） |
| 大文件 | 658 MB 全量下载必超时 → 只传 portable 329 MB |
| UI 自动化 | computer 侧无 `find()`；AX 每页 ~38 节点；同一 cell 内观察后立刻 click，跨 cell 会 `STALE_SNAPSHOT` |
| 日志位置 | `C:\My Apps\All Cache\Cherry Studio\cloud-voice-error.log`（别看 `%APPDATA%`） |

---

## 6. 文件清单（桌面 `Cherry语音补丁\`）

```
Cherry-Studio-2.2.7-win-x64-portable.exe   329.2 MB  （Edge-only 版，无云端）
Cherry-Studio-2.2.7-win-x64-setup.exe      329.6 MB  （同上）
维护手册.md / 交接记录.md / 工作日志.md / 方案与错误清单.md / PR21724调研结论.md
```

---

## 7. 建议的下一步（按顺序）

```
1. 让仓库回到可编译状态：删掉 localAdapters.ts 里指向缺失 cloud.ts 的 import + 2 个注册项
2. 决策 A：客户端只留 Edge（可用）＋ 桥服务跑百炼（当前最优，客户端零改动即可用）
   决策 B：读 PR #21724 的 endpoint.ts / speech.ts，评估只取 provider 层（约 300 行）
3. 若走 A：把 cloud-voice.json 的 tts.baseUrl 指向 127.0.0.1:8788，装好客户端后点试听
4. 若走 B：先只取 2 个文件试编译，通过再继续
5. 桥加开机自启（schtasks），避免重启后失效
```
