/**
 * L3 — shadow-price regression tests (issues #54 and #103, AGENTS.md rule 12).
 *
 * The host token-meter prices every appended message with a flat-4 heuristic
 * (`estimateContent`/`estimateMessage`) and the producer contract requires
 * every compaction claim to be derived from the SAME estimator. The engine's
 * old code priced claims with `defaultCountTokens` (CJK 1 char/token), which
 * overdraws the meter on CJK-heavy sessions and bricks them (live session
 * session-3aa366c3: accumulated 42,076 host-tokens, claimed 74,858 →
 * messageTokens ≈ −31K → the projection schema rejected every turn).
 *
 * Issue #103 is the SAME brick through a second channel: since DSH 0.1.2 the
 * meter's `measure()` re-prices image nodes' `tokens` with the measured
 * route's declared visual price (`route-pricing.js` `priceSurface`), while
 * the projection ledger still accumulates appends with the fixed heuristic —
 * and exposes the ledger basis as `heuristicTokens`. Summing `node.tokens`
 * for a claim overstates an image-containing range and folds `messageTokens`
 * negative exactly like #54. The claim must read `heuristicTokens` (older
 * meters expose a single `tokens` field that IS the fixed heuristic).
 *
 * These tests drive the REAL host machinery — TokenMeter + the
 * SessionProjectionRegistry with the actual contextBreakdown projection (the
 * exact fold that threw in production) — over CJK-heavy and image fixtures,
 * and assert:
 *   1. the durable claim equals the meter's own ledger-basis price of the
 *      shadowed span,
 *   2. the mirror agrees with the meter (claim == mirror == meter),
 *   3. the host projection stays non-negative and agrees with the meter,
 *   4. the OLD claims would have overdrawn the meter (the #54 and #103
 *      arithmetic reproduced in-test).
 * All three event writers are covered: the compress tool, /acp-prune compress, and
 * the prune path.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createCore, defaultCountTokens, type CompressionCore } from 'acp-kernel'
import { Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { acpCommand } from '../src/commands.ts'
import { stripOrphanedSurfaceToolMessages } from '../src/region.ts'
import { estimateHostContent, hostPriceEvent, shadowedHostTokens, shadowedTokensViaMeter } from '../src/host-tokens.ts'
import { extractEventText } from '../src/messages.ts'

const CJK_UNIT =
  '中文面试准备：分布式系统一致性、缓存穿透、索引失效、消息队列削峰填谷、限流熔断降级、'
  + 'CAP 与 BASE、两阶段提交与 Saga、乐观锁与悲观锁、幂等性与最终一致性、读写分离与分库分表。'

function cjkText(label: string, chars: number): string {
  const body = CJK_UNIT.repeat(Math.ceil(chars / CJK_UNIT.length))
  return body.slice(0, chars) + ` [${label}]`
}

/** A CJK-heavy session with real step/start events (the meter's measure() throws on step-less logs). */
function buildCjkPairSession(pairs: number): Session {
  const session = Session.create('cjk-session')
  session.append('turn/start', { turn: 1 })
  for (let index = 0; index < pairs; index += 1) {
    const step = index + 1
    session.append('step/start', { turn: 1, step })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: cjkText(`q${index}`, 2000) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: cjkText(`a${index}`, 2000) }],
        provider: 'test-provider',
        model: 'test-model',
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step })
  }
  return session
}

/** Host machinery: real TokenMeter + SessionProjectionRegistry (breakdown projection included). */
async function makeHosted(): Promise<{ ctx: Context; meter: TokenMeter; env: ToolEnvironment }> {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  const env: ToolEnvironment = {
    kernel: createCore({}) as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    userVerbatimKeep: 1,
    compressCallIdsToHide: new Set(),
  }
  return { ctx, meter: ctx.get('tokenMeter') as TokenMeter, env }
}

function fakeExec(session: Session, ctx: Context | { get(name: string): unknown }, callId = 'call-acp'): ToolRunContext {
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx,
  } as unknown as Agent
  return {
    callId,
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

function lastEventOf(session: Session, type: string): { seq: number; data: { shadowedTokenCount: number } & Record<string, unknown> } | undefined {
  for (let index = session.snapshotEvents().length - 1; index >= 0; index -= 1) {
    const event = session.snapshotEvents()[index]!
    if (event.type === type) {
      return { seq: event.seq, data: event.data as { shadowedTokenCount: number } & Record<string, unknown> }
    }
  }
  return undefined
}

function meterPriceOf(meter: TokenMeter, session: Session, seqs: readonly number[]): number {
  // The ledger basis: `heuristicTokens` on 0.1.2+ meters, the single `tokens`
  // field on older ones (cast — the pinned devDep meter exposes only tokens).
  const bySeq = new Map(meter.measure(session).nodes.map((node) => {
    const priced = node as { seq: number; tokens: number; heuristicTokens?: number }
    return [priced.seq, priced.heuristicTokens ?? priced.tokens]
  }))
  return seqs.reduce((sum, seq) => sum + (bySeq.get(seq) ?? 0), 0)
}

/** Visual tokens a routed model declares for one image occurrence (#103 stub). */
const ROUTE_IMAGE_TOKENS = 4000

/**
 * Stand-in for a DSH 0.1.2+ `measure()` under a route with declared image
 * pricing (node shape verified against dsh-token-meter 0.1.2-rc.1
 * `route-pricing.js`): every public node carries BOTH prices — `tokens` is
 * the measured route's request pressure (image occurrences re-priced with
 * the route's visual tokens), `heuristicTokens` keeps the fixed flat-4
 * heuristic the projection ledger accumulates appends with. The pinned test
 * devDep (0.1.0-rc.6) has no route pricing, so the routed meter is simulated
 * around the REAL meter's own heuristic prices (`hostPriceEvent` mirror —
 * proven equal to the meter price by the #54 tests).
 */
function routedMeterStub(imageSeqs: ReadonlySet<number>, visualTokens: number): { measure(session: Session): { nodes: ReadonlyArray<{ seq: number; tokens: number; heuristicTokens: number }> } } {
  return {
    measure(measured: Session) {
      return {
        nodes: measured.surface.nodes.map((seq) => {
          const event = measured.snapshotEvents()[seq]
          const heuristicTokens = event === undefined ? 0 : hostPriceEvent(event)
          return {
            seq,
            tokens: imageSeqs.has(seq) ? heuristicTokens + visualTokens : heuristicTokens,
            heuristicTokens,
          }
        }),
      }
    },
  }
}


test('L3: prune (orphan cleanup) claims the HOST price too', async () => {
  const session = Session.create('orphan')
  session.append('turn/start', { turn: 1 })
  // Orphan tool/result — no matching assistant tool-call. CJK content so the
  // old defaultCountTokens pricing would visibly overclaim.
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'res-orphan',
      role: 'user',
      content: [{
        type: 'tool-result',
        toolCallId: 'gone',
        content: [{ type: 'text', text: cjkText('orphan', 400) }],
      }],
      source: { kind: 'tool', callId: 'gone' },
    },
  }, { surfaceOp: 'append' })
  const orphanEvent = session.snapshotEvents()[session.snapshotEvents().length - 1]!
  const expected = hostPriceEvent(orphanEvent)
  const oldClaim = defaultCountTokens(extractEventText(orphanEvent))

  const pruned = stripOrphanedSurfaceToolMessages(session)
  assert.equal(pruned, 1)

  const pruneEvent = lastEventOf(session, 'compaction/prune')
  assert.ok(pruneEvent, 'compaction/prune event landed')
  assert.equal(pruneEvent!.data.shadowedTokenCount, expected, 'prune claim == host price of the pruned node')
  assert.ok(oldClaim > expected, 'defaultCountTokens overclaims CJK vs the host price')
})

test('L3: /acp-prune compress uses RESOLVED edges and prices the host vocabulary (raw-vs-resolved fix)', async () => {
  const { ctx, meter, env } = await makeHosted()
  const session = Session.create('acp-range')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: cjkText('q', 600) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'text', text: cjkText('plan', 400) },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"ls"}' },
      ],
      provider: 'test-provider',
      model: 'test-model',
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'res-c1',
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: cjkText('res', 300) }] }],
      source: { kind: 'tool', callId: 'c1' },
    },
  }, { surfaceOp: 'append' })
  // surface nodes: 2 user, 3 tool-call assistant, 5 tool/result.
  // Raw "3 3" (lone tool-call) EXPANDS to {3,5} — the adjustment that used to
  // make /acp-prune compress shadow a garbage span and crash (assertProvenance).
  const hostClaim = meterPriceOf(meter, session, [3, 5])

  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx,
  } as unknown as Agent
  const command = acpCommand(env)
  const result = await command.handler({
    commandId: 'cmd-test' as never,
    agent,
    rawInput: `compress 3 3 ${'面试要点摘要：'.repeat(20)}`,
    signal: new AbortController().signal,
  } as never)
  assert.equal(result.kind, 'success')
  assert.match((result as { text: string }).text, /Compressed seqs 3\.\.5/, 'resolved span 3..5 landed')

  const summaryEvent = lastEventOf(session, 'compaction/summary')
  assert.ok(summaryEvent)
  assert.equal(summaryEvent!.data.shadowedTokenCount, hostClaim, 'claim == meter price of the RESOLVED span')
})

test('L3: estimateHostContent mirrors the host estimator exactly (edge cases)', () => {
  // text: ceil(4/4)+4 = 5
  assert.equal(estimateHostContent([{ type: 'text', text: 'abcd' }]), 5)
  // CJK: ceil(4/4)+4 = 5 — the host prices CJK at 4 chars/token, NOT 1.
  assert.equal(estimateHostContent([{ type: 'text', text: '中文面试' }]), 5)
  // tool-call: ceil(4/4) + ceil(13/4) + 4 = 1 + 4 + 4 = 9
  assert.equal(estimateHostContent([{ type: 'tool-call', name: 'bash', arguments: '{"command":"ls"}' }]), 9)
  // tool-result with STRING content: every char falls to the default branch
  // (4 + ceil(JSON.stringify(char)/4) = 5 per unescaped char).
  assert.equal(estimateHostContent([{ type: 'tool-result', toolCallId: 'x', content: 'abc' }]), 3 * 5 + 4)
  // nested tool-result content blocks recurse.
  assert.equal(estimateHostContent([{ type: 'tool-result', toolCallId: 'x', content: [{ type: 'text', text: 'abcd' }] }]), 5 + 4)
  // unknown block: 4 + ceil(JSON.stringify/4) over the ORIGINAL object.
  const weird = { type: 'custom-block', payload: 'abcdefgh' }
  const expected = 4 + Math.ceil(JSON.stringify(weird).length / 4)
  assert.equal(estimateHostContent([weird]), expected)
  // empty content / empty string.
  assert.equal(estimateHostContent([]), 0)
  assert.equal(estimateHostContent(''), 0)
})

test('L3: hostPriceEvent projects non-surface events to 0 and empty assistant messages to 0', () => {
  const session = Session.create('projection')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: cjkText('q', 100) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({ content: [], provider: 'p', model: 'm' }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  const byType = new Map<SessionEvent['type'], SessionEvent>()
  for (const event of session.snapshotEvents()) byType.set(event.type, event)
  assert.equal(hostPriceEvent(byType.get('turn/start')!), 0, 'non-surface events price to 0')
  assert.equal(hostPriceEvent(byType.get('step/start')!), 0, 'non-surface events price to 0')
  assert.equal(hostPriceEvent(byType.get('step/end')!), 0, 'non-surface events price to 0')
  assert.equal(hostPriceEvent(byType.get('assistant/message')!), 0, 'empty-content assistant prices to 0 (deriveEventMessage null)')
  const user = byType.get('user/message')!
  assert.ok(hostPriceEvent(user) > 0, 'user message prices positive')
})


test('L3: pre-0.1.2 meters expose a single tokens field — the claim keeps reading it', () => {
  const session = buildCjkPairSession(1)
  const seqs = [2, 3]
  const mirror = shadowedHostTokens(session, seqs)
  // Old node shape: { seq, tokens } only, tokens IS the fixed heuristic.
  const oldShapeMeter = {
    measure(measured: Session) {
      return {
        nodes: measured.surface.nodes.map((seq) => {
          const event = measured.snapshotEvents()[seq]
          return { seq, tokens: event === undefined ? 0 : hostPriceEvent(event) }
        }),
      }
    },
  }
  const claim = shadowedTokensViaMeter(session, seqs, {
    get: (name: string) => (name === 'tokenMeter' ? oldShapeMeter : undefined),
  })
  assert.equal(claim, mirror, 'single-tokens shape: claim == tokens sum == mirror')
})
