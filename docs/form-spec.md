# billion-context 注入帧规范（`source.form`）

> **给 LLM 的一页版**：你在改别的插件时，只看这一份就能改对。
> 版本：1.0 · 适用 billion-context ≥ 0.6

---

## 一句话

你的插件往会话里注入 `user/message` 时，在 `source` 里加一个字段：

```js
source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: '<三个标签之一>' }
```

`form` 只有三个合法值。**不加 `form`，你注入的每一帧都会被当作永久屏障，既占位置又把别人的可压段切碎。**

---

## 三个标签，选一个

| `form` 值 | 含义 | billion-context 会怎么处理 | 你该选它，当…… |
|---|---|---|---|
| `all` | 可全部压缩 | 旧帧和最新一条都可被压掉 | 你的注入是**一次性催办/提示**，压掉不丢任何事实 |
| `latest` | 保留最新一条 | 只保留该族最后一条，其余可压 | 你的注入是**状态快照**，旧快照已被新快照完全覆盖 |
| `protected` | 保护 | 永不压缩，且作为分段屏障 | 你的注入带**不可重建的信息**（历史结论、累积知识、策略、目录） |

**默认值**：不写 `form` = `protected`。

---

## 怎么选：一条自问即可

> **把这条注入删掉，模型之后还能自己重新得到这个信息吗？**

- **能，而且它本来每轮都会重新发** → `all`（催办、心跳、进度提示）
- **能，只要最新那条还在** → `latest`（当前状态、时间、工作目录、任务清单）
- **不能，删了就永久丢了** → `protected`（累积结论、决策记录、AGENTS.md、技能目录）

---

## 三个真实例子

### 例 1：周期提醒 → `all`

```js
// dsh-subtodo-trace：每 N 步提醒一次"该打点了"
source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: 'all' }
```

旧的提醒压掉后，下一次提醒会重新来。**零信息损失**，且原本 31 条同类帧只值 3281 字符。

### 例 2：状态快照 → `latest`

```js
// runtime-context：工作目录、平台、shell 说明（宿主实际声明的 tag 是 snapshot）
source: { kind: 'runtime-context', form: 'snapshot', sections: [...] }
```

旧快照的每个字段都被新快照包含。保留最新一条即可。

> 实测修正（2026-12 审计 session-5763e635）：宿主没有用 `latest`，而是声明
> `form: 'snapshot'` —— 三个裁剪 tag 之外的私有词表，所以 `formTagOf` 读不到它。
> 引擎因此**不靠 form tag 猜快照语义**，而是用 `isHostSnapshotRow` 认 `snapshot`
> tag 与 `runtime-context` / `time-context` 两个 kind，再按家族只守**最新可见一份**
> （`newestSnapshotSeqsOf`）：旧副本可折，折最新一份会让宿主在下一 step 原样重贴
> （dsh-agent-loop `runtime-context.ts` 的 retained + `sourceEventSeqs` 重发门）。
> `time-context` 同理（E 审计：它曾因 kind 未入表而被当成永久屏障）。

### 例 3：累积结论 → `protected`

```js
// dsh-derive-watcher：每次注入不同的历史结论 j_0006 / j_0013 ...
source: { kind: `plugin:${PLUGIN_ID}`, plugin: PLUGIN_ID, form: 'protected' }
```

实测这类帧的**独有信息占比 0.81**——19 条历史帧合计有 21 行只存在于旧帧。压掉就是真丢。**这是 `protected` 的正确用法，不是保守，是准确。**

---

## 改完的后果（请读完再动手）

### 选 `all` 或 `latest` 的后果

1. 你的旧帧会从模型视野里消失（原文仍在磁盘日志，可通过 `decompress` 取回）
2. **你的帧不再把可压段切碎**——这一点比省下的 token 更重要：

   > 实测：`dsh-subtodo-trace`（31 条）与 `dsh-derive-watcher`（19 条）每 200~240 个 seq 出现一次，把内核分好的大块切成 506~1260 tokens 的碎块，导致 T2 蒸馏的 `minPressureBenefit` 门槛永远过不去，压缩收益从 38383 tokens 衰减到 6209 tokens。
   >
   > 数据口径：维护者本机会话日志的一次性实测（2026-12），仓库不附带样本会话，数字只用来说明量级与机制，不承诺在任何会话上复现。可复算的指标固化在 `scripts/analyze-compressibility.mjs`（对任意 `.jsonl` 输出同口径的 JSON）。

3. 若你选错（本该 `protected` 却选了 `all`），模型会**永久失去**那段信息，且不会报错

### 选 `protected` 的后果

1. 你的帧安全，永不丢失
2. 但**每一帧都是一道屏障**。如果你高频注入且信息高度重复，你就是在持续损害整个会话的压缩能力
3. 若你的注入是"每轮重发且内容基本一样"，`protected` 是**错的选择**——应该用 `latest`

---

## 常见误判

| 你可能想选 | 实际应选 | 原因 |
|---|---|---|
| `protected`（怕丢东西） | `all` / `latest` | 高频重复帧用 `protected` 会让可压池塌缩（附录量级） |
| `all`（因为"就是提醒"） | `latest` | 若最新一条本身有用（如"当前承诺是什么"），留一条 |
| 不加 `form`（省事） | 必须加 | 不加 = `protected`，且**面板无法区分"没加"和"加了 protected"** |

---

## 关于面板白名单（用户侧，不是你的责任）

用户可以无视本规范，在设置页的「上下文压缩 (ACP)」标签页（`forceCompressPlugins`）里把某个插件勾进白名单——**该插件的全部注入会被强制视为可压**，覆盖你声明的 `form`。直发 kind 的注入方按 kind 名匹配。

所以：**声明 `form` 是你保护自己信息的唯一手段。** 不声明，用户一个勾选就能把你的累积结论压掉。

---

## 附：引擎自身产物不走这张表

`compact-checkpoint`（压缩产物）有独立的三级语义，不受 `form` 管辖：

| 压缩层级 | 对 checkpoint 的行为 |
|---|---|
| T1 | **保护**（不可再压） |
| T2 | 可压（蒸馏） |
| T3 | 可压（浓缩） |

同理，`minCompressRange: 5000` 这道最小字符闸门**只作用于 T1**。T2/T3 面对的本就是被 T1 切碎的轨迹，若沿用 5000 字符门槛会永远无法触发。

---

## 检查清单（改完自查）

- [ ] `source.form` 是我**显式写的**，不是继承自别处的默认值
- [ ] 值是 `all` / `latest` / `protected` 三者之一（大小写敏感）
- [ ] 我用了「删掉后能否重新得到」这条自问，而不是凭直觉
- [ ] 若是 `protected`，我确认过它的内容**不可由最新一条重建**
- [ ] 若是 `all`/`latest`，我确认过它**不会因为消失而破坏其他机制**（例如技能目录消失会永久失去技能发现）
