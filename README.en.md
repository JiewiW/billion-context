# dsh-proactive-compaction

A context-compaction backend for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). When a conversation grows long, it nudges the model to compact. Which span to compress and what the summary says are decided by the model, not by the plugin.

Forked early on from [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context) and maintained independently here since: the compaction kernel [acp-kernel](https://github.com/ranxianglei/acp-kernel) is vendored as-is in `kernel/`, and the DeepSeek Harness adapter layer (`src/`) is original work in this repo.

> Version 0.9.2, still under development; DeepSeek Harness itself is also in public beta. Not for production use — later versions may introduce breaking changes.

[中文](./README.md)

## How this differs from the host's built-in compaction

DeepSeek Harness's built-in `compaction-basic` generates a summary and replaces a span once usage crosses a threshold. This plugin takes a different path:

- As context pressure rises, the kernel inserts a hint just before the model request (called a nudge in the code) stating current usage and the ranges that may be compacted. Whether to compact, and which span, is the model's call.
- When the model calls `compress`, it writes the summary itself; the plugin makes no second summarization request.
- The summary is written into the session as a node, while the original messages remain in the append-only session log. `decompress` reads them back and `search_context` searches them.
- Real user messages, the current policy-file injection lines, and the skill directory are excluded. Covering them in a manual compaction fails with an error that names the editable span.

The one exception: when the provider explicitly reports that the context window is exceeded, the engine picks a valid span, performs one emergency compaction, and lets the request retry. The budget is 1 by default; set it to 0 to disable. This is the only automatic compaction that does not go through the model.

## Install

Requires Node >= 20. Verified on this machine with DSH 0.3.0-rc.1; earlier versions have not been verified here. The recommended way is the bundle, which needs no manual configuration:

```bash
dsh plugin --profile web add dsh-proactive-compaction
```

This adds the package and [cordis.patch.yml](cordis.patch.yml) to the profile's composition layer. The patch does two things: it disables `compaction-basic` (a realm can host only one `ctx.compaction` backend), and it mounts this engine on the host plane, so the four tools below, the `/acp-prune` command, nudges, and the prompt section apply to every mode in that profile.

Restart `dsh`, then open a new session and run `/acp-prune status` or have the model call `acp_status`. A block ledger in the output means the engine is mounted.

A plain `npm install dsh-proactive-compaction` installs the package without touching the profile, so you need to write the composition lines yourself:

```yaml
- id: compaction-basic
  disabled: true

- insert:
    - id: compaction-acp
      name: 'dsh-proactive-compaction'
```

`dist/` is committed to the repo, so installing from a git source needs no build step:

```bash
dsh plugin --profile web add github:JiewiW/dsh-proactive-compaction#v0.9.2
```

Install prerequisites, custom composition lines, and verification steps are in [docs/INSTALL.md](docs/INSTALL.md).

## What you get

Four model tools:

| Tool | What it does |
| --- | --- |
| `compress` | Replaces a seq range with a model-written summary, aligning boundaries to tool-call/result pairs. Summarizing a block's summary again yields a shorter one (tier 2 / tier 3). |
| `decompress` | Reads the original text back from the session log, read-only; large blocks are paginated. |
| `search_context` | Searches summaries and original text by keyword, with links back to the owning block. |
| `acp_status` | Shows the current context breakdown, the block ledger, nudge decisions, and each block's seq range; supports drilling into a block or message. |

The slash command `/acp-prune` has four subcommands: `status`, `compress`, `decompress`, and `config`. `status` also shows the window source and output reserve that `acp_status` omits; `config` changes settings at runtime.

The web settings page gains a "Context Compression (ACP)" tab with a force-compression allowlist and a "Compression Analysis" view (pick a session .jsonl and count the compressibility of injected frames locally in the browser — nothing is uploaded and no model is called).

## Configuration

The context window is detected automatically: first from the host's session projection, then from the model API, falling back to 128000. You normally do not need to set `modelContextLimit`.

Nudge timing is driven by three usage-ratio thresholds, 0.45 / 0.70 / 0.85 by default. A single preset name selects a set:

| `preset` | min / max / emergency | Effect |
| --- | --- | --- |
| `preserve` | 0.55 / 0.78 / 0.93 | Keep as much context as possible; nudge only near the limit |
| `relaxed` | 0.50 / 0.75 / 0.90 | Nudge a little earlier than preserve |
| `balanced` | 0.45 / 0.70 / 0.85 | Same as the defaults; choosing it changes nothing |
| `efficient` | 0.40 / 0.60 / 0.78 | Trim more often |
| `aggressive` | 0.30 / 0.50 / 0.70 | Nudge earlier and more frequently |

A preset fills in only the thresholds you have not set explicitly; explicit values win. A misspelled preset name or thresholds out of order fail at engine startup.

Nine keys can be changed at runtime, by editing `~/.dsh/settings.yaml` or using `/acp-prune config`:

```bash
/acp-prune config set nudgeMaxContextLimitPct 0.72
/acp-prune config reset nudgeMaxContextLimitPct
```

The keys are `modelContextLimit`, `autoModelContextLimit`, `nudgeMinContextLimitPct`, `nudgeMaxContextLimitPct`, `nudgeEmergencyThresholdPct`, `autoNudge`, `forceCompressPlugins`, `acpStatusProtectFlags`, and `acpStatusCompressibleOnly`.

| Key | Default | Effect |
| --- | --- | --- |
| `acpStatusProtectFlags` | `true` | Screens the `acp_status` range rows with the same rules compress applies, flagging rows that would be rejected wholesale (user turns, injected frames, tool call/result pairs) as ⚠ not foldable. Off restores the legacy unflagged listing. |
| `acpStatusCompressibleOnly` | `false` | When on, `acp_status` lists only ranges you can fold as-is — protected user turns and injected frames disappear from the list entirely (not flagged, but invisible). **When to turn it on**: if you keep picking un-foldable ranges from `acp_status` and hitting repeated guarded rejections; keep it off if you need to see how much of your context is protected and how much space it takes. Affects only the `acp_status` range list — not nudges, not compression itself, not the per-message view. |

Other settings go in the `config:` field of the composition line; override the bundle's default line with a `compaction-acp` entry carrying the same id:

| Key | Default | Effect |
| --- | --- | --- |
| `autoTools` / `autoCommand` / `autoNudge` | `true` | Whether to register tools, the command, and nudges |
| `forceCompress` | `off` | `tools-only` appends a firm compression instruction after a nudge without changing the tool list |
| `maxOverflowRetries` | `1` | Number of automatic retries after a context-window overflow |
| `settingsEnabled` | `true` | Whether to hook into runtime settings |
| `prompts` | — | Override the text templates for nudges, the range table, the system prompt section, and tool descriptions; placeholders are validated at construction |
| `coreOverrides` | — | Override the kernel `Config` directly; last same-named key wins |
| `ambient` | On, 600-char body limit | Inject one host-status frame per turn (currently the background job list), protected for the current turn only |
| `ambientProvider` | Reads `ctx.jobs` | Supply custom status-frame text; returning null skips injection for that turn |

Design background and full details are in [docs/](docs/).

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
npm run analyze:compressibility -- <session.jsonl> --pretty
```

`kernel/` is the vendored upstream compaction kernel; `src/` is the DeepSeek Harness adapter layer (session-event projection, persistence transactions, tools, nudges, settings, status frames). `dist/index.js` is self-contained and links only to `@deepseek-ai/*` seam packages supplied by the host. Tests are in `tests/` and design documents in `docs/`.

## Origin and license

MIT. The compaction kernel [acp-kernel](https://github.com/ranxianglei/acp-kernel) comes from ranxianglei, is vendored as-is in `kernel/`, and is inlined into `dist/` at build time. The default behavior follows the design baseline of [billion-context-pi](https://github.com/ranxianglei/billion-context-pi), and the ACP approach originates from [opencode-acp](https://github.com/ranxianglei/opencode-acp); all three are MIT. The adapter layer is original work in this repo. License texts are in [LICENSE](LICENSE), [LICENSE-acp-kernel](LICENSE-acp-kernel), and [NOTICE](NOTICE).
