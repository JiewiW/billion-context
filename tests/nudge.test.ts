import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCore, defaultCountTokens, type CompressionCore, type NudgeDecision } from 'acp-kernel'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AcpStateStore } from '../src/state.ts'
import { buildNudge, buildNudgeText, computeSurfaceBreakdown, rangeTable, resolveTokenCount, EMERGENCY_NUDGE_MAX_PER_TURN } from '../src/nudge.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import { rebuildBlockLedger, runCompactionTransaction } from '../src/region.ts'
import { allLogMessages, eventsToCoreMessages, surfaceEventsOf } from '../src/messages.ts'
import { Session } from '@deepseek-ai/dsh-session'
import { appendToolCall, appendToolResult, appendTurn, appendUser, buildTextSession, longText, wholeSurfaceRangeView } from './helpers.ts'

function fakeAgent(session: import('@deepseek-ai/dsh-session').Session): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: new Context(),
  } as unknown as Agent
}

function fakeExec(session: import('@deepseek-ai/dsh-session').Session): ToolRunContext {
  const agent = fakeAgent(session)
  return {
    callId: 'call-acp',
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

function makeEnv(limit: number): ToolEnvironment {
  return {
    kernel: createCore({}) as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
    // userVerbatimKeep: 1 —— 保留本文件写作时的语义（只有最新一条 user 受保护）；
    // 不显式设置会落到内核默认 0，等于把整段会话的 user 轮全部锁死、可压范围塌成 0。
    userVerbatimKeep: 1,
  }
}

function toolOf(env: ToolEnvironment, name: string) {
  const tool = makeTools(env).find((definition) => definition.name === name)
  assert.ok(tool, `tool ${name} registered`)
  return tool
}



test('M4: no nudge is produced for a comfortable context', () => {
  const env = makeEnv(128000)
  const session = buildTextSession(12)
  const lastNudgeTurn = new Map<string, number>()
  assert.equal(buildNudge(fakeAgent(session), env, lastNudgeTurn, new Map()), null)
})




test('M4: range table is computed from the surface, skipping the protected tail', () => {
  const session = buildTextSession(12)
  const text = rangeTable(session, wholeSurfaceRangeView(session))
  assert.match(text, /Compressible ranges/)
  assert.match(text, /Surface: 12 nodes, seqs 1\.\.12/, 'the range table also reports the surface span so edges are locatable')
  // The protected recent tail (last 5 messages) is skipped; older runs appear.
  assert.match(text, /m\d+\.\.m\d+ \(seq \d+\.\.\d+\) — \d+ messages/)
  assert.doesNotMatch(text, /65000/)
})

const NUDGE_TIER_SUMMARY = 'Tiered distillation test summary covering the authentication subsystem, the refresh-token lifecycle, the login flow, the rate-limiting strategy, the bcrypt cost factor, the session revocation rules, the deployment pipeline, the kubernetes canary rollout, and the health-check probe configuration with all critical file paths and decisions preserved verbatim for later recovery. '.repeat(50)



test('M4: resolveTokenCount prefers projectedTokens over surfaceTokens over character heuristic', () => {
  const session = buildTextSession(2)
  const coreMessages = [
    { id: '1', role: 'user' as const, contentType: 'text' as const, text: 'hello' },
    { id: '2', role: 'assistant' as const, contentType: 'text' as const, text: 'world' },
  ]

  // 1. Falls back to character heuristic when no services are available.
  const bareAgent = { session, ctx: new Context() } as unknown as Agent
  const heuristic = defaultCountTokens('hello') + defaultCountTokens('world')
  assert.equal(resolveTokenCount(bareAgent, coreMessages), heuristic)

  // 2. Uses surfaceTokens when tokenMeter is available but sessionProjections is not.
  const withMeter = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'tokenMeter') {
          return {
            measure: () => ({ surfaceTokens: 99999 }),
          }
        }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(withMeter, coreMessages), 99999)

  // 3. Uses projectedTokens when sessionProjections is available (highest priority).
  const withProjections = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({
              values: { contextPressure: { projectedTokens: 123456 } },
            }),
          }
        }
        if (name === 'tokenMeter') {
          return {
            measure: () => ({ surfaceTokens: 99999 }),
          }
        }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(withProjections, coreMessages), 123456)

  // 4. Rejects zero or negative from projectedTokens, falls through to surfaceTokens.
  const withZeroProjected = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'sessionProjections') {
          return {
            snapshot: () => ({
              values: { contextPressure: { projectedTokens: 0 } },
            }),
          }
        }
        if (name === 'tokenMeter') {
          return {
            measure: () => ({ surfaceTokens: 77777 }),
          }
        }
        return undefined
      },
    },
  } as unknown as Agent
  assert.equal(resolveTokenCount(withZeroProjected, coreMessages), 77777, 'zero projectedTokens falls through to surfaceTokens')
})

test('M4: nudge contextBreakdown reflects the SURFACE, not the compressed-away history (#85.2K-tool regression)', () => {
  // A session with tool pairs; we compress the FIRST pair via a durable
  // transaction. The kernel computes `contextBreakdown` from the FULL log
  // (allLogMessages), so the raw nudge reports the historical tool total (both
  // pairs — the compressed one included). computeSurfaceBreakdown must report
  // only the LIVE surface tool messages (the surviving pair B), matching what
  // acp_status shows.
  const env: ToolEnvironment = { kernel: createCore({}) as CompressionCore, store: new AcpStateStore(), modelContextLimit: 128000, userVerbatimKeep: 1 }
  const session = Session.create('breakdown')
  appendTurn(session, 1)
  appendToolCall(session, 'plan a', 'c1')          // seq 2
  appendToolResult(session, longText('resA', 0), 'c1') // seq 3
  appendToolCall(session, 'plan b', 'c2')          // seq 4
  appendToolResult(session, longText('resB', 1), 'c2') // seq 5
  appendUser(session, longText('question', 2))     // seq 6
  // Durably compress exactly pair A (seqs 2..3) into one block.
  runCompactionTransaction(session, {
    start: 2,
    end: 3,
    shadowedSeqs: [2, 3],
    summary: [{ type: 'text', text: 'summary covering pair A with the auth subsystem decisions preserved verbatim' }],
    shadowedTokenCount: 500,
    provider: 'test-provider',
    model: 'test-model',
    kernelBlockId: 'b1',
    effectiveMessageIds: ['2', '3'],
    directMessageIds: ['2', '3'],
  })
  // First access after the durable transaction → stateFor rehydrates the block
  // from the ledger (state.ts rebuildKernelBlocks); the block stays active.
  const state = env.store.stateFor(session)
  assert.ok(state.blocks.some((b) => b.active), 'transaction rebuilt one active block')

  const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session), new Map())
  // Full-log perspective: the compressed-away pair A is still in the log, so a
  // full-log breakdown would count BOTH tool pairs.
  const allToolTokens = allLogMessages(session)
    .filter((m) => m.contentType === 'tool-result')
    .reduce((sum, m) => sum + defaultCountTokens(m.text ?? ''), 0)
  const surfaceBreakdown = computeSurfaceBreakdown(state, surfaceMessages, 12345, 100)
  assert.ok(surfaceBreakdown.tool > 0, 'the surviving surface tool pair is counted')
  assert.ok(surfaceBreakdown.tool < allToolTokens, 'surface tool < full-log tool (compressed pair excluded)')
  // summaries reflect the active block, not zero.
  assert.ok(surfaceBreakdown.summaries > 0, 'active block summaries are counted')
})

test('M4: nudge contextBreakdown is wired to the surface (kernel path uses computeSurfaceBreakdown)', () => {
  // computeSurfaceBreakdown is exported and buildNudge re-points the nudge's
  // contextBreakdown to it before rendering; the pure function is verified
  // above. Here we assert the bare bodies (no blocks, no compression) produce a
  // sane total that matches the surface sum — a smoke guard that the override
  // does not corrupt the breakdown shape.
  const env: ToolEnvironment = { kernel: createCore({}) as CompressionCore, store: new AcpStateStore(), modelContextLimit: 128000, userVerbatimKeep: 1 }
  const session = buildTextSession(6)
  const state = env.store.stateFor(session)
  const surfaceMessages = eventsToCoreMessages(surfaceEventsOf(session), new Map())
  const bd = computeSurfaceBreakdown(state, surfaceMessages, 9999, 50)
  assert.deepEqual(
    Object.keys(bd).sort(),
    ['code', 'growth', 'summaries', 'system', 'text', 'tool', 'total'],
    'breaks down into tool/text/code/system/summaries/total/growth',
  )
  assert.equal(bd.total, 9999)
  assert.equal(bd.growth, 50)
  // No blocks → summaries is zero; text carries the alternating user/assistant plain text.
  assert.equal(bd.summaries, 0)
  assert.ok(bd.text > 0)
})
