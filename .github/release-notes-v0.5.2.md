# v0.5.2 — forceCompress (tools-only) + restored nudge guidance

两个修复都来自真实长会话（122868 行 flash 会话 `session-1cc465f0…`）的复盘：模型反复忽略 nudge，最终触发宿主原生 compaction 丢信息。

## 1. forceCompress —— 可选的机械压缩强制（默认 `off`）

```yaml
- id: compaction-acp
  name: billion-context
  config:
    forceCompress: tools-only   # 'off'（默认）| 'tools-only'
```

`tools-only` 语义：kernel 发出 nudge 后，把该会话的模型工具**原地收窄到只剩 `compress`**——模型看不到也调不了别的工具，宿主会拒绝清单外的调用。

**状态机（按 turn 界定）**

| 时机 | 动作 |
|---|---|
| acp-nudge 触发 | 记录 `sessionId → 当前 turn`，收窄到仅 `compress` |
| 成功 compress（`compaction/summary` 落地） | 立即复位 |
| 新 turn 第一个 `agent/pre-step` | 比对 turn，不同则清空上一轮残留 |

切换逻辑始终一致：**nudge→收窄、成功→复位、新 turn→清空**。新 turn 是否再次收窄，只取决于该 turn 是否再次触发 nudge。

> **为什么用 turn 而不是 `agent/status:'idle'`**：用户手动停止或 DSH 被强制中断时**不会发 idle**，靠 idle 释放会把 pin 残留到新 turn，把本不该受限的新 turn 首个请求锁成 compress-only——死锁。turn 身份才是可靠边界。

**不提供 `tool_choice` 档**（实证不可交付）：`dsh-llm` 的 `GenerateOptions` 没有 `toolChoice` 字段；`callConfigEquals` 不比较 `tools`（所以原地收窄安全）；`dsh-llm-pi-ai` 的 `streamSimple` 分发会丢弃任何额外字段。provider 级强制无法由插件交付，除非 patch 宿主源码。配置其它值会在构造期 fail-fast 报错。

## 2. 恢复 nudge 压缩指导（撤销 `stripNudgeGuidance`）

- 删除 `stripNudgeGuidance` / `GUIDANCE_BLOCKS`；`HOW TO COMPRESS` / `KEEP VERBATIM` 回到**每条 nudge 正文**。
- `COMPRESSION PHILOSOPHY` 仍只留在系统提示（默认 nudge 模板无 `{philosophy}` 槽）。
- **撤销理由**：固定前缀的系统提示在长会话与原生 compaction 后被稀释，模型执行 nudge 时"如何压缩"已不可见。四次 `COMPRESSION REQUIRED` 只有 urgency/breakdown/ranges 却没有 how-to-compress，模型要么忽略、要么退化到会丢信息的原生压缩。重复指导是承载语义的，省下的字节换来的是压缩失效。

## 验证

- 新增 `tests/force-compress.test.ts`（FC-1..FC-6），**全部基于真实会话 fixture**（同一 122868 行捕获的 24 条消息 + 真实 13191 字符 `tool/result`），未生造 case。压力信号经宿主 `sessionProjections` seam 注入，nudge 决策由 kernel 真实做出。
  - FC-1 默认 off、未知值拒绝
  - FC-2 off 即便有 nudge 压力也不收窄
  - FC-3 真实 nudge 收窄、纯文本轮次保持、成功 compress 复位
  - FC-4 失败的 compress 不复位
  - FC-5 **被杀 turn（无 idle）+ 新 turn 无 nudge → 恢复全量工具**
  - FC-6 新 turn 再次 nudge → 重新收窄
- nudge 指导恢复由 `tests/g5-governance.test.ts` G2-1/G2-2/G2-4 与 `tests/prompts.test.ts` 断言**真实渲染输出**含指导、不含 `Compression Philosophy:`。
- 全量：**427 测试 / 414 通过 / 13 跳过 / 0 失败**；`npm run typecheck`、`npm run build` 均 0 退出。

## 文档

- `AGENTS.md`：模块图 + design decision 10（forceCompress）、rule 18(c)（nudge 指导恢复）、rule 4 测试数。
- 新增 `docs/force-compress-design.md`：状态机、turn 界定取舍、无 tool-choice 的实证。
- `docs/injection-governance-design.md` §4（B6 标注 REVERSED，保留教训）、`docs/dsh-porting-verification.md`、`docs/README.md`、README(.en) 配置表。
- 清理三个基线遗留的受跟踪 `*.bak` 快照（含已撤销的 `stripNudgeGuidance` 旧副本）。

## 破坏性变更

无。默认 `forceCompress: 'off'`，行为与 v0.5.1 一致。nudge 正文变长（恢复指导）是有意的。
