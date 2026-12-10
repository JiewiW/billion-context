# 宿主状态帧注入设计（host-state frame / `[ACP-STATE]`）

> **状态**：已实现（v0.3.0 之后，未发版）。依据 `docs/billion-context-状态注入方案-可行性评估-20261209.md`（四维评估 7/5/4/6）与 `D:\Download\billion-context-状态注入改动方案.md`（v0.3.0 改动方案）落地，并按评估文档的 P0 结论**修订了原方案的四处实现路径**（见 §7）。
> **一句话**：让「每轮都会变化」的宿主状态（今天：后台任务清单）以**一条尾部注入**进入上下文，只在**当前回合**受保护、跨回合可压、**绝不写入摘要**。

## 0. 结论先行

| 项 | 决定 |
|---|---|
| 通道 | 私有 `agent/pre-step` listener（**独立注册**，不复用 nudge listener） |
| 标记 | `[ACP-STATE] turn=<n>`，**由引擎写**，宿主不参与 |
| 上限 | 默认 600 字符（≈150 token），超出标 `…(truncated)` |
| 回合内保护 | 只保护「最新一条且属于当前 open turn」的那一条；`findOpenTurn === null` 则一条都不保护 |
| 摘要 | 两道闸：系统提示规则 + **`applyCompression` 之前**的硬拒 |
| 不改 | 内核、依赖版本、`protectedTools`、系统提示 section 通道 |

## 1. 为什么需要这个通道

后台任务清单有三个互相矛盾的要求：

1. **每轮都在变**（任务启动/退出），所以不能放进稳定前缀——放进去一次就永久过期；
2. **必须每轮重建**，所以不能进摘要——摘要是它那段范围的**唯一记录**，冻结一条「3 个任务在跑」会让模型永远对着一个死掉的回合推理；
3. **回合内必须可见**，否则模型会在同一输出文件上起第二个写入者、或重复占用同一把锁。

尾部 + 每轮重建 + 拒绝写入摘要，是同时满足三条的唯一形状。

## 2. 通道选择：为什么不用 `systemPrompt.context()`

评估文档（A）指出宿主已有官方通道 `systemPrompt.context()`（`dsh-system-prompt` `lib/types/index.d.ts:275`），语义已覆盖「每轮重建 / 可压 / 不抢用户回合保护 / 内容未变不重投」，`dsh-user-approval`、`dsh-working-directory`、`dsh-subagent` 都在用，且能省掉 `messages.ts`/`region.ts`/`prompts.ts` 三处改动。

**仍然选私有通道，理由是可验证的三条**：

1. **标记的所有权**。`[ACP-STATE]` 是本特性的**唯一抓手**——守卫集合、摘要闸、去重全靠它。走 `systemPrompt.context()` 意味着文本由各宿主插件自己拼，标记就成了**约定**而非**保证**：任何一个宿主把这段文本当普通上下文投影出去，摘要闸就失去识别能力，而摘要闸失效的后果是**不可撤销**的（见 §5）。私有通道让引擎成为唯一写者，标记变成结构性事实。
2. **注入位置**。`systemPrompt.context()` 的内容落在 context section，位置由宿主决定；本特性需要「永远在 tail、且在 nudge 之后」，以便与 `stripOrphanedSurfaceToolMessages` 的清理顺序配合。私有 listener 直接控制位置。
3. **拒绝语义的可达性**。摘要闸需要区分「这一行是瞬时帧」与「这一行是普通 metadata」。走官方通道时该行与其他 context 行同形，识别只能靠文本前缀——和私有通道一样，但私有通道**至少**能保证前缀一定存在。

**代价（明确记账）**：多维护 `messages.ts` / `region.ts` / `prompts.ts` 三处改动；尾部每轮注入使 cached prefix 每轮失配一次，600 字符 ≈ 150 token × 轮数（50 轮 ≈ 7.5K token 额外 miss）。这是**设计代价，不是缺陷**——把会变的状态放进稳定前缀，代价只会更大（一次 miss 换永久过期）。

## 3. 注入（src/index.ts）

`ctx.on('agent/pre-step')`，**与 nudge listener 分开注册**：

- waterfall 里一个 handler 只能调一次 `next()`，两个 listener 会自然嵌套，先注册的包住后注册的；
- 若并进 nudge listener，状态帧就会绑上 `autoNudge`——用户关掉 nudge 会**静默**失去任务清单；
- 分开注册让位置固定为「nudge 之后、tail」。

**硬约束（评估文档 P0-1）**：`ambientProvider` 返回 `null`/空串时必须 `return decision`，**绝不构造空 `messages`**。依据 `dsh-agent-loop lib/index.js:798-802`：`if (phase.step === 0 && decision.messages.length === 0) { turnEnds = {kind:'completed'}; return false }`——step 0 的空消息会让回合**静默结束**。测试 `ambient 15` 用「默认 handler 返回空数组」这一最坏情形钉住该行为。

消息形状：`createUserMessage({ content:[{type:'text',text}], source:{ kind:'plugin:billion-context' } })`。`billion-context` 已在 `METADATA_PLUGINS`（`src/messages.ts`），因此该行归类 `metadata` → `isRealUserTurn` 返回 `false` → **不会**被误判成用户发言，也不会赢得用户回合保护。

**去重**：比较的是帧的**身份**（`ambientIdentityOf`，`src/ambient.ts`）——整行去掉 elapsed 时间字段之后的文本。两半都load-bearing：

- **elapsed 字段剔除**：`elapsedOf` 是墙上时钟读数，所以描述一个**未变化的运行中任务**的帧，每一步都会和它自己的上一份不同。按全文比较，这个闸对运行中任务**永不生效**，于是每步注入一条新帧——每条都是一条新的 tail 行，为**零新信息**打断 prompt 前缀缓存（实测：一个 16 步的回合里 8 条帧，每步一条，全部描述同一个**已退出**的 bash 任务）。
- **`turn=` 戳保留**：回合内戳不可能变，同正文即同一行（跳过）。跨回合戳**必须**不同——沿用上一回合的行会让帧带着一个已不再 open 的回合号，而 `ambientGuardSeqOf` 正是拿内嵌序号与 open 回合比对，那会**一条都不保护**（用一个消息换掉整个保护，不划算）。

剔除只针对**独立的** elapsed 字段（两侧为空白或行首尾）；任务 label 被 `JSON.stringify` 引号包裹，里面恰好含 `5m` 这类字样不会被误删（`ambient 11c` 钉住）。所有**可行动**的信息都留在身份里：状态词（含 `exited(码)`）、任务 id、label、progress、行的顺序——所以任务启动/结束/进度变化/新回合接管都仍会重新注入，只有秒数在走不再注入。

扫 surface 而非 log：已被压掉的帧模型看不见，拿它去重会压掉模型真正丢失的信息。

**错误姿态**：provider 抛错 → `logger.warn` + 返回未改动的 decision。状态帧是优化，不是正确性要求。

## 4. 回合内保护（src/region.ts）

`ambientGuardSeqOf(session)` 返回「最新一条且属于当前 open turn 的帧」的 seq，或 `null`。

- 只保护**一条**：帧每回合重建，只有最新那条的内容不过期；更老的副本已经被取代，保护它们只是挡住模型能做的清理。
- 只在**回合内**保护：回合结束后没有任何东西会刷新它。
- **内嵌回合号优先于日志相邻性**：`findOpenTurn` 在「回合没正常结束」（崩溃、硬杀）时会返回一个**陈旧的**回合号。此时若按相邻性保护，会一直保护一个早已被取代的帧。所以读帧内嵌的 `turn=<n>`：与日志不一致就**一条都不保护**（fail-open toward compressibility）——错误保护会挡住清理，错误放开只是多注一次。

**两套保护集必须同时改（评估文档的关键结构发现）**：

| 集合 | 位置 | 服务的消费者 |
|---|---|---|
| `guardedSurfaceSeqsOf` | 导出 | compress **硬拒**（`tools.ts`、`commands.ts`） |
| `protectedSurfaceSeqs` | 模块私有 | 范围表**几何**（`buildCompressibleSeqRanges`，`preserveRecent` 默认 5） |

只改前者会出现「compress 硬拒但 `acp_status` 范围表仍标可压」——模型被展示一个它提交后会被拒的范围（`evt_8788bf9e` 记录过的 bug 形态）。两处都调**同一个** `ambientGuardSeqOf`，由构造保持一致。测试 `ambient 10` 钉住这条不变量。

## 5. 两道闸

**闸一（`src/prompts.ts`）**：系统提示追加一句——帧是瞬时的、每轮重建，不得写入摘要，含帧的范围整段略过。

**闸二（`src/tools.ts` + `src/commands.ts`）**：摘要含 `[ACP-STATE]` → 拒绝。

**落点必须在 `applyCompression` 之前**（评估文档 P0-2）：`handleCompress` 在 `applyCompression` 之后**立即** `env.store.set(session, applied.state)` 推进内核状态；事后拒绝会留下「内核已建块、适配层未落盘」的状态分裂——本引擎最严重的失败形态。拒绝时内核**从未见过**该范围。测试 `ambient 13` 同时断言「块数不变」与「surface 节点数不变」。

**为什么是拒绝而不是警告**：摘要不可撤销。一次白压只是浪费；一条把帧冻进摘要的块，只能靠 decompress + 重压整段来修。误拒的代价是重写一次摘要，误收的代价是永久的——所以偏向拒绝。

**识别方式（刻意为之）**：纯文本 `includes`。标记是模型自写自由文本里**唯一**可用的抓手；系统提示已把规则说清楚，合规的模型不会触发。一段**讨论**标记的摘要（例如引用本条规则）与一段**复制**了帧的摘要无法区分——两个方向都偏向拒绝。

## 6. 宿主台账的真实形状（评估文档 P1-7）

`ctx.jobs: JobRegistry`，`list(caller?): JobView[]`。`JobView` 有 `id/kind/label/owner/status/progress/detail/startedAt/finishedAt/output`，`JobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'`。

**没有 pid、没有独立退出码字段**——退出码只能从 `detail` 字符串里提取（如 `exit code: 3`）。`dsh-jobs-local` 用进程内 `Map`（`lib/index.js:377`），**DSH 重启即失**。

因此方案 §5 的四态（running / exited / interrupted / unknown）只能这样映射：

| 方案 | 实际 | 处理 |
|---|---|---|
| running | `running`/`stopping` | 原样，且排在最前（唯一可行动的一类） |
| exited(码) | `completed`/`failed`/`killed` + `detail` 里的码 | 有码则渲染 `exited(3)`，无码渲染状态词 |
| interrupted | **无对应字段** | 不假装能判定 |
| unknown | 台账无记录 | **显式声明「本 DSH 进程内无记录」** |

`interrupted` 这一态**无法在插件侧完成**——它需要宿主侧台账持久化（方案 §5 的前置条件，本仓库单独做不到）。所以空台账时**不能**回「无后台任务」：`setsid`/`nohup` 起的任务在 DSH 死后还在跑，回「无任务」会让模型重跑（同一输出文件双写、同一锁双重占用）。空台账的文案因此显式写明「DSH 侧无记录 ≠ 任务未曾发生，重跑前先查输出文件」（测试 `ambient 3`）。

## 7. 按评估文档 P0 修订的四处（与原方案的差异）

| 原方案 | 评估文档 | 实际实现 |
|---|---|---|
| §2.2 注入位置「排在 `stripOrphanedSurfaceToolMessages` 之后、autoNudge 早退之前」 | **自相矛盾**：早退之前拿不到 `decision.messages` | 独立 listener，`await next()` 之后拼 tail |
| §4 闸二落在「既有校验链」 | 适配层**没有**这条链（全仓 grep `rangeError`/`minSummaryLength` 零命中） | 在 `handleCompress` 循环内、`applyCompression` 之前硬拒；`/acp-prune compress` 同步 |
| §2 `ambientProvider` 作为配置项 | 函数**不能**经 schemastery 配置注入（`settings.ts` 明确排除 function 值） | `ambientProvider` 留在 `AcpConfig`（composition 层），默认 provider 由引擎从 `ctx.get('jobs')` 现取 |
| §3 回合内保护 | 只改 `guardedSurfaceSeqsOf` 会造成两集分裂 | 两集合同调 `ambientGuardSeqOf`；并用帧内嵌回合号兜底「回合未正常结束」 |

另：`ambient.enabled` / `ambient.maxChars` 是标量，可以进配置；`ambientProvider` 不能——这条差异在 `src/config.ts` 的 `AmbientConfig` 注释里写死，防止后人"顺手"把它挪进 settings。

## 8. 测试（`tests/ambient-frame.test.ts`，24 条）

| 组 | 断言 |
|---|---|
| 注入形状 | 标记由引擎写、回合号可读回；同插件名的非帧行（compress-pair stub）不被误判；空台账仍报且说明范围；截断有标记且不吃掉标记行；running 优先、settled 新→旧；`exited(码)` 透传 |
| 回合内保护 | 一回合三帧只保最新；`turn/end` 后一条都不保且旧帧可压；**陈旧 open turn 下旧回合的帧不受保护**；硬拒集与范围表几何对同一行结论一致；**身份去重**（turn 戳参与、elapsed 秒数不参与）、状态/退出码/进度/任务增减变化则注入、label 里的时间字样不被误删；**端到端**：同一运行中任务连续多步只注入一次，任务结束与新回合各重新注入一次 |
| 摘要闸 | 只认标记；含标记的摘要被拒且**块数与 surface 节点数都不变**；同一跨度换干净摘要仍能落地（不是无差别拒绝） |
| 引擎接线 | provider 返回 null → decision **原样返回**（最坏情形：默认 handler 给空数组）；正文成为一条 tail 行；`ambient.enabled:false` 完全不注入；provider 抛错只损失帧不损失回合 |

## 9. 已知代价与不做的事

- **不做**：写系统提示 section、进 `protectedTools` 永久保护、用 `acp_rule` 存清单（300 字符/50 条上限、无 in-place 更新）。
- **不做**：合并注入以改善缓存命中——合并只改变 miss 的**形状**，不改变「每轮必然失配」这一事实。
- **不做**：acp_rule 移植到宿主侧持久化——那是解耦的第二阶段，依赖宿主台账先持久化。
- **代价**：尾部每轮失配（见 §2）；标记是识别与校验的唯一抓手，因此**必须**由引擎写。
