import { test } from "node:test";
import assert from "node:assert/strict";
import { executableDistillGroups } from "../src/compress.ts";
import { summaryMessageId } from "../src/prune.ts";
import type { CompressionBlock, CoreMessage } from "../src/types.ts";

function block(blockId: string, effectiveMessageIds: string[]): CompressionBlock {
  return {
    blockId,
    runId: blockId,
    tier: 1,
    summary: "summary of already folded non-user work",
    directMessageIds: [...effectiveMessageIds],
    effectiveMessageIds: [...effectiveMessageIds],
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: 0,
    survivedCount: 0,
    generation: "root",
    active: true,
  };
}

const row = (id: string, role: CoreMessage["role"], provenance?: CoreMessage["provenance"]) =>
  ({ id, role, contentType: "text", text: id, ...(provenance === undefined ? {} : { provenance }) }) as CoreMessage;
const ids = (groups: CompressionBlock[][]) => groups.map((group) => group.map((entry) => entry.blockId));

test("蒸馏分组定位驻留的 acp_summary_bN，而非已被替换的原始 effective IDs", () => {
  // 真实缺陷形状：pendingByTier 拿到的是驻留视图，六块原始 ID 全不在数组里。
  // 旧实现找不到位置，把每块单独成组，默认 T3 只报一块且只蒸馏一块。
  const messages: CoreMessage[] = [
    row("injected-policy", "user", "host-policy"),
    row(summaryMessageId("b51"), "assistant"),
    row(summaryMessageId("b49"), "assistant"),
    row("u-protected", "user", "user-turn"),
    row(summaryMessageId("b50"), "assistant"),
    row("injected-untagged", "user"),
    row(summaryMessageId("b52"), "assistant"),
    row(summaryMessageId("b53"), "assistant"),
  ];
  const blocks = [
    block("b50", ["raw-920"]),
    block("b51", ["raw-13"]),
    block("b53", ["raw-30858"]),
    block("b49", ["raw-3411"]),
    block("b52", ["raw-16678"]),
  ];
  assert.deepEqual(ids(executableDistillGroups(blocks, messages)), [
    ["b51", "b49"],
    ["b50", "b52", "b53"],
  ]);
});

test("完整原始数组无渲染摘要时回退 effectiveMessageIds；仅显式 provenance 是屏障", () => {
  const messages: CoreMessage[] = [
    row("a1", "assistant"),
    row("a2", "assistant"),
    row("host-row", "user", "host-content"),
    row("u-material", "user", "user-material"),
    row("a3", "assistant"),
    row("a4", "assistant"),
  ];
  const groups = executableDistillGroups(
    [block("b4", ["a4"]), block("b1", ["a1"]), block("b3", ["a3"]), block("b2", ["a2"])],
    messages,
  );
  assert.deepEqual(ids(groups), [["b1", "b2"], ["b3", "b4"]]);
});

test("旧无标签输入保持整表原顺序；无位置的块逐块隔离而不丢失", () => {
  assert.deepEqual(
    ids(executableDistillGroups(
      [block("b3", []), block("b1", []), block("b2", [])],
      [row("u-untagged", "user")],
    )),
    [["b3", "b1", "b2"]],
  );
  assert.deepEqual(
    ids(executableDistillGroups(
      [block("b3", ["missing"]), block("b1", ["missing"])],
      [row("u", "user", "user-turn")],
    )),
    [["b3"], ["b1"]],
  );
});
