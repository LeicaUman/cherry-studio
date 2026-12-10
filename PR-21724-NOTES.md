# PR #21724 调研结论（Cherry Studio 云端 TTS）

> 记录时间：2026-12-10 ｜ 结论：**停止手搓 cloud.ts，改走 provider 层**
> 本地 diff 存档：`C:\My Apps\CherryVoice\PR-21724.diff`（341,868 字节，100 文件）

## PR 元信息

```
title  feat(provider): add cloud TTS and compatible endpoint routing
state  OPEN（未合并）
diff   +2523 / -2060
files  100
```

## 官方架构 vs 我的做法（根本差异）

| 维度 | 我的 `localAdapters/cloud.ts` | 官方 PR #21724 |
|---|---|---|
| 接入点 | 在 `localAdapters` 里加「伪本地适配器」 | 走 **provider 层** + **compatible endpoint routing** |
| 模型来源 | 硬编码 id 进 `LOCAL_VOICE_MODELS` | 注册进 `packages/provider-registry`（models/provider-models/providers.json） |
| 凭据 | 自造 `cloud-voice.json` | 复用「模型服务」的 **endpoint 连接**（`provider/endpoint.ts`、`endpointConnection.ts`） |
| 语音执行 | 自己写 HTTP | `provider/speech.ts` 统一生成，`voice/execution.ts`、`executionTypes.ts` 抽象 |
| 设置 UI | 自己写表单 | 复用 provider 配置界面 |

## 与我们改动重叠的文件（所以必然冲突）

```
src/main/ai/voice/localAdapters.ts          ← 我们改过
src/main/ai/voice/localAdapters/apple.ts    ← 官方也动
src/main/ai/voice/localAdapters/funasr.ts   ← 官方也动
src/main/ai/voice/execution.ts              ← 我们依赖其接口
src/main/ai/voice/executionTypes.ts         ← 我们依赖其接口
src/main/ai/voice/VoiceSessionService.ts    ← 我们刻意没动（官方动了）
packages/provider-registry/**               ← 我们完全没碰（官方核心改动）
```

## 结论

1. **停止继续手搓 `cloud.ts`**。官方方向是 provider 层 + endpoint 连接，与我们的补丁**结构性冲突**。
2. 正确做法：**cherry-pick PR #21724**（或等它合入后升级版本），丢弃我们的 `cloud.ts`。
3. 唯一值得保留的自研资产：**本机 TTS 桥**（`bridge/tts-bridge.ts`，`127.0.0.1:8788`，实测 380 字 → 3 段并发 → 29.6 s → 3.7 MB 合法 WAV）。官方支持 OpenAI 兼容 `/v1/audio/speech` 时，桥可当「自定义端点」直接用，**客户端零改动**。

## 未验证（不要当成已知）

- PR #21724 的 diff 我只读了**文件清单与元信息**，尚未逐行阅读
- cherry-pick 到 v2.2.7 是否冲突、`provider-registry` 的改动能否独立成立，**均未验证**

## 下一步

```powershell
# diff 已在本地
gh pr diff 21724 --repo CherryHQ/cherry-studio > PR-21724.diff
# 按序阅读：
#   src/main/ai/provider/endpoint.ts
#   src/main/ai/provider/speech.ts
#   src/main/ai/voice/execution.ts
#   src/main/ai/voice/localAdapters.ts
# 判断：能否只取 provider 层 + speech.ts（约 300 行）而不动 100 个文件
```
