import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import AcpCompactionEngine, { resolveAcpConfig, type ForceCompressMode } from '../src/index.ts'
import { appendUser, appendAssistant, appendToolCall, appendToolResult, appendTurn } from './helpers.ts'
import { readFileSync } from 'node:fs'

/**
 * 0.5.2 — forceCompress (tools-only) mechanical enforcement.
 *
 * The session content comes from a REAL long-session capture
 * (session-1cc465f0-6a4d-4854-8124-c179914f6c76.jsonl, the flash-model run that
 * drifted into host native compaction). Only the pressure SIGNAL is injected
 * (sessionProjections.contextPressure.projectedTokens), the same seam the host
 * uses to drive the UI — the kernel then makes its REAL nudge decision from the
 * real message sequence. No synthetic "compress now" decision is fabricated.
 *
 * Four facts are asserted end to end through the actual cordis event bus:
 *   1. a nudge pins the session (llm/stream sees ONLY compress),
 *   2. a text-only turn with no tool call keeps the pin,
 *   3. a rejected/other tool call keeps the pin (host would reject it; here we
 *      simply observe the toolset is still compress-only),
 *   4. a landed compaction/summary (a SUCCESSFUL compress) releases the pin,
 *   5. a NEW turn clears a leftover pin even without an idle event (user stop /
 *      hard kill), and a nudge in that new turn re-pins — uniform switching.
 */

const FIXTURE = new URL('./fixtures/real-session-excerpt.json', import.meta.url)
const excerpt = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  source: string
  messages: { role: 'user' | 'assistant'; seq: number; text: string }[]
}

/** A genuine 13K-char tool result from the same real capture — enough mass for
 *  the kernel to see compressible content above minCompressRange. */
const longToolResult = readFileSync(
  new URL('./fixtures/real-long-tool-result.txt', import.meta.url),
  'utf8',
)

/** Build a REAL DSH Session from the real capture's message sequence. */
function sessionFromExcerpt(id: string): Session {
  const session = Session.create(id)
  appendTurn(session, 1)
  for (const m of excerpt.messages) {
    if (m.role === 'user') appendUser(session, m.text)
    else appendAssistant(session, m.text)
  }
  // One real oversized tool pair: the kernel needs >= minCompressRange of
  // compressible content to offer a T1 range (this is exactly what made the
  // real 122868-line session compressible).
  appendToolCall(session, 'inspect real session', 'real-call-1')
  appendToolResult(session, longToolResult, 'real-call-1')
  return session
}

interface FakeCtx {
  get(name: string): unknown
}

/** Agent with a controllable sessionProjections seam at the pressure level. */
function agentWithPressure(session: Session, projectedTokens: number): Agent {
  const hostCtx = new Context()
  const projections = {
    snapshot: () => ({ values: { contextPressure: { projectedTokens } } }),
  }
  const ctx = {
    get: (name: string) => (name === 'sessionProjections' ? projections : hostCtx.get(name as never)),
  } as unknown as FakeCtx
  return {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx,
  } as unknown as Agent
}

/** Mount a real engine on a real cordis fiber. */
async function mountEngine(
  root: Context,
  config: Record<string, unknown>,
): Promise<{ fiber: { dispose: () => Promise<void> }; engine: AcpCompactionEngine }> {
  let engine: AcpCompactionEngine | undefined
  const fiber = root.plugin((ctx) => {
    engine = new AcpCompactionEngine(ctx, {
      autoModelContextLimit: false,
      modelContextLimit: 1000,
      ...config,
    } as never)
  })
  await fiber
  if (engine === undefined) throw new Error('engine did not mount')
  return { fiber, engine }
}

/** Run one pre-step through the real bus; producer returns a benign enter. */
async function preStep(root: Context, agent: Agent): Promise<void> {
  await root.waterfall(
    'agent/pre-step' as never,
    { agent } as never,
    async () => ({ kind: 'enter', messages: [] }) as never,
  )
}

/** Run one llm/stream through the real bus; returns the (possibly mutated) tools. */
async function streamTools(
  root: Context,
  sessionId: string,
  tools: { name: string }[],
): Promise<{ name: string }[]> {
  const envelope = { sessionId, tools }
  await root.waterfall(
    'llm/stream' as never,
    envelope as never,
    () => ({ [Symbol.asyncIterator]: async function* () {} }) as never,
  )
  return envelope.tools
}

function emitSummary(root: Context, session: Session): void {
  root.emit('session/event' as never, session as never, {
    type: 'compaction/summary',
    time: Date.now(),
    seq: 1,
    data: {},
  } as never)
}

/** Simulate a NEW turn starting: the host appends a turn/start event. */
function startTurn(session: Session, turn: number): void {
  appendTurn(session, turn)
}

// ── Config surface ─────────────────────────────────────────────────────────

test('FC-1: forceCompress defaults to off and rejects unknown modes', () => {
  const forcedOff = resolveAcpConfig({})
  assert.equal(forcedOff.forceCompress, 'off')
  assert.equal(resolveAcpConfig({ forceCompress: 'tools-only' }).forceCompress, 'tools-only')
  assert.throws(
    () => resolveAcpConfig({ forceCompress: 'tool-choice' as ForceCompressMode }),
    /forceCompress must be 'off' or 'tools-only'/,
    'the rejected provider-level mode must fail fast, never silently pass',
  )
})

test('FC-2: off mode never narrows the toolset even under a nudge', async () => {
  const root = new Context()
  const { fiber } = await mountEngine(root, { forceCompress: 'off' })
  try {
    const session = sessionFromExcerpt('fc-off')
    const agent = agentWithPressure(session, 900) // 90% of a 1000-token window
    const all = [{ name: 'compress' }, { name: 'search_context' }, { name: 'bash' }]
    await preStep(root, agent)
    const tools = await streamTools(root, session.id, [...all])
    assert.deepEqual(tools.map((t) => t.name), ['compress', 'search_context', 'bash'])
  } finally {
    await fiber.dispose()
  }
})

// ── State machine (tools-only) ─────────────────────────────────────────────

test('FC-3: a real nudge pins the session to compress-only, and a no-tool turn keeps it', async () => {
  const root = new Context()
  const { fiber } = await mountEngine(root, { forceCompress: 'tools-only' })
  try {
    const session = sessionFromExcerpt('fc-pin')
    const agent = agentWithPressure(session, 900)
    const all = [{ name: 'compress' }, { name: 'decompress' }, { name: 'bash' }]

    await preStep(root, agent)
    const first = await streamTools(root, session.id, [...all])
    assert.deepEqual(first.map((t) => t.name), ['compress'], 'nudge must pin the very next request')

    // A plain-text answer that calls no tool does not change the pin.
    const second = await streamTools(root, session.id, [...all])
    assert.deepEqual(second.map((t) => t.name), ['compress'], 'text-only turn must stay pinned')

    // A successful compress releases it.
    emitSummary(root, session)
    const third = await streamTools(root, session.id, [...all])
    assert.deepEqual(third.map((t) => t.name), ['compress', 'decompress', 'bash'], 'success releases the pin')
  } finally {
    await fiber.dispose()
  }
})

test('FC-4: a failed/partial compress does NOT release the pin (no compaction/summary)', async () => {
  const root = new Context()
  const { fiber } = await mountEngine(root, { forceCompress: 'tools-only' })
  try {
    const session = sessionFromExcerpt('fc-fail')
    const agent = agentWithPressure(session, 900)
    const all = [{ name: 'compress' }, { name: 'bash' }]
    await preStep(root, agent)

    // Simulate the tool-result of a compress that returned `compress failed: …`:
    // a tool/result event with no compaction/summary following it.
    appendToolCall(session, 'compress', 'call-fail')
    appendToolResult(session, 'compress failed: Range contains no compressible messages', 'call-fail')
    root.emit('session/event' as never, session as never, {
      type: 'tool/result', time: Date.now(), seq: 2, data: { callId: 'call-fail' },
    } as never)

    const tools = await streamTools(root, session.id, [...all])
    assert.deepEqual(tools.map((t) => t.name), ['compress'], 'a failed compress must keep the pin')
  } finally {
    await fiber.dispose()
  }
})

test('FC-5: a new turn clears a leftover pin even with NO idle event (user stop / hard kill)', async () => {
  const root = new Context()
  const { fiber } = await mountEngine(root, { forceCompress: 'tools-only' })
  try {
    const session = sessionFromExcerpt('fc-turn-boundary')
    const pinnedAgent = agentWithPressure(session, 900) // 90% → nudge fires → pin
    const all = [{ name: 'compress' }, { name: 'bash' }]
    await preStep(root, pinnedAgent)
    assert.deepEqual((await streamTools(root, session.id, [...all])).map((t) => t.name), ['compress'])

    // The turn is killed WITHOUT an agent/status:'idle' (user stop / DSH hard
    // kill). A NEW turn starts; this turn has NO nudge (pressure back to 10%).
    startTurn(session, 2)
    const freshAgent = agentWithPressure(session, 100)
    await preStep(root, freshAgent)
    // The leftover pin from turn 1 must be gone: full toolset on the first
    // request of the new turn — otherwise the user is deadlocked.
    assert.deepEqual((await streamTools(root, session.id, [...all])).map((t) => t.name), ['compress', 'bash'])
  } finally {
    await fiber.dispose()
  }
})

test('FC-6: a new turn that DOES nudge re-enters compress-only (uniform switching logic)', async () => {
  const root = new Context()
  const { fiber } = await mountEngine(root, { forceCompress: 'tools-only' })
  try {
    const session = sessionFromExcerpt('fc-renudge')
    const all = [{ name: 'compress' }, { name: 'bash' }]
    await preStep(root, agentWithPressure(session, 900))
    assert.deepEqual((await streamTools(root, session.id, [...all])).map((t) => t.name), ['compress'])

    // New turn, still high pressure → the nudge legitimately re-pins.
    startTurn(session, 2)
    await preStep(root, agentWithPressure(session, 900))
    assert.deepEqual((await streamTools(root, session.id, [...all])).map((t) => t.name), ['compress'])
  } finally {
    await fiber.dispose()
  }
})
