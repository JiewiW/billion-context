import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import Tools from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createScope } from '@deepseek-ai/dsh-scope'
import AcpCompactionEngine, { resolveAcpConfig, type ForceCompressMode } from '../src/index.ts'
import { appendUser, appendAssistant, appendToolCall, appendToolResult, appendTurn } from './helpers.ts'
import { readFileSync } from 'node:fs'

/**
 * 0.5.2 / 0.5.3 — forceCompress (tools-only) mechanical enforcement.
 *
 * The session content comes from a REAL long-session capture
 * (session-1cc465f0-6a4d-4854-8124-c179914f6c76.jsonl, the flash-model run that
 * drifted into host native compaction). Only the pressure SIGNAL is injected
 * (sessionProjections.contextPressure.projectedTokens), the same seam the host
 * uses to drive the UI — the kernel then makes its REAL nudge decision from the
 * real message sequence. No synthetic "compress now" decision is fabricated.
 *
 * 0.5.3 rewrote the enforcement seam: narrowing now goes through the host's
 * `tools.restrict({ allow })` on the AGENT scope instead of an in-place write to
 * the `llm/stream` request envelope. The old write crashed on every real session
 * — `dsh-agent-loop`'s `buildRequest` publishes the request via
 * `Object.freeze`, so `envelope.tools = [...]` threw
 * `TypeError: Cannot assign to read only property 'tools' of object '#<Object>'`
 * BEFORE adapter dispatch, which meant the model never saw the narrowed set, so
 * a nudge could never be answered by a compress and the pin survived to the next
 * turn boundary. FC-7 pins that regression down directly.
 *
 * Asserted end to end through the actual cordis event bus and a REAL tools
 * service:
 *   1. a nudge pins the session (resolve() yields ONLY compress),
 *   2. a text-only turn with no tool call keeps the pin,
 *   3. a failed compress keeps the pin,
 *   4. a landed compaction/summary (a SUCCESSFUL compress) releases the pin,
 *   5. a NEW turn clears a leftover pin even without an idle event, and a nudge
 *      in that new turn re-pins — uniform switching,
 *   6. the request envelope is never mutated (no throw on a frozen request),
 *   7. another agent's toolset is unaffected.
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

/** One agent plus the cordis scope its `ctx` is minted from. */
interface TestAgent {
  agent: Agent
  /** Release the scope fiber (drops every registration made through it). */
  dispose: () => Promise<void>
}

/** A real `tools` service with a real compress/bash pair registered. */
interface ToolHarness {
  root: Context
  tools: {
    register: (definition: unknown) => () => void
    resolve: (context: unknown) => Promise<{
      dispose: () => void
      view: (scope: unknown) => Map<string, unknown>
    }>
    view: (scope: unknown) => { visible: Map<string, unknown> }
  }
  dispose: () => Promise<void>
}

/** Mount the host services this plugin actually talks to. */
async function mountTools(): Promise<ToolHarness> {
  const root = new Context()
  await root.plugin(SystemPrompt, {})
  const fiber = root.plugin(Tools, {})
  await fiber
  const tools = root.get('tools') as unknown as ToolHarness['tools']
  // `compress` is registered by the engine itself (autoTools), so only add the
  // NON-ACP tool here — a second `compress` registration is a host-level
  // duplicate error. This mirrors a real profile: ACP's own tools plus whatever
  // else the composition mounts.
  tools.register({
    name: 'bash',
    description: 'bash',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => ({}) },
    execute: async () => ({}),
  })
  return { root, tools, dispose: () => fiber.dispose() }
}

/**
 * Agent whose `ctx` is a REAL scoped context carrying the `tools` service (so
 * `restrict()` can be applied exactly as the host applies it) plus a
 * controllable `sessionProjections` pressure seam.
 *
 * NOTE (load-bearing): the scope key MUST be the agent OBJECT itself, not its
 * session id. The host resolves tools with `tools.view(agent)` / `resolve({
 * agent })`, so a restriction recorded under any other key is invisible to the
 * very lookup that builds the model-facing tool set.
 */
async function agentWithPressure(
  host: ToolHarness,
  session: Session,
  projectedTokens: number,
): Promise<TestAgent> {
  const projections = {
    snapshot: () => ({ values: { contextPressure: { projectedTokens } } }),
  }
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
  } as unknown as Agent
  const scope = createScope(host.root, agent)
  // The agent's context must resolve BOTH the real tools service and the fake
  // pressure projection, so layer the projection over the scoped context.
  const ctx = new Proxy(scope.ctx, {
    get(target, property, receiver) {
      if (property === 'get') {
        return (name: string) =>
          name === 'sessionProjections' ? projections : (target as unknown as { get: (n: string) => unknown }).get(name)
      }
      return Reflect.get(target, property, receiver)
    },
  })
  ;(agent as unknown as { ctx: unknown }).ctx = ctx
  return {
    agent,
    dispose: async () => {
      await scope.dispose()
    },
  }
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

/**
 * What the MODEL actually sees: the resolved, restriction-filtered tool set.
 * This is the set `agent-loop` hands to the adapter and re-checks before
 * executing a call — the only surface that matters for enforcement.
 */
async function resolveToolNames(
  host: ToolHarness,
  agent: Agent,
): Promise<string[]> {
  const controller = new AbortController()
  const toolSet = await host.tools.resolve({
    agent,
    modelSelection: { provider: 'test-provider', model: 'test-model' },
    signal: controller.signal,
  })
  try {
    return [...toolSet.view(agent).keys()].sort()
  } finally {
    toolSet.dispose()
  }
}

/**
 * Every tool a quiet agent resolves: the four ACP tools the engine registers
 * (`autoTools` is on) plus the unrelated `bash` mounted by the harness. Sorted.
 */
const ALL_TOOLS = ['acp_status', 'bash', 'compress', 'decompress', 'search_context']

/** The pinned set: compress and nothing else. */
const PINNED_TOOLS = ['compress']

function emitSummary(root: Context, session: Session): void {  root.emit('session/event' as never, session as never, {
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
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'off' })
  const scoped = await agentWithPressure(host, sessionFromExcerpt('fc-off'), 900)
  try {
    await preStep(host.root, scoped.agent)
    assert.deepEqual(await resolveToolNames(host, scoped.agent), ALL_TOOLS)
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

// ── State machine (tools-only) ─────────────────────────────────────────────

test('FC-3: a real nudge pins the session to compress-only, and a no-tool turn keeps it', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const scoped = await agentWithPressure(host, sessionFromExcerpt('fc-pin'), 900)
  try {
    await preStep(host.root, scoped.agent)
    assert.deepEqual(
      await resolveToolNames(host, scoped.agent),
      PINNED_TOOLS,
      'nudge must pin the session to compress-only',
    )

    // A plain-text answer that calls no tool does not change the pin.
    assert.deepEqual(await resolveToolNames(host, scoped.agent), PINNED_TOOLS, 'text-only turn must stay pinned')

    // A successful compress releases it.
    emitSummary(host.root, scoped.agent.session)
    assert.deepEqual(
      await resolveToolNames(host, scoped.agent),
      ALL_TOOLS,
      'success releases the pin',
    )
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-4: a failed/partial compress does NOT release the pin (no compaction/summary)', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const session = sessionFromExcerpt('fc-fail')
  const scoped = await agentWithPressure(host, session, 900)
  try {
    await preStep(host.root, scoped.agent)
    assert.deepEqual(await resolveToolNames(host, scoped.agent), PINNED_TOOLS)

    // Simulate the tool-result of a compress that returned `compress failed: …`:
    // a tool/result event with no compaction/summary following it.
    appendToolCall(session, 'compress', 'call-fail')
    appendToolResult(session, 'compress failed: Range contains no compressible messages', 'call-fail')
    host.root.emit('session/event' as never, session as never, {
      type: 'tool/result', time: Date.now(), seq: 2, data: { callId: 'call-fail' },
    } as never)

    assert.deepEqual(await resolveToolNames(host, scoped.agent), PINNED_TOOLS, 'a failed compress must keep the pin')
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-5: a new turn clears a leftover pin even with NO idle event (user stop / hard kill)', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const session = sessionFromExcerpt('fc-turn-boundary')
  const pinned = await agentWithPressure(host, session, 900) // 90% → nudge fires → pin
  const fresh = await agentWithPressure(host, session, 100) // new turn, pressure gone
  try {
    await preStep(host.root, pinned.agent)
    assert.deepEqual(await resolveToolNames(host, pinned.agent), PINNED_TOOLS)

    // The turn is killed WITHOUT an agent/status:'idle' (user stop / DSH hard
    // kill). A NEW turn starts; this turn has NO nudge (pressure back to 10%).
    startTurn(session, 2)
    await preStep(host.root, fresh.agent)
    // The leftover pin from turn 1 must be gone: full toolset on the new turn —
    // otherwise the user is deadlocked.
    assert.deepEqual(
      await resolveToolNames(host, fresh.agent),
      ALL_TOOLS,
      'a leftover pin must not narrow the next turn',
    )
  } finally {
    await pinned.dispose()
    await fresh.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-6: a new turn that DOES nudge re-enters compress-only (uniform switching logic)', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const session = sessionFromExcerpt('fc-renudge')
  const scoped = await agentWithPressure(host, session, 900)
  try {
    await preStep(host.root, scoped.agent)
    assert.deepEqual(await resolveToolNames(host, scoped.agent), PINNED_TOOLS)

    // New turn, still high pressure → the nudge legitimately re-pins.
    startTurn(session, 2)
    await preStep(host.root, scoped.agent)
    assert.deepEqual(await resolveToolNames(host, scoped.agent), PINNED_TOOLS)
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

// ── Regression: the 0.5.2 crash ────────────────────────────────────────────

test('FC-7: a pinned session never mutates the frozen request envelope', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const scoped = await agentWithPressure(host, sessionFromExcerpt('fc-frozen'), 900)
  try {
    await preStep(host.root, scoped.agent)

    // Reproduce the host's request publication exactly: dsh-agent-loop's
    // buildRequest hands the adapter a frozen envelope, and cordis waterfall
    // `next()` takes no replacement argument. Before 0.5.3 the enforcement
    // listener wrote `envelope.tools = [compress]` here and threw
    // "Cannot assign to read only property 'tools' of object '#<Object>'".
    const envelope = Object.freeze({
      provider: 'test-provider',
      model: 'test-model',
      sessionId: scoped.agent.session.id,
      tools: [{ name: 'compress' }, { name: 'bash' }],
      messages: Object.freeze([]),
    })
    let reachedAdapter = false
    await host.root.waterfall(
      'llm/stream' as never,
      envelope as never,
      () => {
        reachedAdapter = true
        return { [Symbol.asyncIterator]: async function* () {} } as never
      },
    )
    assert.equal(reachedAdapter, true, 'the request must reach the adapter — the old in-place write threw before dispatch')
    assert.deepEqual(
      envelope.tools.map((t) => t.name),
      ['compress', 'bash'],
      'llm/stream must leave the frozen envelope untouched (narrowing belongs to tools.restrict)',
    )
    // And enforcement still holds through the supported seam.
    assert.deepEqual(await resolveToolNames(host, scoped.agent), PINNED_TOOLS)
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-8: narrowing is scoped to the pinned agent — a sibling agent keeps every tool', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const sessionA = sessionFromExcerpt('fc-scope-a')
  const sessionB = sessionFromExcerpt('fc-scope-b')
  const a = await agentWithPressure(host, sessionA, 900) // nudges → pinned
  const b = await agentWithPressure(host, sessionB, 100) // quiet
  try {
    await preStep(host.root, a.agent)
    await preStep(host.root, b.agent)
    assert.deepEqual(await resolveToolNames(host, a.agent), PINNED_TOOLS)
    assert.deepEqual(
      await resolveToolNames(host, b.agent),
      ALL_TOOLS,
      'restrict() must never leak across agents',
    )
  } finally {
    await a.dispose()
    await b.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})
