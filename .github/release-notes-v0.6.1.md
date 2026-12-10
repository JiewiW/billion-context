# v0.6.1 — 修复 v0.6.0 tag 内 dist 陈旧（建议3 未生效）

**这是一个发布缺陷修正版。** v0.6.0 的 git tag 指向的 `dist/index.js` 是陈旧的：建议 1（来源标签）与建议 2（宿主帧排除）在，但**建议 3 完全缺失**——`tiers.tier2Trigger` 仍是 `1000`、`tier3Trigger` 仍是 `2000`，块数路径的 `minPressureBenefit` 门也不存在。因此通过 `github:JiewiW/billion-context#v0.6.0` 安装的用户，实际拿到的建议 3 行为与 0.5.3 无异。

## 根因

`package.json` 的 `build` 脚本原本是：

```json
"build": "tsup && tsc --emitDeclarationOnly"
```

**不含 `build:kernel`。** 而 `tsup.config.ts` 用 `noExternal: ['acp-kernel']` 把 kernel **内联**进 dist——内联的是 `kernel/dist`（构建产物），不是 `kernel/src`。发 v0.6.0 时本地只跑了 `pnpm build`，`kernel/dist` 仍停留在改 kernel 之前的产物，于是内联了旧阈值。

CI 与 dist-bot 都**先跑 `build:kernel`**，所以它们自动刷新的 `dist/` 是正确值（远端 master 的 `63306244` 已含 `3/6` 与 benefit 门）。**只有 v0.6.0 tag 指向的那个提交是错的**，而 tag 正是 `#v0.6.0` 安装方式的内容来源。

## 修复

1. **`build` 脚本并入 `build:kernel`**：

```json
"build": "npm run build:kernel && tsup && tsc --emitDeclarationOnly"
```

以后任何人本地跑 `pnpm build` / `npm run build` 都不会再漏掉 kernel 重建，dist 与 kernel 源码不会再脱节。

2. **重建 `dist/`**：现在 `dist/index.js` 含正确的 `tier2Trigger: 3, tier3Trigger: 6` 与三处 `minPressureBenefit` 门（`t2CountReady` / `t3CountReady` / 状态报告的 `countReady`）。

## 本地 pnpm 环境的额外陷阱（仅记录，不改变 CI）

pnpm 安装 `"acp-kernel": "file:./kernel"` 时按 kernel 的 `files: ["dist", ...]` **打包复制**到 `node_modules/.pnpm/acp-kernel@file+kernel/`；若复制发生时 `kernel/dist` 不存在（全新 clone 的常态，因为 `kernel/.gitignore` 忽略 `dist/`），副本就永久缺 `dist`，`tsup` 解析 `acp-kernel` 时报 `Could not resolve "acp-kernel"`。CI 用 `npm ci`，npm 对 `file:` 建的是**符号链接**指向 `kernel/`，所以 CI 一直正常。

本地 pnpm 环境的正确顺序是：**先 `npm --prefix kernel run build` 生成 `kernel/dist`，再 `pnpm install` 让副本包含它**。`build` 脚本现在内建了第一步。

## 验证

- `npx tsup` + `npx tsc --emitDeclarationOnly`：0 退出
- `pnpm test`：**431 测试 / 418 通过 / 13 跳过 / 0 失败**
- `dist/index.js` 核验：`tier2Trigger: 3, tier3Trigger: 6`；benefit gate 表达式出现 2 次；`sourceTagOfEvent` / `sourceSuffixOf` / `host-frame` 均在

## 升级

```yaml
# ~/.dsh/profiles/<profile>/package.json
"billion-context": "github:JiewiW/billion-context#v0.6.1"
```

然后 `pnpm install`。若你装过 `#v0.6.0`，建议升级——那个 tag 的建议 3 是无效的。

## 破坏性变更

无。相对 v0.6.0 的**预期**行为，本版只是让建议 3 真正生效（块数阈值 3/6 + benefit 门）。
