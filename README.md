# dsh-proactive-compaction

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的上下文压缩后端。对话变长时，它提醒模型该压缩了；压缩哪一段、摘要怎么写，由模型自己决定。

早期 fork 自 [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context)，此后由本仓独立维护：压缩内核 [acp-kernel](https://github.com/ranxianglei/acp-kernel) 原样内置在 `kernel/`，DeepSeek Harness 适配层（`src/`）为原创。

> 当前版本 0.9.2，仍在开发中；DeepSeek Harness 自身也处于公开测试版。请勿用于生产环境，后续版本可能有破坏性变更。

[English](./README.en.md)

## 和宿主自带压缩的区别

DeepSeek Harness 自带的 `compaction-basic` 在用量到阈值时自动生成摘要，替换掉一段消息。本插件走另一条路：

- 上下文压力上升时，内核在模型请求前插入一段提示（代码里叫 nudge），说明当前用量和可以压缩的范围；压不压、压哪段由模型决定。
- 模型调用 `compress` 时自己写摘要，插件不再发起第二次摘要请求。
- 摘要作为节点写进会话，原始消息仍留在只追加的会话日志里，可以用 `decompress` 读回、用 `search_context` 搜到。
- 真实用户消息、当前的策略文件注入行、skill 目录不参与压缩；手动压缩覆盖到它们会直接报错并指出可改的区间。

唯一的例外：provider 明确返回上下文超窗时，引擎会自己挑一段合规范围做一次紧急压缩，再让请求重试，预算默认 1 次（`maxOverflowRetries`，设 0 关闭）。这是唯一不经模型的自动压缩。

## 安装

需要 Node >= 20。适配 DSH 0.3.0-rc.1（本机验证可用）；更早的版本没有在本机验证过。推荐用 bundle 安装，装完不用手工配置：

```bash
dsh plugin --profile web add dsh-proactive-compaction
```

这条命令会把包和 [cordis.patch.yml](cordis.patch.yml) 挂进该 profile 的组合层。补丁做两件事：禁用 `compaction-basic`（同一 realm 只能有一个 `ctx.compaction` 后端），以及把本引擎挂到 host 平面——下面四个工具、`/acp-prune` 命令、nudge 和提示词段对该 profile 的所有模式生效。

装完重启 `dsh`，新开会话执行 `/acp-prune status`，或让模型调用 `acp_status`，能看到块账本就说明挂上了。

纯 `npm install dsh-proactive-compaction` 只装包、不改 profile，需要自己写组合行：

```yaml
- id: compaction-basic
  disabled: true

- insert:
    - id: compaction-acp
      name: 'dsh-proactive-compaction'
```

`dist/` 已提交到仓库，从 git 源安装不需要构建：

```bash
dsh plugin --profile web add github:JiewiW/dsh-proactive-compaction#v0.9.2
```

安装前提、自定义组合行和验证步骤见 [docs/INSTALL.md](docs/INSTALL.md)。

## 装完多了什么

四个模型工具：

| 工具 | 作用 |
| --- | --- |
| `compress` | 用模型写的摘要替换一段 seq 范围，边界自动对齐到 tool-call/result 配对点；对某个块的摘要再压一次会得到更短的摘要（tier 2 / tier 3） |
| `decompress` | 从会话日志读回被压缩的原文，只读；大块分页返回 |
| `search_context` | 在压缩块的摘要和原文里按关键词搜索，结果回链到所属块 |
| `acp_status` | 显示当前上下文构成、压缩块账本、nudge 判定和块对应的 seq；支持按块、按消息钻取 |

给人用的斜杠命令 `/acp-prune`，子命令是 `status`、`compress`、`decompress`、`config`。`status` 比 `acp_status` 多显示窗口来源和输出预留，`config` 用来热改设置。

web 端设置页会多一个「上下文压缩 (ACP)」标签页，里面有强制压缩白名单和「压缩分析」（选一份会话 .jsonl，在浏览器本地统计各注入帧的可压缩性，不上传、不调模型）。

## 配置

窗口大小默认自动探测：先读宿主会话投影，没有就从模型 API 探测，都失败回退 128000。一般不需要设 `modelContextLimit`。

nudge 的触发时机由三个用量占比阈值决定，默认 0.45 / 0.70 / 0.85。也可以用一个词选档：

| `preset` | min / max / emergency | 效果 |
| --- | --- | --- |
| `preserve` | 0.55 / 0.78 / 0.93 | 尽量保留上下文，接近上限才提醒 |
| `relaxed` | 0.50 / 0.75 / 0.90 | 比 preserve 稍早提醒 |
| `balanced` | 0.45 / 0.70 / 0.85 | 与默认值相同，选它等于不改 |
| `efficient` | 0.40 / 0.60 / 0.78 | 更勤快地修剪 |
| `aggressive` | 0.30 / 0.50 / 0.70 | 更早更频繁 |

`preset` 只填你没显式设置的阈值，显式值优先；拼错名字或三个阈值顺序颠倒会在引擎启动时报错。

下面九个键可以运行时热改，编辑 `~/.dsh/settings.yaml` 或用 `/acp-prune config`：

```bash
/acp-prune config set nudgeMaxContextLimitPct 0.72
/acp-prune config reset nudgeMaxContextLimitPct
```

`modelContextLimit`、`autoModelContextLimit`、`nudgeMinContextLimitPct`、`nudgeMaxContextLimitPct`、`nudgeEmergencyThresholdPct`、`autoNudge`、`forceCompressPlugins`、`acpStatusProtectFlags`、`acpStatusCompressibleOnly`。

| 键 | 默认值 | 作用 |
| --- | --- | --- |
| `acpStatusProtectFlags` | `true` | `acp_status` 区间表按压缩时的同一套规则筛查，把会被整批拒绝的行（用户提问、注入帧、工具调用/结果配对）标上 ⚠ 不可压。关闭则回到不带标注的旧版列表。 |
| `acpStatusCompressibleOnly` | `false` | 打开后 `acp_status` 只列“照着压就行”的可压区间——受保护的用户提问、注入帧直接从列表消失（不是标注，而是看不见）。**什么时候打开**：如果你经常从 `acp_status` 选到压不动的区间、反复被 guarded 拒绝，就打开；若你需要观察上下文里到底有多少内容被保护、占了多大空间，保持关闭。只影响 `acp_status` 的区间列表，不影响 nudge、压缩本身和“每页消息”视图。 |

其余配置写在组合行的 `config:` 里，用同 id 的 `compaction-acp` 行覆盖 bundle 默认行：

| 键 | 默认值 | 作用 |
| --- | --- | --- |
| `autoTools` / `autoCommand` / `autoNudge` | `true` | 是否注册工具、命令、nudge |
| `forceCompress` | `off` | `tools-only` 在 nudge 后追加一条要求压缩的强指令，不改工具列表 |
| `maxOverflowRetries` | `1` | 超窗自动抢救次数 |
| `settingsEnabled` | `true` | 是否接入运行时设置 |
| `prompts` | — | 覆盖 nudge、范围表、系统提示段、工具描述的文案模板，构造期校验占位符 |
| `coreOverrides` | — | 直接覆盖内核 `Config`，同名键最后生效 |
| `ambient` | 开启，正文上限 600 字符 | 每轮注入一条宿主状态帧（当前是后台任务清单），只在当前回合受保护 |
| `ambientProvider` | 读 `ctx.jobs` | 自定义状态帧正文；返回 null 表示本轮不注入 |

各项的设计背景和完整说明见 [docs/](docs/)。

## 开发

```bash
npm install
npm run typecheck
npm test
npm run build
npm run analyze:compressibility -- <session.jsonl> --pretty
```

`kernel/` 是内置的上游压缩内核，`src/` 是 DeepSeek Harness 适配层（会话事件投影、持久化事务、工具、nudge、设置、状态帧）。`dist/index.js` 自包含，只外链 `@deepseek-ai/*` 接缝包，由宿主提供。测试覆盖在 `tests/`，设计文档在 `docs/`。

## 来源与许可

MIT。压缩内核 [acp-kernel](https://github.com/ranxianglei/acp-kernel) 来自 ranxianglei，原样内置在 `kernel/` 并在构建时内联进 `dist/`；默认行为的设计基线是 [billion-context-pi](https://github.com/ranxianglei/billion-context-pi)，ACP 思路源自 [opencode-acp](https://github.com/ranxianglei/opencode-acp)，三者均为 MIT。适配层是本仓原创。许可证原文见 [LICENSE](LICENSE)、[LICENSE-acp-kernel](LICENSE-acp-kernel) 和 [NOTICE](NOTICE)。
