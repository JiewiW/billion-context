import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import AcpCompactionEngine, { AcpCompactionEngine as Named, resolveAcpConfig } from '../src/index.ts'
import { rebuildBlockLedger } from '../src/region.ts'
import { SUMMARY_FRAME_PREFIX, eventsToCoreMessages, surfaceEventsOf } from '../src/messages.ts'
import { sessionEventsOf } from '../src/session-events.ts'
import { buildTextSession, appendUser, appendAssistant, longText } from './helpers.ts'

/**
 * M5 — the automatic trigger half that compaction-basic has and ACP was
 * missing: `agent/request-error` context-overflow recovery
 * (docs/dsh-porting-verification.md, architecture fact 2). ACP stays
 * model-driven for pressure — the pre-step listener only nudges — but a
 * provider-confirmed CONTEXT_WINDOW_EXCEEDED is the ONE automatic action:
 * emergency-compact the largest eligible block and answer the seam's
 * `{ kind: 'retry' }` protocol instead of letting the error rethrow.
 *
 * 内核配置口径（userVerbatimKeep）：本文件所有用例都按「只有最新一条 user 受保护」
 * 的语义来造会话（buildTextSession(n) 的 user 轮只有个位数，宿主默认 12 等于全保护、
 * 没有任何可压的量）。注意 `AcpConfig.userVerbatimKeep` 目前**到不了内核**——
 * src/index.ts 的 env 字面量没有这个键的 getter，compactForOverflow 又只读
 * `{ ...this.env }`，于是引擎路径永远拿到内核默认 0。在 src 补上 getter 之前，
 * 这里统一走 `coreOverrides: { userVerbatimKeep: 1 }`（文档化的内核逃生阀，
 * 合并顺序在最后）；getter 补上后这些配置仍然成立，不需要回改。
 */

/** Minimal agent handle, same shape the tools tests use. */
function fakeAgent(session: Session, ctx: Context): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx,
  } as unknown as Agent
}

/** Dispatch one request-error through the same bus the loop uses. */
function requestError(
  ctx: Context,
  agent: Agent,
  failure: { code: string; message: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<{ kind: 'retry' } | undefined> {
  return ctx.waterfall(
    'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'test-provider', failure, retryPolicy: undefined, signal },
    () => Promise.resolve(undefined),
  )
}

const OVERFLOW = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'input too long' }

function compactionSummaryCount(session: Session): number {
  return sessionEventsOf(session).filter((event) => event.type === 'compaction/summary').length
}

test('M5: request-error listener delegates non-overflow failures (error preserved)', async () => {
  const ctx = new Context()
  const engine = new Named(ctx, { modelContextLimit: 100000, userVerbatimKeep: 1, coreOverrides: { userVerbatimKeep: 1 } })
  const session = buildTextSession(30)
  const action = await requestError(ctx, fakeAgent(session, ctx), { code: 'RATE_LIMITED', message: 'slow down' })
  assert.equal(action, undefined, 'a non-overflow failure must pass through to the default')
  assert.equal(compactionSummaryCount(session), 0, 'no compaction for a non-overflow failure')
  void engine
})





test('M5: nothing eligible to compact → error preserved without a phantom block', async () => {
  const ctx = new Context()
  const engine = new Named(ctx, { modelContextLimit: 100000, userVerbatimKeep: 1, coreOverrides: { userVerbatimKeep: 1 } })
  // Every message sits inside the protected recent tail, so no eligible range
  // exists — the listener must hand the error back untouched.
  const session = buildTextSession(4)
  const action = await requestError(ctx, fakeAgent(session, ctx), OVERFLOW)
  assert.equal(action, undefined, 'no eligible range → the original error is preserved')
  assert.equal(compactionSummaryCount(session), 0, 'no phantom compaction')
})

test('M5: aborted turn never compacts', async () => {
  const ctx = new Context()
  const engine = new Named(ctx, { modelContextLimit: 100000, userVerbatimKeep: 1, coreOverrides: { userVerbatimKeep: 1 } })
  const session = buildTextSession(30)
  const controller = new AbortController()
  controller.abort()
  const action = await requestError(ctx, fakeAgent(session, ctx), OVERFLOW, controller.signal)
  assert.equal(action, undefined, 'aborted turn → no retry')
  assert.equal(compactionSummaryCount(session), 0)
})

test('M5: maxOverflowRetries 0 disables the automatic recovery', async () => {
  const ctx = new Context()
  const engine = new Named(ctx, { modelContextLimit: 100000, maxOverflowRetries: 0 })
  const session = buildTextSession(30)
  const action = await requestError(ctx, fakeAgent(session, ctx), OVERFLOW)
  assert.equal(action, undefined, 'explicit zero budget → error preserved')
  assert.equal(compactionSummaryCount(session), 0)
})

test('M5: invalid maxOverflowRetries fails engine construction loudly', () => {
  assert.throws(() => new Named(new Context(), { maxOverflowRetries: -1 }), /maxOverflowRetries must be a non-negative integer/)
  assert.throws(() => new Named(new Context(), { maxOverflowRetries: 1.5 }), /maxOverflowRetries must be a non-negative integer/)
})



