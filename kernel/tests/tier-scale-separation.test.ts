import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage, CompressionBlock } from "../src/types.js";

// Contract (revised 2026-12): the count path is RESTORED to a reachable
// tier2Trigger: 3 / tier3Trigger: 6 (the old 1000/2000 made it effectively
// dead), but a block-count-only trigger is now gated on the tier's pending
// token mass reaching `minPressureBenefit`. That gate is what prevents a stack
// of near-empty summaries from forcing a pointless distill — the very reason
// the count trigger was once raised to 1000/2000. So:
//   - enough blocks BUT pending < benefit => silent (was: fired under old rules)
//   - enough blocks AND pending >= benefit => fires on count

const MIN_BENEFIT = 5000;

function buildConfig(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 3, tier3Trigger: 6 },
    nudge: {
      maxContextLimitPct: 0.9,
      minContextLimitPct: 0.45,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
      minPressureBenefitTokens: MIN_BENEFIT,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 30,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  };
}

function textMessage(
  role: CoreMessage["role"],
  id: string,
  text: string,
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function makeMessages(count: number): CoreMessage[] {
  return Array.from({ length: count }, (_, i) =>
    textMessage(
      i % 2 === 0 ? "user" : "assistant",
      `m${i}`,
      `message ${i} content`,
    ),
  );
}

// Blocks reference messages OUTSIDE the preserve window (30) so tier mass is
// counted. `summaryTokens` sets the per-block pending mass via summary length.
function blocksOf(
  count: number,
  tier: 1 | 2,
  summaryTokens: number,
): CompressionBlock[] {
  return Array.from({ length: count }, (_, i) => ({
    blockId: `b${tier}-${i + 1}`,
    runId: "r1",
    tier,
    summary: "x".repeat(summaryTokens),
    directMessageIds: [`m${i}`],
    effectiveMessageIds: [`m${i}`],
    directBlockIds: [],
    compressedTokens: summaryTokens,
    createdAt: 0,
    survivedCount: 0,
    generation: "young" as const,
    active: true,
  }));
}

function grownState(blocks: CompressionBlock[], messageCount: number) {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(messageCount);
  const first = core.processTurn({
    messages,
    state: createInitialState(),
    config,
    tokenCount: 50_000,
  }).state;
  return { core, config, messages, state: { ...first, blocks } };
}

test("T2 count path is gated on minPressureBenefit: tiny blocks stay silent", () => {
  // 3 tier-1 blocks (count trigger met) but 3 x 4 = 12 pending tokens, far
  // below MIN_BENEFIT — the mass gate must keep this silent. Under the old
  // count-only rule this fired, which is exactly the defect being fixed.
  const setup = grownState(blocksOf(3, 1, 4), 100);
  const turn = setup.core.processTurn({
    messages: setup.messages,
    state: setup.state,
    config: setup.config,
    tokenCount: 60_000,
  });
  assert.equal(turn.nudge.shouldInject, false, `reason: ${turn.nudge.reason}`);
  assert.doesNotMatch(turn.nudge.reason ?? "", /T2 distill ready/);
});

test("T2 count boundary: 2 heavy blocks silent, 3 heavy blocks fire (#1249 benefit gate)", () => {
  // Each block summary ~2000 tokens (countTokens default ~ chars/4 => need
  // ~8000 chars for 2000 tokens). 2 blocks = 4000 < benefit 5000; 3 = 6000
  // >= benefit. Below the count trigger stays silent for a different reason.
  const makeHeavy = (n: number) => blocksOf(n, 1, 8000);
  const quietSetup = grownState(makeHeavy(2), 100);
  const quiet = quietSetup.core.processTurn({
    messages: quietSetup.messages,
    state: quietSetup.state,
    config: quietSetup.config,
    tokenCount: 60_000,
  });
  assert.equal(quiet.nudge.shouldInject, false, `reason: ${quiet.nudge.reason}`);

  const readySetup = grownState(makeHeavy(3), 100);
  const ready = readySetup.core.processTurn({
    messages: readySetup.messages,
    state: readySetup.state,
    config: readySetup.config,
    tokenCount: 60_000,
  });
  assert.equal(ready.nudge.shouldInject, true, `reason: ${ready.nudge.reason}`);
  assert.equal(ready.nudge.tier, 2);
  assert.match(
    ready.nudge.reason ?? "",
    /3 tier-1 blocks >= tier2Trigger 3/,
  );
});

test("T3 count path is gated on minPressureBenefit too", () => {
  // 6 tier-2 blocks of tiny summaries: count met, mass gate fails -> silent.
  const setup = grownState(blocksOf(6, 2, 4), 100);
  const turn = setup.core.processTurn({
    messages: setup.messages,
    state: setup.state,
    config: setup.config,
    tokenCount: 60_000,
  });
  assert.equal(turn.nudge.shouldInject, false, `reason: ${turn.nudge.reason}`);
  assert.doesNotMatch(turn.nudge.reason ?? "", /T3 condense ready/);
});

test("default count triggers are reachable (3/6), not effectively-off 1000/2000", () => {
  const config = buildConfig();
  assert.equal(config.tiers.tier2Trigger, 3);
  assert.equal(config.tiers.tier3Trigger, 6);
});
