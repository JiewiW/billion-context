/**
 * 真实会话重水化回归：宿主原生 compaction 不是插件的压缩块，不能合成
 * 伪 tier-1 块、占用 runId，或与插件记录的 bN 撞号。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from '../src/state.ts'
import { encodeAcpBlockLedger } from '../src/block-ledger.ts'

function fakeSession(id: string, events: readonly Record<string, unknown>[]): Session {
  return { id, snapshotEvents: () => events } as unknown as Session
}

function summaryEvent(seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'compaction/summary', seq, time: 1_700_000_000_000 + seq, data }
}

function nativeSummary(seq: number, id: string): Record<string, unknown> {
  return summaryEvent(seq, {
    compactionId: id,
    summary: [{ type: 'text', text: '宿主原生模型写的摘要，不是本插件的块。' }],
    shadowedRange: { start: 1, end: 40 },
    shadowedSeqs: Array.from({ length: 40 }, (_, index) => index + 1),
    shadowedTokenCount: 12_345,
    provider: 'provider',
    model: 'model',
    rawOutput: [
      { type: 'reasoning', text: 'native summarizer reasoning' },
      { type: 'text', text: '宿主原生摘要原文不是 ledger JSON' },
    ],
  })
}

test('原生摘要不进入 kernel 重水化；后续插件 b1 保持唯一身份和下一编号', () => {
  const plugin = summaryEvent(2, {
    compactionId: 'plugin-1',
    summary: [{ type: 'text', text: '插件真实压缩摘要。' }],
    shadowedRange: { start: 1, end: 4 },
    shadowedSeqs: [1, 2, 3, 4],
    shadowedTokenCount: 900,
    provider: 'provider',
    model: 'model',
    rawOutput: encodeAcpBlockLedger({ tier: 1, kernelBlockId: 'b1', directMessageIds: ['1'], effectiveMessageIds: ['1'] }),
  })
  const store = new AcpStateStore()
  const state = store.stateFor(fakeSession('native-then-plugin', [nativeSummary(0, 'host-0'), plugin]))
  assert.equal(state.blocks.length, 1)
  assert.equal(state.blocks[0].blockId, 'b1')
  assert.equal(state.blocks[0].runId, 'r1')
  assert.equal(state.blocks[0].tier, 1)
  assert.equal(state.nextBlockId, 2)
  assert.equal(state.nextRunId, 2)
})

test('只有原生摘要时重水化保持空块；旧格式顶层 tier/kernelBlockId 的插件条目仍可恢复', () => {
  const store = new AcpStateStore()
  const nativeOnly = store.stateFor(fakeSession('native-only', [nativeSummary(0, 'host-only')]))
  assert.deepEqual(nativeOnly.blocks, [])
  assert.equal(nativeOnly.nextBlockId, 1)
  assert.equal(nativeOnly.nextRunId, 1)
  const legacy = summaryEvent(3, {
    compactionId: 'legacy-plugin',
    summary: [{ type: 'text', text: '升级前插件写在顶层的 tier 与块号。' }],
    shadowedRange: { start: 8, end: 20 },
    shadowedSeqs: [8, 9, 10],
    shadowedTokenCount: 1200,
    provider: 'provider',
    model: 'model',
    tier: 2,
    kernelBlockId: 'b7',
  })
  const mixed = store.stateFor(fakeSession('native-and-legacy', [nativeSummary(0, 'host-mixed'), legacy]))
  assert.equal(mixed.blocks.length, 1)
  assert.equal(mixed.blocks[0].blockId, 'b7')
  assert.equal(mixed.blocks[0].tier, 2)
  assert.equal(mixed.nextBlockId, 8)
  assert.equal(mixed.nextRunId, 2)
})
