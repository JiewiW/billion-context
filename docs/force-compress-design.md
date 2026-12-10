# forceCompress —— 可选压缩强指令档（v0.5.2 引入 / 提示层语义重写）

## 1. 背景与目标

默认行为里，nudge 只是**建议**：kernel 判断上下文压力后注入一条 `COMPRESSION REQUIRED`，但模型可以忽略它、继续调用别的工具。真实长会话（122868 行 flash 捕获，`session-1cc465f0…`）里出现过模型反复忽略 nudge、最终触发宿主原生 compaction 丢信息的情况。

`forceCompress` 提供一个**可选**的强指令档：一旦 kernel 真的发出 nudge 而模型未响应，就从下一步起在模型的 prompt 里追加一条**恒定强指令**，要求立即调用 `compress`。它是组合层配置（composition config），不是热更新 settings key。

> **本次重写（语义 0.7.0）**：旧实现（0.5.3–0.6.1）靠 `tools.restrict({ allow: ['compress'] })` 把工具收窄为仅 `compress`。真实会话量化实测（`session-3c447ec6…`，52k 行）证明该机制有三个致命副作用，已彻底移除，改为纯提示层强指令——**工具列表全程不改动**。三条实测证据见 §3「为什么移除工具收窄」。

## 2. 配置与取值

```yaml
- id: compaction-acp
  name: billion-context
  config:
    forceCompress: tools-only   # 'off'（默认）| 'tools-only'
```

- `off`（默认）：nudge 仍是建议，不追加强指令。
- `tools-only`：**配置名保留仅为兼容既有组合**，语义已是提示层强指令（见 §3）。
- `tool-choice`：**不提供**。`resolveAcpConfig` 会对任何非 `off`/`tools-only` 的值 fail-fast 抛错。原因见 §5。

## 3. 状态机（每会话）

三个钩子全部在 `src/index.ts`：

| 事件 | 动作 |
|---|---|
| `agent/pre-step` 里 nudge listener 的 after-next 阶段（`buildNudge` 返回非 null） | 把 `sessionId → 当前 turn` 写入 `forceCompressSessions`（进入 pin）；本步**不**发强指令 |
| `agent/pre-step`（force listener，nudge 之后、ambient 之前） | 若该 session 已 pin 且 open turn 与 pin 一致，向 `decision.messages` 追加一条**恒定**强指令 user message（`source: {kind:'plugin:billion-context', form:'force-compress'}`）——每条后续 step 各一条 |
| `session/event` 收到 `compaction/summary` | 删除 pin（压缩成功，解除强指令） |
| `agent/pre-step`（新 turn 第一步） | 若该 session 的 pin 来自**不同 turn**（`findOpenTurn` 比对），清除 pin（见 §4） |

关键点：

- **强指令文本恒定**：`COMPRESSION STILL REQUIRED — the previous nudge was not acted on. Call the compress tool NOW in this step and consume the ranges from the range table. Do not answer in prose and do not call any other tool until compress has succeeded.` 不含动态秒数/百分比/步数，相邻 step 的尾部 KV 缓存可复用。
- **工具列表完全不改动**：`decision.messages` 之外的任何东西都不碰，`llm/stream` 的冻结请求 envelope 原样放行。
- **listener 顺序是 load-bearing**：`nudge → force → ambient`。nudge 在 after-next 阶段才写 pin，所以 force listener 看到的是**上一步**的 pin——nudge 那一步自身不发强指令（先给模型自愿压缩的机会），从下一步起才追加。
- 只有**成功落地的压缩**（`compaction/summary`）才解除。压缩失败、部分成功、模型纯文本不调工具——pin 都在本 turn 内保持。

### 为什么移除工具收窄（实测三宗罪）

在 `session-3c447ec6…`（turn7，16 步）的逐 step usage 量化：

1. **破坏 prompt 前缀缓存**：工具列表 75 → 4（`bash, compress, gitbash_native, gitbash_to_native_path`），工具 JSON 从 90,054 字节降到 14,612 字节（−83.8%），宿主发出 71 条 `tool-removal` developer diff。紧接的两步 `inputTokens` 分别为 110,480 与 89,051、`cacheReadTokens=0`（命中率 0%），而稳态步命中率 94–99%。工具集翻转是缓存失效的直接原因。
2. **压缩失败时永久卡死工具**：模型一次 `compress` 因范围太小失败（`compress failed: Total compressible content too small (786 chars … min 5000)`），没有 `compaction/summary` 落地 → pin 不释放 → 后续出现 `Error: unknown tool "read"` / `"job_kill"` / `"memory_log"` / `"acp_status"`。
3. **与兄弟插件相交死锁**：`dsh-subtodo-trace` 的强制打点也用 `tools.restrict({allow:['subtodo_mark']})`；宿主对多个 holder 的限制取交集，`compress` ∩ `subtodo_mark` ≈ 空集，两个插件互相把对方的工具收没。

提示层强指令以零副作用达到同等「必须压缩」效果：文本一样能压住模型的工具选择，但不改工具集、不失效缓存、失败不卡死、不与他插件相交。

## 4. 关键设计取舍：按 turn 界定，而非 idle

用户原始要求是「直到它**成功**调用一次 compress 并获得返回值，此限制才解除」。严格照此，纯文本回答后不解除，下一轮用户消息仍被强指令压着——等于把用户的新问题也吃掉。

修正后的语义：**状态机始终按同一套逻辑切换**——
- **nudge 触发 → pin**（在当前 turn 内 armed）；
- **成功 compress → 复位**（`compaction/summary` 落地即解除）；
- **新 turn 开始 → 清空残留**（无论上一轮怎么结束）。

关键：pin 绑定到 **turn**，不绑定到 idle 事件。因为**用户手动停止 / DSH 被强制中断时不会发 `agent/status:'idle'`**，若靠 idle 释放，pin 会残留到新 turn 的第一个请求，把本不该受限的新 turn 也压上强指令。改用 turn 身份后，新 turn 的第一个 `agent/pre-step` 用 `findOpenTurn(sessionEventsOf(session))` 比对 pin 里记的 turn：不同就清掉。新 turn 是否再次 armed，完全取决于该 turn 是否再次触发 nudge——切换逻辑始终一致。

**时序**：宿主在派发 `agent/pre-step` **之前**就完成了本步的 `tools.resolve()`；但强指令走的是 `decision.messages`（prompt 文本），与本步已解析的工具集无关，所以强指令从**下一步**起可被模型看到——与旧 restrict 的「nudge 先到、下一步强制」时序一致：先提醒（给模型自愿压缩的机会），不照做则下一步追加强指令。

## 5. 为什么没有 tool-choice 档

实证结论（cordis 4.1.0 / dsh-llm / dsh-llm-pi-ai / pi-ai）：

1. cordis waterfall 的 `next()` 无参数，不能替换传给下游的参数对象；监听器**无法**向下游传递改写的请求。
2. `dsh-agent-loop` 的 `buildRequest` 用 `markAgentLoopRequest(Object.freeze({...}))` 冻结请求对象——监听器连**原地改**都做不到，写入直接抛 `TypeError`（0.5.2 的实际事故）。
3. dsh-llm 的 `GenerateOptions`（`lib/types/types.d.ts:538-580`）**没有** `toolChoice` 字段。
4. dsh-llm-pi-ai 的 `streamWithSnapshot` 传给 `streamSimple` 的最终选项只有 profile/temperature/maxTokens/sessionId/signal/headers，任何额外字段（含 `toolChoice`）都在进入 pi-ai 前被丢弃——尽管 pi-ai 本身支持 `toolChoice`。

结论：provider 级强制 tool-choice **无法由插件交付**，除非 patch 宿主源码（超出插件范围、升级易碎、有全局副作用）。因此只做 `tools-only` 提示层强指令，且 `resolveAcpConfig` 对 `tool-choice` fail-fast，避免给出无法兑现的配置承诺。

## 6. 测试（真实会话，不生造 case）

`tests/force-compress.test.ts`（FC-1..FC-8）使用从真实会话提取的 fixture：

- `tests/fixtures/real-session-excerpt.json`：真实会话的 24 条消息序列。
- `tests/fixtures/real-long-tool-result.txt`：同一真实会话里最长的一条 `tool/result`（13191 字符）——提供 kernel 判定可压缩 mass 所需的真实体量（没有它，nudge 会因 `no tier has effective compressible content` 被抑制）。

用真实 cordis bus（`root.waterfall('agent/pre-step'/'llm/stream')`）驱动，断言：

- FC-1 配置校验：默认 off、未知值拒绝。
- FC-2 **永不收窄工具**：即便在 nudge 压力下工具集也完全不变。
- FC-3 真实 nudge 使会话 pin，下一步追加**一条稳定强指令**，`compaction/summary` 落地解除。
- FC-4 失败的 compress 保持强指令、工具依然完整。
- FC-5 新 turn 清掉上一轮残留 pin（无 idle 事件）。
- FC-6 新 turn 若再次 nudge 则重新 pin（切换逻辑一致）。
- FC-7 **冻结请求回归**：`llm/stream` 必须原样放行冻结的 envelope，不被改写。
- FC-8 pin 按 session 隔离，兄弟会话不受影响。

## 7. 相关文档

- AGENTS.md design decision 10（forceCompress）、rule 18(c)（nudge 指导恢复）。
- docs/injection-governance-design.md（nudge 指导恢复的实证与回滚教训）。
