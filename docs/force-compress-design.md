# forceCompress —— 可选机械压缩强制（v0.5.2）

## 1. 背景与目标

默认行为（v0.5.1 及以前）里，nudge 只是**建议**：kernel 判断上下文压力后注入一条 `COMPRESSION REQUIRED`，但模型可以忽略它、继续调用别的工具。真实长会话（122868 行 flash 捕获，`session-1cc465f0…`）里出现过模型反复忽略 nudge、最终触发宿主原生 compaction 丢信息的情况。

`forceCompress` 提供一个**可选**的机械强制档：一旦 kernel 真的发出 nudge，就在该会话里把模型可用工具**收窄到只剩 `compress`**，直到压缩真正落地。它是组合层配置（composition config），不是热更新 settings key。

## 2. 配置与取值

```yaml
- id: compaction-acp
  name: billion-context
  config:
    forceCompress: tools-only   # 'off'（默认）| 'tools-only'
```

- `off`（默认）：完全保留 v0.5.1 行为，nudge 仍是建议，不收窄工具集。
- `tools-only`：本文件描述的状态机。
- `tool-choice`：**不提供**。`resolveAcpConfig` 会对任何非 `off`/`tools-only` 的值 fail-fast 抛错。原因见 §5。

## 3. 状态机（每会话）

四个钩子全部在 `src/index.ts`：

| 事件 | 动作 |
|---|---|
| `agent/pre-step` 里 `buildNudge` 返回非 null | 把 `sessionId → 当前 turn` 写入 `forceCompressSessions`（进入强制） |
| `llm/stream`（ cordis waterfall ） | 若该 session 被 pin 且请求 envelope 的 `options.tools` 含 `compress`，**原地**改写为 `[compress]`；否则不动 |
| `session/event` 收到 `compaction/summary` | 从 `forceCompressSessions` 删除该 session（压缩成功，解锁） |
| `agent/pre-step`（每 turn 第一步） | 若该 session 的 pin 来自**不同 turn**（`findOpenTurn` 比对），删除残留（见 §4） |

关键点：

- 只有**成功落地的压缩**（`compaction/summary`）才解锁。压缩失败、部分成功、模型纯文本不调工具——pin 都保持。
- `llm/stream` 是 cordis **waterfall**，所有监听器共享同一个 `options` 对象，`next()` 不接受替换参数，所以唯一可靠的杠杆是**原地改写** `envelope.tools`；返回一个新对象不会生效。
- 只收窄到宿主**自己已有的** `compress` 声明（从 `options.tools` 里 find 出 `name === 'compress'` 的那一项），不凭空造工具定义。若宿主根本没给 compress 工具，则不改写（避免误伤）。

## 4. 关键设计取舍：按 turn 界定，而非 idle

用户原始要求是「直到它**成功**调用一次 compress 并获得返回值，此限制才解除」。严格照此，纯文本回答后不解锁，下一轮用户消息仍只能调 compress——等于死锁（用户问「先别压缩，我要手动处理」也说不了、做不了）。

修正后的语义（用户 2026-12-09 裁定）：**状态机始终按同一套逻辑切换**——
- **acp-nudge 触发 → 收窄**（在当前 turn 内 pin）；
- **成功 compress → 复位**（`compaction/summary` 落地即解锁）；
- **新 turn 开始 → 清空残留**（无论上一轮怎么结束）。

关键：pin 绑定到 **turn**，不绑定到 idle 事件。因为**用户手动停止 / DSH 被强制中断时不会发 `agent/status:'idle'`**，若靠 idle 释放，pin 会残留到新 turn 的第一个请求，把本不该受限的新 turn 锁成 compress-only。改用 turn 身份后，新 turn 的第一个 `agent/pre-step` 用 `findOpenTurn(sessionEventsOf(session))` 比对 pin 里记的 turn：不同就清掉。新 turn 是否再次进入「只有 compress」，完全取决于该 turn 是否再次触发 acp-nudge——切换逻辑始终一致。

为何不在 `llm/stream` 里判断 turn：该 envelope（`GenerateOptions`）只有 `sessionId`、没有 turn/agent 引用；turn 判断只能放在 `agent/pre-step`（`findOpenTurn` 读完整日志，ambient 帧已在用同一来源）。`llm/stream` 只按 sessionId 查 pin 是否存在。

## 5. 为什么没有 tool-choice 档

实证结论（cordis 4.1.0 / dsh-llm / dsh-llm-pi-ai / pi-ai）：

1. cordis waterfall 的 `next()` 无参数，不能替换传给下游的参数对象；监听器只能原地改共享对象。
2. dsh-llm 的 `GenerateOptions`（`lib/types/types.d.ts:538-580`）**没有** `toolChoice` 字段。
3. dsh-llm 的 `callConfigEquals` 只比较 `provider/model/reasoningEffort/temperature/maxTokens/stop`，**不含 `tools`**——所以原地收窄 `options.tools` 不会触发 prepared-call 失效。
4. dsh-llm-pi-ai 的 `streamWithSnapshot` 传给 `streamSimple` 的最终选项只有 profile/temperature/maxTokens/sessionId/signal/headers，任何额外字段（含 `toolChoice`）都在进入 pi-ai 前被丢弃——尽管 pi-ai 本身支持 `toolChoice`。

结论：provider 级强制 tool-choice **无法由插件交付**，除非 patch 宿主源码（超出插件范围、升级易碎、有全局副作用）。因此只做 `tools-only`，且 `resolveAcpConfig` 对 `tool-choice` fail-fast，避免给出无法兑现的配置承诺。

## 6. 测试（真实会话，不生造 case）

`tests/force-compress.test.ts`（FC-1..FC-5）使用从真实会话提取的 fixture：

- `tests/fixtures/real-session-excerpt.json`：真实会话的 24 条消息序列。
- `tests/fixtures/real-long-tool-result.txt`：同一真实会话里最长的一条 `tool/result`（13191 字符）——提供 kernel 判定可压缩 mass 所需的真实体量（没有它，nudge 会因 `no tier has effective compressible content` 被抑制）。

用真实 cordis bus（`root.waterfall('agent/pre-step'/'llm/stream')`）驱动，断言：

- FC-1 默认 off、未知值拒绝。
- FC-2 off 模式即便在 nudge 压力下也不收窄。
- FC-3 真实 nudge 触发 pin、无工具轮次保持 pin、`compaction/summary` 解锁。
- FC-4 失败的 compress 不解锁。
- FC-5 新 turn 清掉上一轮残留 pin——且**不发 idle**（模拟用户停止 / 强制中断），新 turn 无 nudge 时首个请求恢复全量工具。
- FC-6 新 turn 若再次 nudge，则重新收窄（切换逻辑一致）。

## 7. 相关文档

- AGENTS.md design decision 10（forceCompress）、rule 18(c)（nudge 指导恢复）。
- docs/injection-governance-design.md（nudge 指导恢复的实证与回滚教训）。
