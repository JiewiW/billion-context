/**
 * The `minCompressRange` floor is a T1 concept and must never reach T2/T3.
 *
 * Why this is not obvious from the code: the apply-side gate exempts a range
 * whose boundary is a kernel block ref (`boundaryKind === 'block'`), and the
 * host turns every checkpoint seq into exactly such a ref, so distillation
 * happens to escape today. That escape is INCIDENTAL — it is a byproduct of
 * boundary resolution, not a statement about tiers. A single regression in
 * either the ref mapping or the exemption silently reinstates a floor that is
 * arithmetically unreachable for distillation: T2 summarizes T1 blocks, whose
 * summaries are already far under the T1 floor by construction, so a 5000-char
 * minimum can NEVER be met no matter how much material the session holds.
 * These tests pin the contract itself — distillation ignores the floor — at a
 * floor far above every summary, so an incidental escape cannot mask a break.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { createCore, type CompressionCore } from 'acp-kernel'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { appendAssistant, appendToolCall, appendToolResult, appendTurn, appendUser, longText } from './helpers.ts'
import type { Agent, ToolRunContext } from '@deepseek-ai/dsh-tools'

/** A floor no summary could ever clear — proves the exemption, not the size. */
const ABSURD_FLOOR = 250_000

function makeEnv(): ToolEnvironment {
  return {
    kernel: createCore(),
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    userVerbatimKeep: 1,
    compressCallIdsToHide: new Set(),
    // `coreOverrides` is the documented escape hatch and the only path that
    // reaches `input.config` (createCore takes ports, never a config), so this
    // is both how an operator raises the floor and how the test must raise it.
    coreOverrides: { compress: { minCompressRange: ABSURD_FLOOR } },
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
    callId: 'call-acp',
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

/**
 * Enough turns that an early range sits well outside the protected tail (the
 * last 3 messages and the most recent user turn always stay visible). Tool
 * results are the foldable material — user messages are always protected.
 */
function plainSession(name: string): Session {
  const session = Session.create(name)
  appendTurn(session, 1)
  appendUser(session, 'investigate the auth flow')
  for (let i = 0; i < 8; i++) {
    appendToolCall(session, `inspect part ${i}`, `c${i}`)
    appendToolResult(session, longText(`r${i}`, i), `c${i}`)
    appendAssistant(session, longText(`a${i}`, i + 100), 1, i + 1)
  }
  return session
}

/** A summary that clears the 50-char minimum and stays under the 20000 cap. */
function sizedSummary(label: string): string {
  return `${label}: ` + 'z'.repeat(400)
}

/**
 * Material far above ABSURD_FLOOR, so the T1 fold in the distillation test can
 * legitimately clear a floor that nothing incidental would clear.
 */
function hugeText(label: string): string {
  return `${label} ${'w'.repeat(ABSURD_FLOOR + 5000)}`
}

async function callCompress(
  env: ToolEnvironment,
  session: Session,
  content: { startSeq: number | string; endSeq: number | string; summary: string }[],
): Promise<string> {
  const compress = makeTools(env).find((definition) => definition.name === 'compress')
  assert.ok(compress, 'compress registered')
  const result = await compress.execute({ content } as never, fakeExec(session))
  return (result as { text: string }).text
}

test('gate: the T1 floor still rejects an undersized plain fold', async () => {
  // Control. If this ever starts succeeding, the floor is gone entirely and the
  // distillation assertions below would prove nothing.
  const session = plainSession('gate-control')
  const text = await callCompress(makeEnv(), session, [
    { startSeq: 2, endSeq: 3, summary: sizedSummary('control') },
  ])
  assert.match(text, /too small/i, 'a plain (non-block) fold is still floor-gated')
  assert.match(text, new RegExp(String(ABSURD_FLOOR)), 'the message names the configured floor')
})

test('gate: T2 distillation is exempt from the floor', async () => {
  const env = makeEnv()
  const session = Session.create('gate-distill-t2')
  appendTurn(session, 1)
  appendUser(session, 'investigate the auth flow')
  // Foldable material: tool results, not user words (user messages are always
  // protected). One huge result clears ABSURD_FLOOR on its own.
  appendToolCall(session, 'dump the auth module', 'c0')
  appendToolResult(session, hugeText('auth module dump'), 'c0')
  appendAssistant(session, longText('a0', 200), 1, 1)
  for (let i = 1; i < 6; i++) {
    appendToolCall(session, `inspect part ${i}`, `c${i}`)
    appendToolResult(session, longText(`r${i}`, i), `c${i}`)
    appendAssistant(session, longText(`a${i}`, i + 100), 1, i + 1)
  }
  // Build a real T1 block first, over a range whose real char count clears the
  // floor. The floor measures the RANGE, never the summary.
  const first = await callCompress(env, session, [
    { startSeq: 2, endSeq: 3, summary: sizedSummary('tier1') },
  ])
  assert.doesNotMatch(first, /too small/i, 'the T1 fold itself clears the floor')
  assert.match(first, /tier 1/i, 'a fresh fold is tier 1')

  // Distill that block via its block ref. The summary is TINY — far under the
  // floor — which is the whole point: distillation must not be measured by it.
  const second = await callCompress(env, session, [
    { startSeq: 'b1', endSeq: 'b1', summary: 'T2 distilled: the auth module dump showed JWT rotation on every refresh.' },
  ])
  assert.doesNotMatch(second, /too small/i, 'T2 distillation is never size-gated')
  // POSITIVE assertion: a merely "not failed" check is vacuous — the kernel's
  // unresolved-ref error ("None of the N requested range(s) resolved") matches
  // neither /too small/ nor /failed/. The tier stamp is the only evidence the
  // distillation actually landed.
  assert.match(second, /tier 2/i, 'the distillation actually landed as tier 2')
})

test('gate: a MIXED batch (block + plain) is exempt too', async () => {
  // A per-range verdict would reject the whole transaction over a floor the
  // distill half cannot be measured by — so one block edge exempts the batch.
  const env = makeEnv()
  const session = Session.create('gate-mixed')
  appendTurn(session, 1)
  appendUser(session, 'investigate the auth flow')
  appendToolCall(session, 'dump the auth module', 'c0')
  appendToolResult(session, hugeText('auth module dump'), 'c0')
  appendAssistant(session, longText('a0', 200), 1, 1)
  for (let i = 1; i < 6; i++) {
    appendToolCall(session, `inspect part ${i}`, `c${i}`)
    appendToolResult(session, longText(`r${i}`, i), `c${i}`)
    appendAssistant(session, longText(`a${i}`, i + 100), 1, i + 1)
  }
  const first = await callCompress(env, session, [
    { startSeq: 2, endSeq: 3, summary: sizedSummary('tier1') },
  ])
  assert.match(first, /tier 1/i, 'the T1 block exists')

  // b1 (distill) together with a plain range far under the floor. The plain half
  // alone would be rejected; the block edge must carry the batch.
  const mixed = await callCompress(env, session, [
    { startSeq: 'b1', endSeq: 'b1', summary: sizedSummary('distilled') },
    { startSeq: 10, endSeq: 11, summary: sizedSummary('small plain span') },
  ])
  assert.doesNotMatch(mixed, /too small/i, 'the block edge exempts the whole batch')
  assert.match(mixed, /tier 2/i, 'the distill half actually landed (a "no error" check alone is vacuous)')
})
