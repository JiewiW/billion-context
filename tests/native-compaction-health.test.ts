/**
 * 宿主原生 compaction 直接改写上下文，不经过 applyCompression；它留下的
 * 新视图不能继承压缩前的 T1 健康样本、未消费报价、post-fold 长度对或
 * drained 锚点。同时，插件自己写出的带 ledger 标记载荷的摘要必须保持
 * 刚由真实 fold 记录的健康证据，不能被该清理误伤。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { createInitialState, type CompressionState } from 'acp-kernel'
import AcpCompactionEngine from '../src/index.ts'
import { encodeAcpBlockLedger } from '../src/block-ledger.ts'

async function mountEngine(): Promise<{
  root: Context
  engine: AcpCompactionEngine
  dispose: () => Promise<void>
}> {
  const root = new Context()
  let engine: AcpCompactionEngine | undefined
  const fiber = root.plugin((ctx) => {
    engine = new AcpCompactionEngine(ctx, {
      autoModelContextLimit: false,
      modelContextLimit: 100_000,
    })
  })
  await fiber
  assert.ok(engine, 'engine did not mount')
  return { root, engine, dispose: () => fiber.dispose() }
}

function seededState(): CompressionState {
  const initial = createInitialState()
  return {
    ...initial,
    nudge: {
      ...initial.nudge,
      baselineTokens: 60_000,
      lastNudgeShownTokens: 58_000,
      lastShownByTier: { 1: 58_000, 2: 50_000 },
      t1HarvestStall: true,
      t1HarvestWindow: [
        { offeredTokens: 10_000, harvestedTokens: 1_000 },
        { offeredTokens: 8_000, harvestedTokens: 3_000 },
      ],
      lastT1FirePending: 7_777,
      foldPending: true,
      prevFoldTokens: 49_000,
      lastFoldTokens: 51_000,
      drainedTokens: 70_000,
    },
  }
}

function emitSummary(root: Context, session: Session, data: Record<string, unknown>): void {
  root.emit(
    'session/event' as never,
    session as never,
    {
      type: 'compaction/summary',
      seq: 123,
      time: Date.now(),
      data,
    } as never,
  )
}

test('native compaction summary resets only the stale health/anchor evidence and keeps cadence baselines', async () => {
  const { root, engine, dispose } = await mountEngine()
  try {
    const session = Session.create('native-health-reset')
    const before = seededState()
    engine.store.set(session, before)
    emitSummary(root, session, {
      compactionId: 'host-native-1',
      summary: [{ type: 'text', text: '宿主原生模型摘要' }],
      shadowedRange: { start: 4, end: 90 },
      shadowedSeqs: Array.from({ length: 87 }, (_, index) => index + 4),
      shadowedTokenCount: 12_345,
      provider: 'provider',
      model: 'model',
      rawOutput: [{ type: 'reasoning', text: 'native summarizer reasoning is not a plugin ledger' }],
    })
    const after = engine.store.stateFor(session)
    assert.equal(after.nudge.t1HarvestStall, false)
    assert.deepEqual(after.nudge.t1HarvestWindow, [])
    assert.equal(after.nudge.lastT1FirePending, undefined)
    assert.equal(after.nudge.foldPending, false)
    assert.equal(after.nudge.prevFoldTokens, undefined)
    assert.equal(after.nudge.lastFoldTokens, undefined)
    assert.equal(after.nudge.drainedTokens, undefined)
    // 新视图沿用原 cadence 基线，由下一轮真实 tokenCount 正常向下校准。
    assert.equal(after.nudge.baselineTokens, 60_000)
    assert.equal(after.nudge.lastNudgeShownTokens, 58_000)
    assert.deepEqual(after.nudge.lastShownByTier, { 1: 58_000, 2: 50_000 })
    assert.equal(before.nudge.t1HarvestStall, true, '旧状态对象不被原地改写')
  } finally {
    await dispose()
  }
})

test('plugin-written ledger summaries never erase the health just recorded by their real fold', async () => {
  const { root, engine, dispose } = await mountEngine()
  try {
    const session = Session.create('plugin-summary-preserved')
    const before = seededState()
    engine.store.set(session, before)
    emitSummary(root, session, {
      compactionId: 'plugin-1',
      summary: [{ type: 'text', text: '模型写的蒸馏摘要' }],
      shadowedRange: { start: 4, end: 90 },
      shadowedSeqs: Array.from({ length: 87 }, (_, index) => index + 4),
      shadowedTokenCount: 12_345,
      provider: 'provider',
      model: 'model',
      rawOutput: encodeAcpBlockLedger({ tier: 2, kernelBlockId: 'b9' }),
    })
    const after = engine.store.stateFor(session)
    assert.deepEqual(after.nudge, before.nudge, '插件摘要不触发原生 compaction 清理')
  } finally {
    await dispose()
  }
})
