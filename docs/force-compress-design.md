# forceCompress —— 可选机械压缩强制（v0.5.2 引入 / v0.5.3 修正实现）

## 1. 背景与目标

默认行为（v0.5.1 及以前）里，nudge 只是**建议**：kernel 判断上下文压力后注入一条 `COMPRESSION REQUIRED`，但模型可以忽略它、继续调用别的工具。真实长会话（122868 行 flash 捕获，`session-1cc465f0…`）里出现过模型反复忽略 nudge、最终触发宿主原生 compaction 丢信息的情况。

`forceCompress` 提供一个**可选**的机械强制档：一旦 kernel 真的发出 nudge，就在该会话里把模型可用工具**收窄到只剩 `compress`**，直到压缩真正落地。它是组合层配置（composition config），不是热更新 settings key。

> **v0.5.3 修正**：v0.5.2 通过原地改写 `llm/stream` 的请求 envelope 实现收窄，这在当前宿主上是**必崩**的——请求对象被 `buildRequest` 冻结，写入抛 `TypeError: Cannot assign to read only property 'tools'`，且抛在 adapter dispatch 之前，导致模型永远看不到收窄后的请求、也就永远无法压缩，每个 nudge 白死一个 turn。v0.5.3 改用宿主支持的 `tools.restrict()` 通道（见 §3）。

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
| `agent/pre-step` 里 `buildNudge` 返回非 null | 把 `sessionId → 当前 turn` 写入 `forceCompressSessions`，并在该 **agent 作用域**上调用 `tools.restrict({ allow: ['compress'] })`，把返回的 disposer 存入 `forceCompressReleases`（进入强制） |
| `tools.resolve()`（宿主每步构建模型工具集时） | 宿主自动按作用域过滤，被 pin 的 agent 只解析出 `compress`——**不需要我们介入** |
| `session/event` 收到 `compaction/summary` | 删除 pin 并调用 disposer 解除限制（压缩成功，解锁） |
| `agent/pre-step`（每 turn 第一步） | 若该 session 的 pin 来自**不同 turn**（`findOpenTurn` 比对），pin 与 disposer 一并清除（见 §4） |

关键点：

- 只有**成功落地的压缩**（`compaction/summary`）才解锁。压缩失败、部分成功、模型纯文本不调工具——pin 都保持。
- 收窄走**工具注册表**（`tools.restrict`），不碰请求 envelope。宿主的 `buildRequest` 用 `markAgentLoopRequest(Object.freeze({...}))` 冻结请求，而 cordis waterfall 的 `next()` 不接受替换参数——在 `llm/stream` 里写 `envelope.tools` 会抛 `TypeError: Cannot assign to read only property 'tools'`，且抛在 adapter dispatch **之前**（`if (!started) throw error`）。模型因此从未看到收窄后的请求，也就永远没机会调 compress，pin 只能等 turn 边界清除——每个 nudge 白死一个 turn。**`llm/stream` 按设计是只读的**（见 AGENTS.md 设计决策 1）。
- `restrict` 的作用域键必须是 **agent 对象本身**（宿主用 `tools.view(agent)` / `resolve({ agent })` 查询）。用 session id 之类的其他键，限制对真正构建工具集的查询不可见。
- 收窄只针对 `compress` 这一个名字，且宿主会自行校验：若该 agent 根本没注册 `compress`，`restrict` 抛错被捕获并记 warn，pin 回滚（宁可不强制，也不能让这一步崩掉）。

## 4. 关键设计取舍：按 turn 界定，而非 idle

用户原始要求是「直到它**成功**调用一次 compress 并获得返回值，此限制才解除」。严格照此，纯文本回答后不解锁，下一轮用户消息仍只能调 compress——等于死锁（用户问「先别压缩，我要手动处理」也说不了、做不了）。

修正后的语义（用户 2026-12-09 裁定）：**状态机始终按同一套逻辑切换**——
- **acp-nudge 触发 → 收窄**（在当前 turn 内 pin）；
- **成功 compress → 复位**（`compaction/summary` 落地即解锁）；
- **新 turn 开始 → 清空残留**（无论上一轮怎么结束）。

关键：pin 绑定到 **turn**，不绑定到 idle 事件。因为**用户手动停止 / DSH 被强制中断时不会发 `agent/status:'idle'`**，若靠 idle 释放，pin 会残留到新 turn 的第一个请求，把本不该受限的新 turn 锁成 compress-only。改用 turn 身份后，新 turn 的第一个 `agent/pre-step` 用 `findOpenTurn(sessionEventsOf(session))` 比对 pin 里记的 turn：不同就清掉。新 turn 是否再次进入「只有 compress」，完全取决于该 turn 是否再次触发 acp-nudge——切换逻辑始终一致。

为何不在 `llm/stream` 里判断 turn：该 envelope（`GenerateOptions`）只有 `sessionId`、没有 turn/agent 引用；且该对象已被宿主冻结，无法写入（见 §3）。turn 判断只能放在 `agent/pre-step`（`findOpenTurn` 读完整日志，ambient 帧已在用同一来源）。

**时序（0.5.3）**：宿主在派发 `agent/pre-step` **之前**就完成了本步的 `tools.resolve()`，所以**携带 nudge 的那一次请求仍是全量工具**——模型读到 nudge 与它的正常工具；限制从**下一步**的 `resolve()` 起生效。这正是期望形状：先提醒（给模型自愿压缩的机会），不照做则下一步强制。

## 5. 为什么没有 tool-choice 档

实证结论（cordis 4.1.0 / dsh-llm / dsh-llm-pi-ai / pi-ai）：

1. cordis waterfall 的 `next()` 无参数，不能替换传给下游的参数对象；监听器**无法**向下游传递改写的请求。
2. `dsh-agent-loop` 的 `buildRequest` 用 `markAgentLoopRequest(Object.freeze({...}))` 冻结请求对象——监听器连**原地改**都做不到，写入直接抛 `TypeError`（v0.5.2 的实际事故）。
3. dsh-llm 的 `GenerateOptions`（`lib/types/types.d.ts:538-580`）**没有** `toolChoice` 字段。
4. dsh-llm-pi-ai 的 `streamWithSnapshot` 传给 `streamSimple` 的最终选项只有 profile/temperature/maxTokens/sessionId/signal/headers，任何额外字段（含 `toolChoice`）都在进入 pi-ai 前被丢弃——尽管 pi-ai 本身支持 `toolChoice`。

结论：provider 级强制 tool-choice **无法由插件交付**，除非 patch 宿主源码（超出插件范围、升级易碎、有全局副作用）。因此只做 `tools-only`，且 `resolveAcpConfig` 对 `tool-choice` fail-fast，避免给出无法兑现的配置承诺。

同一组事实也决定了收窄**必须**走 `tools.restrict()`：`llm/stream` 既不能替换请求（第 1 条），也不能改写请求（第 2 条）。`restrict` 作用于 `tools.resolve()`——宿主每步构建模型工具集的唯一入口，且支持按 agent 作用域隔离，是插件可用的、非脆弱的通道。

## 6. 测试（真实会话，不生造 case）

`tests/force-compress.test.ts`（FC-1..FC-8）使用从真实会话提取的 fixture：

- `tests/fixtures/real-session-excerpt.json`：真实会话的 24 条消息序列。
- `tests/fixtures/real-long-tool-result.txt`：同一真实会话里最长的一条 `tool/result`（13191 字符）——提供 kernel 判定可压缩 mass 所需的真实体量（没有它，nudge 会因 `no tier has effective compressible content` 被抑制）。

用真实 cordis bus（`root.waterfall('agent/pre-step'/'llm/stream')`）+ 真实 `tools` 服务驱动，断言：

- FC-1 默认 off、未知值拒绝。
- FC-2 off 模式即便在 nudge 压力下也不收窄。
- FC-3 真实 nudge 触发 pin、无工具轮次保持 pin、`compaction/summary` 解锁。
- FC-4 失败的 compress 不解锁。
- FC-5 新 turn 清掉上一轮残留 pin（无 idle 事件）。
- FC-6 新 turn 再次 nudge 则重新收窄（切换逻辑一致）。
- FC-7 **冻结请求回归**：被 pin 的会话里，`llm/stream` 必须原样放行冻结的 envelope（旧实现在此抛 `TypeError`），且强制仍通过 `restrict` 生效。
- FC-8 收窄只作用于被 pin 的 agent，兄弟 agent 工具集不受影响。
- FC-5 新 turn 清掉上一轮残留 pin——且**不发 idle**（模拟用户停止 / 强制中断），新 turn 无 nudge 时首个请求恢复全量工具。
- FC-6 新 turn 若再次 nudge，则重新收窄（切换逻辑一致）。

## 7. 相关文档

- AGENTS.md design decision 10（forceCompress）、rule 18(c)（nudge 指导恢复）。
- docs/injection-governance-design.md（nudge 指导恢复的实证与回滚教训）。
