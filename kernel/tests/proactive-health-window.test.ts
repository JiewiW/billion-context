import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createCore,
  STALL_HARVEST_RATIO,
  T1_HARVEST_WINDOW,
} from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage } from "../src/types.js";

// 回归：真实 fold 必须能驱动 post-fold 采样；T1 健康度必须是带滞回的窗口
// 证据，而不是一次大额回收即清零；三路仲裁共用同一个不健康判定。
function buildConfig(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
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
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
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
      `message ${i} `.repeat(2000),
    ),
  );
}

function refOf(
  state: { messageRefs: { byRaw: Record<string, string> } },
  rawId: string,
): string {
  const ref = state.messageRefs.byRaw[rawId];
  assert.ok(ref, `raw id ${rawId} has an assigned ref`);
  return ref;
}

test("post-fold sampling: only committed folds arm it; the next turn samples once", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 50_000 }).state;

  const first = core.applyCompression({
    ranges: [
      {
        startRef: refOf(state, "m0"),
        endRef: refOf(state, "m0"),
        summary: "first committed summary ".repeat(20),
      },
    ],
    messages,
    state,
    config,
  });
  assert.equal(first.result.errors.length, 0, JSON.stringify(first.result));
  assert.equal(first.result.blocksCreated, 1);
  assert.equal(first.state.nudge.foldPending, true, "真实成功 fold 写入待采样标志");
  state = first.state;

  let turn = core.processTurn({ messages, state, config, tokenCount: 44_000 });
  state = turn.state;
  assert.equal(state.nudge.foldPending, false, "下一个 processTurn 消费该标志");
  assert.equal(state.nudge.lastFoldTokens, 44_000);
  assert.equal(state.nudge.prevFoldTokens, undefined);

  // 普通轮次不能覆盖已采样的稳定长度。
  state = core.processTurn({ messages, state, config, tokenCount: 45_000 }).state;
  assert.equal(state.nudge.lastFoldTokens, 44_000);
  assert.equal(state.nudge.prevFoldTokens, undefined);

  const noop = core.applyCompression({
    ranges: [
      {
        startRef: refOf(state, "m0"),
        endRef: refOf(state, "m0"),
        summary: "already covered summary ".repeat(20),
      },
    ],
    messages,
    state,
    config,
  });
  assert.equal(noop.result.blocksCreated, 0);
  assert.notEqual(noop.state.nudge.foldPending, true, "noop 不预约采样");
  const rejected = core.applyCompression({
    ranges: [
      { startRef: "m999", endRef: "m999", summary: "rejected summary ".repeat(20) },
    ],
    messages,
    state,
    config,
  });
  assert.equal(rejected.result.blocksCreated, 0);
  assert.ok(rejected.result.errors.length > 0);
  assert.notEqual(rejected.state.nudge.foldPending, true, "被拒绝的 fold 不预约采样");

  const second = core.applyCompression({
    ranges: [
      {
        startRef: refOf(state, "m1"),
        endRef: refOf(state, "m1"),
        summary: "second committed summary ".repeat(20),
      },
    ],
    messages,
    state,
    config,
  });
  assert.equal(second.result.blocksCreated, 1);
  assert.equal(second.state.nudge.foldPending, true);
  turn = core.processTurn({
    messages,
    state: second.state,
    config,
    tokenCount: 42_000,
  });
  assert.equal(turn.state.nudge.prevFoldTokens, 44_000);
  assert.equal(turn.state.nudge.lastFoldTokens, 42_000, "第二个真实 fold 滚动窗口");
  assert.equal(turn.state.nudge.foldPending, false);
  assert.equal(turn.nudge.breakdown.lastFoldTokens, 42_000);
  assert.equal(turn.nudge.breakdown.prevFoldTokens, 44_000);
});

test("T1 health window: partial then large folds only decay evidence; sustained recovery clears it", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(48);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 50_000 }).state;

  let turn = core.processTurn({ messages, state, config, tokenCount: 60_000 });
  state = turn.state;
  assert.equal(turn.nudge.tier, 1, `reason: ${turn.nudge.reason}`);
  const weakOffer = state.nudge.lastT1FirePending!;
  assert.ok(weakOffer > 0);
  let folded = core.applyCompression({
    ranges: [
      { startRef: refOf(state, "m0"), endRef: refOf(state, "m0"), summary: "s".repeat(100) },
    ],
    messages,
    state,
    config,
  });
  state = folded.state;
  assert.equal(folded.result.blocksCreated, 1);
  assert.ok(folded.result.tokensCompressed < STALL_HARVEST_RATIO * weakOffer);
  assert.equal(state.nudge.t1HarvestStall, true);
  assert.deepEqual(state.nudge.t1HarvestWindow, [
    { offeredTokens: weakOffer, harvestedTokens: folded.result.tokensCompressed },
  ]);

  // 一次大额 fold 补回收了远超报价的量，但它的证据只占窗口一格：上一格
  // 欠回收仍在窗口内，因此仍不健康。
  const bigFold = (from: string, to: string) => {
    const offered = state.nudge.lastT1FirePending!;
    const result = core.applyCompression({
      ranges: [
        {
          startRef: refOf(state, from),
          endRef: refOf(state, to),
          summary: "recovered summary ".repeat(10),
        },
      ],
      messages,
      state,
      config,
    });
    assert.equal(result.result.errors.length, 0, JSON.stringify(result.result));
    assert.equal(result.result.blocksCreated, 1);
    assert.ok(result.result.tokensCompressed >= STALL_HARVEST_RATIO * offered);
    return result;
  };

  const recoveryRanges = [
    ["m1", "m26"],
    ["m27", "m39"],
  ] as const;
  for (const [index, [from, to]] of recoveryRanges.entries()) {
    turn = core.processTurn({ messages, state, config, tokenCount: 60_000 });
    state = turn.state;
    assert.equal(turn.nudge.tier, 1, `distill 尚未达质量门槛，T1 继续: ${turn.nudge.reason}`);
    assert.ok((state.nudge.lastT1FirePending ?? 0) > 0);
    folded = bigFold(from, to);
    state = folded.state;
    assert.equal(
      state.nudge.t1HarvestStall,
      true,
      "大额回收只能把弱证据向窗口外推，不能单次清零",
    );
    assert.equal(state.nudge.t1HarvestWindow?.length, index + 2);
    assert.ok(
      state.nudge.t1HarvestWindow!.some(
        (sample) => sample.harvestedTokens < STALL_HARVEST_RATIO * sample.offeredTokens,
      ),
      "弱样本仍在最近 N 次窗口内",
    );
  }

  // 第三次连续的 ≥50% 回收才把弱样本挤出窗口，恢复健康。
  turn = core.processTurn({ messages, state, config, tokenCount: 60_000 });
  state = turn.state;
  assert.equal(turn.nudge.tier, 1, `reason: ${turn.nudge.reason}`);
  folded = bigFold("m40", "m47");
  state = folded.state;
  assert.equal(state.nudge.t1HarvestStall, false, "只有持续有效回收才恢复");
  assert.equal(state.nudge.t1HarvestWindow?.length, T1_HARVEST_WINDOW);
  assert.ok(
    state.nudge.t1HarvestWindow?.every(
      (sample) => sample.harvestedTokens >= STALL_HARVEST_RATIO * sample.offeredTokens,
    ),
  );
});

test("T1 health window: a real tier-2 distillation clears the weak evidence immediately", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 50_000 }).state;
  const turn = core.processTurn({ messages, state, config, tokenCount: 60_000 });
  state = turn.state;
  assert.equal(turn.nudge.tier, 1);
  state = core.applyCompression({
    ranges: [
      { startRef: refOf(state, "m0"), endRef: refOf(state, "m0"), summary: "s".repeat(100) },
    ],
    messages,
    state,
    config,
  }).state;
  assert.equal(state.nudge.t1HarvestStall, true);
  assert.equal(state.nudge.t1HarvestWindow?.length, 1);
  const first = state.blocks.find((block) => block.active && block.tier === 1)!;
  const distilled = core.applyCompression({
    ranges: [
      { startRef: first.blockId, endRef: first.blockId, summary: "distilled tier-2 summary ".repeat(10) },
    ],
    messages,
    state,
    config,
  });
  assert.equal(distilled.result.errors.length, 0, JSON.stringify(distilled.result));
  assert.ok(distilled.state.blocks.some((block) => block.tier === 2));
  assert.equal(distilled.state.nudge.t1HarvestStall, false);
  assert.deepEqual(distilled.state.nudge.t1HarvestWindow, []);
  assert.equal(distilled.state.nudge.foldPending, true, "蒸馏成功同样预约下一次长度采样");
});

/** 真实 T1 fire → 真实 fold；之后按各测试需要只隔离某个健康信号。 */
function partialFoldState() {
  const core = createCore();
  const config = buildConfig();
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 50_000 }).state;
  const turn = core.processTurn({ messages, state, config, tokenCount: 60_000 });
  state = turn.state;
  assert.equal(turn.nudge.tier, 1, `reason: ${turn.nudge.reason}`);
  state = core.applyCompression({
    ranges: [
      { startRef: refOf(state, "m0"), endRef: refOf(state, "m0"), summary: "s".repeat(48000) },
    ],
    messages,
    state,
    config,
  }).state;
  assert.equal(state.nudge.t1HarvestStall, true);
  return { core, config, messages, state };
}

/** 只留下 #8602 的两样本 floor 证据：没有 harvest 标志/样本，也没有待采样 fold。 */
function onlyFloorStalled(state: ReturnType<typeof createInitialState>) {
  return {
    ...state,
    nudge: {
      ...state.nudge,
      foldPending: false,
      t1HarvestStall: false,
      t1HarvestWindow: undefined,
      prevFoldTokens: 95_000,
      lastFoldTokens: 95_000,
    },
  };
}

function withFloorWindow(config: Config): Config {
  return {
    ...config,
    nudge: {
      ...config.nudge,
      absoluteFloor: { ratio: 0.35, minTokens: 100000, stallRatio: 0.1 },
    },
  };
}

test("arbitration: growth arm honours the stalled post-fold window without a harvest flag", () => {
  const { core, config: base, messages, state } = partialFoldState();
  const config = withFloorWindow(base);
  const turn = core.processTurn({
    messages,
    state: onlyFloorStalled(state),
    config,
    tokenCount: 60_000,
  });
  assert.equal(turn.nudge.tier, 2, `stalled floor 应让有资格的 T2 先于 T1: ${turn.nudge.reason}`);
  assert.match(turn.nudge.reason, /\[T1 harvest stall\]/);
  assert.equal(turn.nudge.breakdown.t1HarvestStall, 0);
  assert.equal(turn.nudge.breakdown.floorStalled, 1);
  assert.equal(turn.nudge.breakdown.t1Stalled, 1);
});

test("arbitration: pressure arm honours the stalled post-fold window without a harvest flag", () => {
  const { core, config: base, messages, state } = partialFoldState();
  const config = withFloorWindow(base);
  const turn = core.processTurn({
    messages,
    state: onlyFloorStalled(state),
    config,
    tokenCount: 95_000,
  });
  assert.equal(turn.nudge.tier, 2, `pressure 应把可支付的最小蒸馏档优先: ${turn.nudge.reason}`);
  assert.match(turn.nudge.reason, /^OVER-LIMIT T2 distill/);
  assert.equal(turn.nudge.breakdown.t1HarvestStall, 0);
  assert.equal(turn.nudge.breakdown.floorStalled, 1);
  assert.equal(turn.nudge.breakdown.t1Stalled, 1);
});

test("arbitration: absolute-floor arm honours harvest-window stall without the two-sample window", () => {
  const core = createCore();
  const config = buildConfig({ modelContextLimit: 300_000 });
  config.nudge = {
    ...config.nudge,
    absoluteFloor: { ratio: 0.35, minTokens: 100_000, stallRatio: 0.1 },
  };
  const messages = makeMessages(10);
  let state = createInitialState();
  state = core.processTurn({ messages, state, config, tokenCount: 110_000 }).state;
  let turn = core.processTurn({ messages, state, config, tokenCount: 120_000 });
  state = turn.state;
  assert.equal(turn.nudge.tier, 1, `reason: ${turn.nudge.reason}`);
  const folded = core.applyCompression({
    ranges: [
      { startRef: refOf(state, "m0"), endRef: refOf(state, "m0"), summary: "s".repeat(48000) },
    ],
    messages,
    state,
    config,
  });
  assert.equal(folded.result.errors.length, 0, JSON.stringify(folded.result));
  state = folded.state;
  assert.equal(state.nudge.t1HarvestStall, true);
  assert.equal(state.nudge.prevFoldTokens, undefined, "尚无两样本 floor 窗口");
  assert.equal(state.nudge.foldPending, true, "真实的下一轮采样仍会正常发生");
  turn = core.processTurn({ messages, state, config, tokenCount: 120_000 });
  assert.equal(turn.nudge.tier, 2, `absolute floor 应识别 harvest stall: ${turn.nudge.reason}`);
  assert.match(turn.nudge.reason, /^ABSOLUTE FLOOR T2/);
  assert.match(turn.nudge.reason, /\[T1 harvest stall\]/);
  assert.equal(turn.nudge.breakdown.t1HarvestStall, 1);
  assert.equal(turn.nudge.breakdown.floorStalled, 0);
  assert.equal(turn.nudge.breakdown.t1Stalled, 1);
  assert.equal(turn.state.nudge.lastFoldTokens, 120_000, "采样已消费");
});
