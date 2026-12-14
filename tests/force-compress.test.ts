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
 * 0.7.0 — forceCompress (tools-only) PROMPT-LEVEL enforcement.
 *
 * Pre-0.7.0 this used `tools.restrict({ allow: ['compress'] })`, which caused
 * three measured bugs on a real flash session (2026-12-11):
 *   (1) a failed compress left the restriction un-released for the whole turn
 *       (release was gated ONLY on `compaction/summary`), so `read` / `job_kill`
 *       / `memory_log` became "unknown tool";
 *   (2) the 75→4 tool-list flip invalidated the prompt-prefix cache for two
 *       steps (~199K tokens re-sent uncached);
 *   (3) two plugins both calling restrict() intersect to a deadlock.
 *
 * 0.7.0 enforces through a STABLE prompt message instead: a nudge sets a pin for
 * the turn, and every FOLLOWING step in that pinned turn appends one constant
 * strong instruction to `decision.messages`. No tool is ever hidden. This file
 * asserts the new contract end-to-end through the real cordis event bus.
 *
 * The session content comes from a REAL long-session capture; only the pressure
 * SIGNAL is injected (sessionProjections.contextPressure.projectedTokens), the
 * same seam the host uses. The kernel makes its REAL nudge decision.
 */

const FIXTURE = new URL('./fixtures/real-session-excerpt.json', import.meta.url)
const excerpt = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  source: string
  messages: { role: 'user' | 'assistant'; seq: number; text: string }[]
}

const longToolResult = readFileSync(
  new URL('./fixtures/real-long-tool-result.txt', import.meta.url),
  'utf8',
)

function sessionFromExcerpt(id: string): Session {
  const session = Session.create(id)
  appendTurn(session, 1)
  for (const m of excerpt.messages) {
    if (m.role === 'user') appendUser(session, m.text)
    else appendAssistant(session, m.text)
  }
  appendToolCall(session, 'inspect real session', 'real-call-1')
  appendToolResult(session, longToolResult, 'real-call-1')
  return session
}

interface TestAgent {
  agent: Agent
  dispose: () => Promise<void>
}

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
  tools.register({
    name: 'bash',
    description: 'bash',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => ({}) },
    execute: async () => ({}),
  })
  return { root, tools, dispose: () => fiber.dispose() }
}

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
    dispose: async () => { await scope.dispose() },
  }
}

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

interface StepDecision {
  kind: string
  messages: {
    role?: string
    content?: { type?: string; text?: string }[]
    source?: { form?: string }
  }[]
}

/** Run one pre-step through the real bus; producer returns a benign enter. */
async function preStep(root: Context, agent: Agent): Promise<StepDecision> {
  return await root.waterfall(
    'agent/pre-step' as never,
    { agent } as never,
    async () => ({ kind: 'enter', messages: [] }) as never,
  ) as StepDecision
}

/** The stable strong instruction message(s) appended while pinned. */
function forceInstructions(decision: StepDecision): string[] {
  return (decision.messages ?? [])
    // `form: 'all'` is this row's declared prune contract (docs/form-spec.md).
    .filter((m) => m.source?.form === 'all' && m.source?.kind === 'plugin:dsh-proactive-compaction')
    .flatMap((m) => (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? ''))
}

async function resolveToolNames(host: ToolHarness, agent: Agent): Promise<string[]> {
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

const ALL_TOOLS = ['acp_status', 'bash', 'compress', 'decompress', 'search_context']

function emitSummary(root: Context, session: Session): void {
  root.emit('session/event' as never, session as never, {
    type: 'compaction/summary',
    time: Date.now(),
    seq: 1,
    data: {},
  } as never)
}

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

test('FC-2 (0.7.0): NEVER narrows the toolset — even under a sustained nudge', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const scoped = await agentWithPressure(host, sessionFromExcerpt('fc-off'), 900)
  try {
    await preStep(host.root, scoped.agent) // nudge step
    await preStep(host.root, scoped.agent) // pinned step
    await preStep(host.root, scoped.agent) // another pinned step
    assert.deepEqual(
      await resolveToolNames(host, scoped.agent),
      ALL_TOOLS,
      '0.7.0 never hides a tool — the whole point of the fix',
    )
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

// ── State machine (tools-only → prompt escalation) ─────────────────────────

test('FC-3: a nudge arms the pin; the NEXT step appends one STABLE strong instruction; success clears it', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const scoped = await agentWithPressure(host, sessionFromExcerpt('fc-pin'), 900)
  try {
    // Step 1: nudge fires (sets pin in its after-next phase). The force listener
    // runs inner, before the pin exists → no instruction yet.
    const step1 = await preStep(host.root, scoped.agent)
    assert.deepEqual(forceInstructions(step1), [], 'nudge step itself carries no force instruction')

    // Step 2: the pin from step 1 is now visible → one instruction appended.
    const step2 = await preStep(host.root, scoped.agent)
    const instr2 = forceInstructions(step2)
    assert.equal(instr2.length, 1, 'pinned step appends exactly one force instruction')
    assert.match(instr2[0]!, /COMPRESSION STILL REQUIRED/, 'stable strong instruction text')

    // Step 3: still pinned → same STABLE instruction (cache-friendly constant).
    const step3 = await preStep(host.root, scoped.agent)
    const instr3 = forceInstructions(step3)
    assert.equal(instr3.length, 1)
    assert.equal(instr3[0], instr2[0], 'instruction text is identical across pinned steps')

    // Successful compress clears the pin → no more instructions.
    emitSummary(host.root, scoped.agent.session)
    const step4 = await preStep(host.root, scoped.agent)
    assert.deepEqual(forceInstructions(step4), [], 'successful compress stops the escalation')
    assert.deepEqual(await resolveToolNames(host, scoped.agent), ALL_TOOLS, 'tools never narrowed')
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-4: a failed/partial compress does NOT clear the pin (no compaction/summary)', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const session = sessionFromExcerpt('fc-fail')
  const scoped = await agentWithPressure(host, session, 900)
  try {
    await preStep(host.root, scoped.agent) // nudge → pin
    // Simulate a compress tool-result that returned `compress failed: …` with
    // NO compaction/summary following it.
    appendToolCall(session, 'compress', 'call-fail')
    appendToolResult(session, 'compress failed: Range contains no compressible messages', 'call-fail')
    host.root.emit('session/event' as never, session as never, {
      type: 'tool/result', time: Date.now(), seq: 2, data: { callId: 'call-fail' },
    } as never)

    // Still pinned → the next step keeps appending the stable instruction.
    const step = await preStep(host.root, scoped.agent)
    assert.equal(forceInstructions(step).length, 1, 'failed compress keeps the escalation active')
    // Crucially: no tool was taken away, so no "unknown tool" can occur.
    assert.deepEqual(await resolveToolNames(host, scoped.agent), ALL_TOOLS)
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
  const pinned = await agentWithPressure(host, session, 900)
  const fresh = await agentWithPressure(host, session, 100)
  try {
    await preStep(host.root, pinned.agent) // nudge → pin
    const step1 = await preStep(host.root, pinned.agent)
    assert.equal(forceInstructions(step1).length, 1, 'pinned before turn change')

    // Turn killed WITHOUT idle; a NEW turn starts with NO nudge (pressure 10%).
    startTurn(session, 2)
    const freshStep = await preStep(host.root, fresh.agent)
    assert.deepEqual(
      forceInstructions(freshStep),
      [],
      'a leftover pin must not leak an instruction into the next turn',
    )
    assert.deepEqual(await resolveToolNames(host, fresh.agent), ALL_TOOLS)
  } finally {
    await pinned.dispose()
    await fresh.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-6: a new turn that DOES nudge re-arms the pin (uniform switching logic)', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const session = sessionFromExcerpt('fc-renudge')
  const scoped = await agentWithPressure(host, session, 900)
  try {
    await preStep(host.root, scoped.agent) // turn 1 nudge → pin
    const t1 = await preStep(host.root, scoped.agent)
    assert.equal(forceInstructions(t1).length, 1)

    // New turn, still high pressure → nudge legitimately re-arms the pin.
    startTurn(session, 2)
    await preStep(host.root, scoped.agent) // turn 2 nudge
    const t2 = await preStep(host.root, scoped.agent)
    assert.equal(forceInstructions(t2).length, 1, 'new-turn nudge re-arms escalation')
    assert.deepEqual(await resolveToolNames(host, scoped.agent), ALL_TOOLS)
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
    assert.equal(reachedAdapter, true, 'the request must reach the adapter untouched')
    assert.deepEqual(
      envelope.tools.map((t) => t.name),
      ['compress', 'bash'],
      'llm/stream must leave the frozen envelope untouched',
    )
    assert.deepEqual(await resolveToolNames(host, scoped.agent), ALL_TOOLS)
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-8: escalation state is per-session — a sibling agent gets no instruction', async () => {
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const sessionA = sessionFromExcerpt('fc-scope-a')
  const sessionB = sessionFromExcerpt('fc-scope-b')
  const a = await agentWithPressure(host, sessionA, 900)
  const b = await agentWithPressure(host, sessionB, 100)
  try {
    await preStep(host.root, a.agent) // nudges → pin
    await preStep(host.root, b.agent) // quiet, no pin

    const aStep = await preStep(host.root, a.agent)
    const bStep = await preStep(host.root, b.agent)
    assert.equal(forceInstructions(aStep).length, 1, 'pinned agent gets the instruction')
    assert.deepEqual(forceInstructions(bStep), [], 'sibling agent must not inherit the pin')
    // No tools were narrowed on either agent.
    assert.deepEqual(await resolveToolNames(host, a.agent), ALL_TOOLS)
    assert.deepEqual(await resolveToolNames(host, b.agent), ALL_TOOLS)
  } finally {
    await a.dispose()
    await b.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})

test('FC-9: the engine\'s own injected rows declare a legal form tag (docs/form-spec.md)', async () => {
  // Producers owe the contract they ask of everyone else: every user row this
  // plugin injects must carry a `form` in the three-tag vocabulary, or a reader
  // that only understands the contract has to treat our channels as permanent
  // barriers. The nudge is `all` (recomputed every time it fires), the
  // force-compress instruction is `all` (re-appended on each enforced step).
  const host = await mountTools()
  const { fiber } = await mountEngine(host.root, { forceCompress: 'tools-only' })
  const scoped = await agentWithPressure(host, sessionFromExcerpt('fc-form-tags'), 900)
  try {
    const nudgeStep = await preStep(host.root, scoped.agent)
    // The force instruction only appears on the STEP AFTER the nudge (the
    // listener order is load-bearing), so both rows are checked at their source.
    const forcedStep = await preStep(host.root, scoped.agent)
    const ours = [...(nudgeStep.messages ?? []), ...(forcedStep.messages ?? [])].filter(
      (m) => String(m.source?.kind ?? '').startsWith('plugin:dsh-proactive-compaction')
        || String(m.source?.kind ?? '') === 'plugin:acp-nudge',
    )
    assert.ok(ours.length >= 2, 'the nudge and the force instruction must both be injected')
    for (const row of ours) {
      assert.ok(
        row.source?.form === 'all' || row.source?.form === 'latest' || row.source?.form === 'protected',
        `injected row ${String(row.source?.kind)} declares form "${String(row.source?.form)}", which is outside the contract`,
      )
    }
    const nudgeRow = ours.find((m) => m.source?.kind === 'plugin:acp-nudge')
    assert.equal(nudgeRow?.source?.form, 'all', 'acp-nudge frames are one-shot: every copy is disposable')
    const forceRow = ours.find((m) => m.source?.kind === 'plugin:dsh-proactive-compaction')
    assert.equal(forceRow?.source?.form, 'all', 'the force instruction is re-appended each step: every copy is disposable')
    const forceText = (forceRow?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('')
    assert.match(forceText, /COMPRESSION STILL REQUIRED/u, 'the force row must be the stable strong instruction')
  } finally {
    await scoped.dispose()
    await fiber.dispose()
    await host.dispose()
  }
})
