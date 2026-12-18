/**
 * 回归：默认 tier 提示必须给出可回灌的稳定 checkpoint block ID。
 *
 * 旧提示把展示用数字 seq 当作 compress 参数；只有当前活跃 checkpoint
 * 摘要节点会把数字边界解释为块，普通消息区间会落到 T1 或被 guard 拒绝。
 * 这里不直接断言文案，而是解析默认提示中的参数，原样交给真实宿主
 * compress 工具，确认它确实生成 T2，并在累计两个 T2 后生成 T3。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { createCore, defaultConfig, type NudgeDecision } from 'acp-kernel'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { buildNudgeText } from '../src/nudge.ts'
import { allLogMessages } from '../src/messages.ts'
import { DEFAULT_PROMPTS } from '../src/prompts.ts'
import {
  appendAssistant,
  appendToolCall,
  appendToolResult,
  appendTurn,
  appendUser,
  buildTextSession,
  longText,
  wholeSurfaceRangeView,
} from './helpers.ts'
import type { Agent, ToolRunContext } from '@deepseek-ai/dsh-tools'

const SUMMARY =
  'recovered tier summary with durable design decisions and verification notes. '.repeat(12)

function plainSession(rounds: number): Session {
  const session = Session.create('tier-block-boundaries')
  appendTurn(session, 1)
  appendUser(session, 'investigate the auth flow')
  for (let i = 0; i < rounds; i++) {
    appendToolCall(session, `inspect part ${i}`, `c${i}`)
    appendToolResult(session, longText(`r${i}`, i), `c${i}`)
    appendAssistant(session, longText(`a${i}`, i + 100), 1, i + 1)
  }
  return session
}

function makeEnv(): ToolEnvironment {
  return {
    kernel: createCore(),
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    userVerbatimKeep: 1,
    compressCallIdsToHide: new Set(),
  }
}

function fakeExec(session: Session): ToolRunContext {
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: new Context(),
  } as unknown as Agent
  return {
    callId: 'tier-boundary-call',
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

/** 调低质量门槛、关闭宿主遗留的 absolute 锚点，让各 tier 在纯增益路径可触发。 */
const decisionConfig = defaultConfig(128_000, {
  tiers: { enabled: true, tier2Trigger: 1, tier3Trigger: 2 },
  nudge: {
    growthFloor: 1,
    growthCap: 1,
    growthRatio: 0,
    minGrowthFloor: 1,
    minGrowthRatio: 0,
    minPressureBenefitTokens: 1,
    tierGrowthTokens: { t1: 1_000_000_000, t2: 1, t3: 1 },
    absoluteFloor: { ratio: 0, minTokens: 0, stallRatio: 0.1 },
  },
})

function decisionState(env: ToolEnvironment, session: Session) {
  const stored = env.store.stateFor(session)
  return {
    ...stored,
    nudge: {
      ...stored.nudge,
      drainedTokens: undefined,
      t1HarvestStall: false,
      t1HarvestWindow: undefined,
    },
  }
}

function tierHint(decision: NudgeDecision, session: Session): string {
  const text = buildNudgeText(
    decision,
    false,
    session,
    wholeSurfaceRangeView(session),
  )
  return text.split('\n').find((line) => line.startsWith('Tier ')) ?? ''
}

function parseHint(decision: NudgeDecision | undefined, session: Session) {
  assert.ok(decision, '应当生成 nudge 决策')
  const hint = tierHint(decision, session)
  assert.notEqual(hint, '', `应当有 Tier 提示行:\n${JSON.stringify(decision)}`)
  const match = /startSeq: "([^"]+)", endSeq: "([^"]+)"/.exec(hint)
  assert.ok(match, `tier 提示应含 startSeq/endSeq 参数:\n${hint}`)
  const targets = decision.tierTargetBlocks ?? []
  assert.ok(targets.length > 0)
  assert.match(match[1], /^b\d+$/, 'startSeq 应是稳定 checkpoint block ID')
  assert.match(match[2], /^b\d+$/, 'endSeq 应是稳定 checkpoint block ID')
  assert.equal(match[1], targets[0].blockId)
  assert.equal(match[2], targets[targets.length - 1].blockId)
  assert.ok(hint.includes(`[${targets.map((target) => target.blockId).join(', ')}]`))
  return { startSeq: match[1], endSeq: match[2] }
}

test('default tier hints round-trip stable block IDs through the real compress tool into T2 and T3', async () => {
  const env = makeEnv()
  const session = plainSession(30)
  const tools = makeTools(env)
  const compress = tools.find((tool) => tool.name === 'compress')
  assert.ok(compress)
  const call = async (content: Array<Record<string, unknown>>) => {
    const result = await compress.execute(
      { content } as never,
      fakeExec(session),
    )
    return typeof result === 'string' ? result : JSON.stringify(result)
  }

  // 六个真实 T1 fold：三消息区间的摘要足够让 T2 超过最小收益。
  for (const [start, end] of [
    [4, 6],
    [7, 9],
    [10, 12],
    [13, 15],
    [16, 18],
    [19, 21],
  ]) {
    const receipt = await call([{ startSeq: start, endSeq: end, summary: SUMMARY }])
    assert.match(receipt, /Compressed 1 block\(s\).*tier 1/s, receipt)
  }
  let stored = env.store.stateFor(session)
  assert.equal(stored.blocks.filter((block) => block.active && block.tier === 1).length, 6)
  const messages = allLogMessages(session)

  let turn = env.kernel.processTurn({
    messages,
    state: decisionState(env, session),
    config: decisionConfig,
    tokenCount: 80_000,
    renderTags: 'none',
  })
  assert.equal(turn.nudge?.tier, 2, `首轮应提示蒸馏 T2: ${turn.nudge?.reason}`)
  const first = parseHint(turn.nudge, session)
  assert.equal(first.startSeq, 'b1')
  assert.equal(first.endSeq, 'b6')
  const legacy = buildNudgeText(
    turn.nudge,
    false,
    session,
    wholeSurfaceRangeView(session),
    {
      ...DEFAULT_PROMPTS,
      nudge: {
        ...DEFAULT_PROMPTS.nudge,
        tier: 'tier {prevTier}->{tier}; blocks={blocks}; stable={firstBlock}..{lastBlock}; legacy={seqs} / {firstSeq}..{lastSeq}',
      },
    },
  )
  assert.match(legacy, /blocks=b1, b2, b3, b4, b5, b6; stable=b1\.\.b6/)
  // 数字 seq 字段继续存在供旧模板读取，但默认提示不再依赖它们。
  assert.match(legacy, /legacy=\d+, \d+(?:, \d+)* \/ \d+\.\.\d+/)
  const second = await call([{ ...first, summary: SUMMARY }])
  assert.match(second, /Compressed 1 block\(s\).*tier 2/s, second)
  stored = env.store.stateFor(session)
  assert.equal(stored.blocks.filter((block) => block.tier === 2 && block.active).length, 1)
  assert.equal(stored.blocks.filter((block) => block.tier === 1 && block.active).length, 0)

  // 继续写两段新的真实 T1；第二条提示应只指向新块，回灌后得到第二个 T2。
  for (const [start, end] of [
    [22, 24],
    [25, 27],
  ]) {
    const receipt = await call([{ startSeq: start, endSeq: end, summary: SUMMARY }])
    assert.match(receipt, /Compressed 1 block\(s\).*tier 1/s, receipt)
  }
  stored = env.store.stateFor(session)
  const newT1 = stored.blocks.filter((block) => block.tier === 1 && block.active)
  assert.equal(newT1.length, 2)
  turn = env.kernel.processTurn({
    messages,
    state: decisionState(env, session),
    config: decisionConfig,
    tokenCount: 80_000,
    renderTags: 'none',
  })
  assert.equal(turn.nudge?.tier, 2, `新 T1 应再次提示 T2: ${turn.nudge?.reason}`)
  assert.deepEqual(turn.nudge?.tierTargetBlocks?.map((target) => target.blockId), newT1.map((block) => block.blockId))
  const secondDistill = parseHint(turn.nudge, session)
  const secondReceipt = await call([{ ...secondDistill, summary: SUMMARY }])
  assert.match(secondReceipt, /Compressed 1 block\(s\).*tier 2/s, secondReceipt)
  stored = env.store.stateFor(session)
  const activeT2 = stored.blocks.filter((block) => block.tier === 2 && block.active)
  assert.equal(activeT2.length, 2)

  // 两个活跃 T2 达到 tier3Trigger=2；默认提示里的两个 bN 原样回灌必须生成 T3。
  turn = env.kernel.processTurn({
    messages,
    state: decisionState(env, session),
    config: decisionConfig,
    tokenCount: 80_000,
    renderTags: 'none',
  })
  assert.equal(turn.nudge?.tier, 3, `两个 T2 应提示 T3: ${turn.nudge?.reason}`)
  assert.deepEqual(turn.nudge?.tierTargetBlocks?.map((target) => target.blockId), activeT2.map((block) => block.blockId))
  const condense = parseHint(turn.nudge, session)
  const finalReceipt = await call([{ ...condense, summary: SUMMARY }])
  assert.match(finalReceipt, /Compressed 1 block\(s\).*tier 3/s, finalReceipt)
  stored = env.store.stateFor(session)
  const activeT3 = stored.blocks.filter((block) => block.tier === 3 && block.active)
  assert.equal(activeT3.length, 1)
  assert.ok(stored.blocks.every((block) => block.active === false || block.tier === 3))
});
