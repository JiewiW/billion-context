import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage } from "../src/types.js";

// #8602: absolute trigger line + two-sample post-fold window.
//
// Every fixture in this file is derived from a REAL DSH session
// (session-7ebf2d00-25da-4925-95c6-0255b0b80d82, 281 assistant turns, 9 native
// compactions) — no synthetic message text. The fixture holds each message's
// real role and char count; the test rebuilds the message text at the recorded
// length so kernel token accounting (chars/4) reproduces the production meter
// without carrying 900KB of payload into the repo.
//
// The shape that motivated this feature, measured on that session: 578
// messages / 899031 chars ≈ 224758 tokens against a 300000 window. Under the
// pre-#8602 cadence the session had to GROW 50000 tokens above its last fold
// baseline before the next nudge, so a session whose irreducible floor sits
// near the pressure line could coast into the host's hard compaction while
// every fold reclaimed almost nothing. The absolute line nudges at
// max(100000, 35% × window) = 105000 for that window instead.

interface RealMsg {
  role: "user" | "assistant";
  /** Real char count of the message as it appeared in the session log. The
   *  fixture stores ONLY this (18KB) — the kernel judges compressibility by
   *  char count, so carrying the 900KB of prose would change no decision. */
  chars: number;
}

const FIXTURE = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/real-7ebf2d00.json", import.meta.url)),
    "utf8",
  ),
) as RealMsg[];

/** Rebuild the real message sequence at the recorded char lengths. Text content
 *  is filler on purpose: the kernel judges compressibility by chars, and the
 *  real prose adds 900KB to the repo without changing a single decision. */
function realMessages(from = 0, to = FIXTURE.length): CoreMessage[] {
  return FIXTURE.slice(from, to).map((m, i) => ({
    id: `real${from + i}`,
    role: m.role,
    contentType: "text" as const,
    text: "x".repeat(m.chars),
  }));
}

function buildConfig(overrides: Partial<Config> = {}): Config {
  const base: Config = {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.75,
      minContextLimitPct: 0.45,
      frequency: 1,
      iterationThreshold: 15,
      force: "soft" as const,
      growthRatio: 0.05,
      growthFloor: 50000,
      growthCap: 50000,
      minGrowthFloor: 20000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.95,
      tier2GrowthMultiplier: 1.5,
      // Production defaults (config.ts) — the real 300K window this fixture
      // came from resolves the absolute line to 105000.
      absoluteFloor: { ratio: 0.35, minTokens: 100000, stallRatio: 0.1 },
    },
    promotionThreshold: 5,
    truncate: { threshold: 0.95 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    protectedLatestTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 300000,
  };
  return { ...base, ...overrides };
}

test("fixture fidelity: the real session's shape is reproduced", () => {
  const chars = FIXTURE.reduce((s, m) => s + m.chars, 0);
  assert.equal(FIXTURE.length, 578, "578 real messages");
  assert.equal(chars, 899031, "899031 real chars");
  // chars/4 is the kernel's own approximation — this is the meter the feature
  // is calibrated against.
  const approxTokens = Math.round(chars / 4);
  assert.ok(
    approxTokens > 105000 && approxTokens < 225000,
    `≈${approxTokens} tokens sits between the absolute line (105000) and the pressure line (225000) — exactly the window the feature exists for`,
  );
});

test("absolute floor: a 300K-window session nudges at 105000 without waiting for 50K growth", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = realMessages();
  const state = createInitialState();

  // Real meter of this session, below the absolute line (105000) — the growth
  // arm still owns the decision here.
  let turn = core.processTurn({ messages, state, config, tokenCount: 100000 });
  assert.equal(
    turn.nudge.breakdown.absoluteFloorActive,
    0,
    "100000 < 105000 → absolute arm idle",
  );
  assert.equal(
    turn.nudge.shouldInject,
    false,
    "and the growth arm is quiet too (no 50K of growth accumulated)",
  );

  // Crossing the line: the absolute arm fires with zero growth.
  turn = core.processTurn({ messages, state, config, tokenCount: 106000 });
  assert.equal(
    turn.nudge.breakdown.absoluteFloorActive,
    1,
    "106000 >= 105000 → absolute arm active",
  );
  assert.equal(
    turn.nudge.shouldInject,
    true,
    "injects on the absolute line alone — this is the whole point: no growth required",
  );
  assert.match(turn.nudge.reason, /ABSOLUTE FLOOR/);
  assert.match(turn.nudge.reason, /\[absolute floor\]/);
  assert.equal(
    turn.nudge.tier,
    1,
    "no post-fold window yet → T1 (cheapest rewrite, tail only)",
  );
});

test("absolute floor: stays armed every turn it remains above the line (frequent nudges are wanted)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = realMessages();
  let state = createInitialState();

  // Walk the real growth of the session above the line. Each reading is a real
  // point on the 100000..225000 span this session actually traversed.
  const readings = [106000, 130000, 160000, 190000, 220000];
  let injected = 0;
  for (const tokenCount of readings) {
    const turn = core.processTurn({ messages, state, config, tokenCount });
    state = turn.state;
    if (turn.nudge.shouldInject) injected += 1;
  }
  assert.equal(
    injected,
    readings.length,
    "every reading above the line nudges — no cadence gate suppresses the absolute arm",
  );
});

test("absolute floor: stands down above the pressure line (pressure arm is more aggressive)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = realMessages();
  const state = createInitialState();

  const turn = core.processTurn({ messages, state, config, tokenCount: 230000 });
  assert.equal(
    turn.nudge.breakdown.overLimit,
    1,
    "230000 > 75% of 300000 = 225000 → over the pressure line",
  );
  assert.equal(
    turn.nudge.breakdown.absoluteFloorActive,
    0,
    "the absolute arm stands down: the pressure arm owns this band and is strictly more aggressive",
  );
  assert.equal(turn.nudge.shouldInject, true, "pressure arm injects");
});

test("post-fold window: two settled lengths that barely differ escalate to distillation", () => {
  const core = createCore();
  // Real stall shape: the tail is already folded (T1 effective → 0), so the only
  // mass left is the standing summary pile. minCompressRange 5000 keeps the
  // apply-side gate realistic.
  const config = buildConfig({
    compress: { minCompressRange: 5000, maxSummaryLength: 0, minSummaryLength: 0 },
  });
  const messages = realMessages();
  const coverAll = {
    blockId: "b1",
    runId: "r1",
    tier: 1 as const,
    summary: "x".repeat(120000), // 30000 tokens — a real T2 candidate
    directMessageIds: messages.map((m) => m.id),
    effectiveMessageIds: messages.map((m) => m.id),
    directBlockIds: [],
    compressedTokens: 30000,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young" as const,
    active: true,
  };
  let state = { ...createInitialState(), blocks: [coverAll] };

  // Turn 1: establish a baseline reading.
  let turn = core.processTurn({ messages, state, config, tokenCount: 120000 });
  state = turn.state;

  // A fold lands: applyCompression arms foldPending. The NEXT turn samples the
  // settled length. First fold — the window needs two samples, so no verdict.
  state = { ...state, nudge: { ...state.nudge, foldPending: true } };
  turn = core.processTurn({ messages, state, config, tokenCount: 115000 });
  state = turn.state;
  assert.equal(state.nudge.lastFoldTokens, 115000, "first settled length sampled");
  assert.equal(state.nudge.prevFoldTokens, undefined, "no second sample yet");
  assert.equal(
    turn.nudge.breakdown.floorStalled,
    0,
    "one sample cannot stall — the window is not ready",
  );

  // Second fold settles 3K higher: 115000 → 118000. Delta 3000 < 0.1 × 105000
  // = 10500, so the floor did not move: T1 is reclaiming almost nothing.
  state = { ...state, nudge: { ...state.nudge, foldPending: true } };
  turn = core.processTurn({ messages, state, config, tokenCount: 118000 });
  state = turn.state;
  assert.equal(state.nudge.prevFoldTokens, 115000, "window rolled");
  assert.equal(state.nudge.lastFoldTokens, 118000, "new settled length");
  assert.equal(
    turn.nudge.breakdown.floorStalled,
    1,
    "|118000 − 115000| = 3000 < 10500 → stalled",
  );
  // The window's payoff: instead of naming T1 again (the channel the evidence
  // just proved cannot move the floor), the arm names the distill channel.
  assert.equal(
    turn.nudge.shouldInject,
    true,
    "a stalled window escalates rather than going silent",
  );
  assert.equal(
    turn.nudge.tier,
    2,
    "T2 distill — the 30000-token summary pile is the mass that can still move",
  );
  assert.match(turn.nudge.reason, /post-fold window 115000→118000/);
  assert.equal(
    state.nudge.drainedTokens,
    undefined,
    "anchor NOT set: a payable distill channel still exists, so the floor is not yet irreducible",
  );
});

test("post-fold window: a window that MOVES clears the drained anchor (floor proved reducible)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = realMessages();
  let state = createInitialState();

  let turn = core.processTurn({ messages, state, config, tokenCount: 200000 });
  state = turn.state;

  // Fold 1 settles at 160000.
  state = { ...state, nudge: { ...state.nudge, foldPending: true } };
  turn = core.processTurn({ messages, state, config, tokenCount: 160000 });
  state = turn.state;

  // Fold 2 settles at 112000: the floor DROPPED 48000, far above the 10500
  // stall delta — T1 is draining, so no escalation and no drained anchor.
  state = { ...state, nudge: { ...state.nudge, foldPending: true } };
  turn = core.processTurn({ messages, state, config, tokenCount: 112000 });
  state = turn.state;
  assert.equal(
    turn.nudge.breakdown.floorStalled,
    0,
    "|112000 − 160000| = 48000 >= 10500 → moving",
  );
  assert.equal(
    state.nudge.drainedTokens,
    undefined,
    "a moving floor leaves no drained anchor",
  );
});

test("drained re-anchor: once every channel is dry, the trigger becomes drained + growthFloor", () => {
  const core = createCore();
  // minCompressRange 0 keeps the real tail foldable, so this test needs the tail
  // to be genuinely exhausted: cover the whole real history with one T1 block
  // (T1 effective pending → 0) whose summary is too small to distill. That is
  // the "压无可压" state the owner described — T1 has nothing left, and T2 has no
  // mass to condense.
  const config = buildConfig({
    compress: { minCompressRange: 5000, maxSummaryLength: 0, minSummaryLength: 0 },
  });
  const messages = realMessages();
  const coverAll = {
    blockId: "b1",
    runId: "r1",
    tier: 1 as const,
    summary: "x".repeat(4000), // 1000 tokens < minPressureBenefit 5000
    directMessageIds: messages.map((m) => m.id),
    effectiveMessageIds: messages.map((m) => m.id),
    directBlockIds: [],
    compressedTokens: 1000,
    createdAt: Date.now(),
    survivedCount: 0,
    generation: "young" as const,
    active: true,
  };
  let state = { ...createInitialState(), blocks: [coverAll] };

  // Two folds settle at the same 200000 → the floor cannot move.
  let turn = core.processTurn({ messages, state, config, tokenCount: 200000 });
  state = turn.state;
  state = { ...state, nudge: { ...state.nudge, foldPending: true } };
  turn = core.processTurn({ messages, state, config, tokenCount: 200000 });
  state = turn.state;
  state = { ...state, nudge: { ...state.nudge, foldPending: true } };
  turn = core.processTurn({ messages, state, config, tokenCount: 200000 });
  state = turn.state;

  assert.equal(
    turn.nudge.breakdown.floorStalled,
    1,
    "|200000 − 200000| = 0 < 10500 → stalled",
  );
  assert.equal(
    state.nudge.drainedTokens,
    200000,
    "no channel pays the benefit floor → irreducible, anchor recorded",
  );

  // The re-anchored line is 200000 + 50000 = 250000, above the pressure line.
  // Below it the arm stays quiet instead of firing every turn against a line the
  // session can never reach.
  turn = core.processTurn({ messages, state, config, tokenCount: 210000 });
  assert.equal(
    turn.nudge.breakdown.absoluteFloorActive,
    0,
    "210000 < 250000 → the re-anchored line is respected, no per-turn spam",
  );
  assert.equal(
    turn.nudge.breakdown.drainedTokens,
    200000,
    "breakdown reports the anchor",
  );
});

test("estimate-grade readings cannot fire the absolute arm (structural ~3x overstatement)", () => {
  const core = createCore();
  const config = buildConfig();
  const messages = realMessages();
  const state = createInitialState();

  // An estimate-grade reading above the line must be held: estimates measure
  // inbound bytes the rewrite is about to drop and run ~3x billed, so acting on
  // them would nudge far too early on a silent backend.
  let turn = core.processTurn({
    messages,
    state,
    config,
    tokenCount: 150000,
    tokenCountSource: "estimate",
  });
  assert.equal(
    turn.nudge.breakdown.absoluteFloorActive,
    1,
    "the arm is active on the number",
  );
  assert.equal(
    turn.nudge.shouldInject,
    false,
    "but injection is held for a usage-grade reading",
  );
  assert.match(turn.nudge.reason, /estimate-grade/i);

  // A usage-grade reading releases it immediately.
  turn = core.processTurn({
    messages,
    state: turn.state,
    config,
    tokenCount: 150000,
    tokenCountSource: "usage",
  });
  assert.equal(
    turn.nudge.shouldInject,
    true,
    "usage-grade reading fires",
  );
});

test("128K window: the 100K floor keeps the arm from nudging in the session's first third", () => {
  const core = createCore();
  const config = buildConfig({ modelContextLimit: 128000 });
  const messages = realMessages(0, 120);
  const state = createInitialState();

  // 128000 × 0.35 = 44800 would nudge absurdly early — the floor holds it at
  // 100000 (which is also above the pressure line, so the pressure arm owns
  // this window entirely; that is a known and accepted consequence).
  let turn = core.processTurn({ messages, state, config, tokenCount: 60000 });
  assert.equal(
    turn.nudge.breakdown.absoluteFloor,
    100000,
    "floor wins over the scaled value",
  );
  assert.equal(
    turn.nudge.breakdown.absoluteFloorActive,
    0,
    "60000 < 100000 → quiet",
  );
});
