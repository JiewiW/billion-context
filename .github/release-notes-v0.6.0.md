# v0.6.0 — 可感知的压缩范围表 + 恢复可达的 T2/T3 块数触发

本版三项改动都来自真实长会话 `session-3c447ec6`（原生 compact 触发复盘）：范围表缺少来源身份导致模型把宿主运行时帧误当"老用户文本"跳过、陈旧 `[ACP-STATE]` 宿主帧进入可压区间被硬性拒绝、以及 T2/T3 块数触发阈值被设成形同关闭的 1000/2000。

## 1. 范围表携带来源身份（source labels）

nudge 的可压范围表每行新增 ` | src:<tag>×n` 后缀，标签由 `sourceTagOfEvent()` 判定：

| 标签 | 含义 |
|---|---|
| `user` | 真实用户发言 |
| `runtime-meta` | DSH 运行时快照（`runtime-context` / `ptc-mode` 等宿主内容行） |
| `host-frame` | `[ACP-STATE]` 每轮重建的宿主状态帧 |
| `tool` | 工具调用/结果 |
| `metadata` | 引擎写入的检查点/元数据 |
| `policy` / `relay` / `summary` | 注入策略 / 中继 / 历史摘要 |

**动机**：同一会话里 seq 11 是真用户问题、seq 13 是 `runtime-context` 运行时快照、seq 15 是 `[ACP-STATE]` 帧，但旧表三者都显示成 `text 100%`，模型推理 "seq 11、13、15 是老用户消息，压缩价值不大" 而整段跳过。带来源标签后运行时帧不再伪装成用户文本。模板侧新增 `{source}` 占位符（`src/prompts.ts`），`RANGE_TABLE_ALLOWED` 纳入 `source`，缺省为空 → 无来源信息时行格式不变。

## 2. 所有宿主状态帧退出可压范围

`buildCompressibleSeqRanges`（`src/region.ts`）的 barrier 条件加入 `isAmbientRow(event)`：**任何** `[ACP-STATE]` 行——不只当前 open turn 的守卫行——都从可压区间中剔除。

**动机**：宿主每轮重建 `[ACP-STATE]` 帧，压缩它回收不了任何持久 token；更糟的是把这些行写进摘要会触发 `summary contains [ACP-STATE], which marks a host-state frame rebuilt every turn` 硬性拒绝（本会话中一次 4 块批量压缩里 1 块因此被拒，另 4 块共回收 ~19963 tokens）。此前只有"当前守卫帧"被挡，陈旧帧仍会出现在范围表里诱使模型压缩后被拒。

## 3. T2/T3 块数触发恢复可达，并加 token-benefit 门

内核默认（`kernel/src/config.ts`）：

```
tiers.tier2Trigger: 1000 → 3
tiers.tier3Trigger: 2000 → 6
```

同时 `kernel/src/compress.ts` 的块数路径加 benefit 门：`t2CountReady = t2Count >= tier2Trigger && t2Pen >= minPressureBenefit`，`t3CountReady` 同理；`buildStatusReport` 的 `countReady` 同步这一判定。

**动机**：acp-kernel 0.0.101 把块数门槛从 5/10 抬到 1000/2000，使质量路径成为唯一触发路径；但 T2/T3 摘要远小于原始 T1 文本，`t2Pen` 长期达不到 1.5× growth step，导致 `session-3c447ec6` 全程 5 次压缩（4 次 T1 + 1 次宿主原生）中 T2/T3 触发为 0。降低门槛到 3/6 让块数路径重新可达，同时用 `minPressureBenefit` 门防止"一堆近空摘要靠块数触发无谓蒸馏"——这正是当初把门槛抬到 1000/2000 的原因。

**回放验证**（`session-3c447ec6`，200K 窗口，`minPressureBenefit=5000`）：

```
seq 16821 后: t2Count=1 t2Pen=1092 → 不触发
seq 39354 后: t2Count=4 t2Pen=1406 → 不触发（块数达标 4>=3，但 t2Pen 1406 < 5000）
```

turn4 结束时 active tier-1 块数已达新门槛 3，但摘要 token 总量远低于 benefit → gate 正确挡住无谓蒸馏。T3 因从未产生 tier-2 block（`t3Count` 恒为 0）自然不触发。这是**预期行为**：门槛恢复可达，但只有确有可压内容时才触发。

## 破坏性变更

无对外配置破坏。三项改动均向后兼容：来源标签是范围表新增字段、宿主帧排除只挡住本就不该压的行、T2/T3 块数门槛下调 + benefit 门只在原本就该触发蒸馏的会话里新增 T2/T3 nudge。默认 `forceCompress` 等行为不变。

## 验证

- `pnpm typecheck` / `pnpm build`：0 退出。
- `pnpm test`：**431 测试 / 418 通过 / 13 跳过 / 0 失败**。
- 针对性回归：`tests/ambient-frame.test.ts`（陈旧宿主帧排除 + 来源标签渲染）、`tests/prompts.test.ts`（`{source}` 模板快照）、`kernel/tests/tier-scale-separation.test.ts`（T2/T3 benefit 门 + 3/6 默认门槛）、`kernel/tests/sync-config.test.ts`（默认配置断言）。
