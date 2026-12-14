/**
 * Host-state frame (`[ACP-STATE]`) — injection, guarding, and the summary gate.
 *
 * The feature's whole value rests on three properties that are easy to break
 * independently, so each gets its own group:
 *  1. INJECTION is a tail append, never a rewrite, and a null body must leave
 *     the pre-step decision untouched (an empty `messages` array on step 0 makes
 *     dsh-agent-loop END the turn silently);
 *  2. GUARDING is exactly one row — the newest frame of the OPEN turn — and the
 *     compress hard-reject set and the range-table geometry must agree, or the
 *     model is shown a range it is then refused;
 *  3. the SUMMARY GATE fires before the kernel is asked, so a refusal cannot
 *     leave a block created in the kernel with no durable transaction behind it.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCore, type CompressionCore } from 'acp-kernel'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { AcpStateStore } from '../src/state.ts'
import { AcpCompactionEngine } from '../src/index.ts'
import { makeTools, summaryCoversAmbientFrame, type ToolEnvironment } from '../src/tools.ts'
import { ambientGuardSeqOf, buildCompressibleSeqRanges, guardedSurfaceSeqsOf, findOpenTurn } from '../src/region.ts'
import { DEFAULT_PROMPTS } from '../src/prompts.ts'
import { AMBIENT_FRAME_PREFIX, ambientTurnOfText, isAmbientRow } from '../src/messages.ts'
import { ambientBodyOf, ambientIdentityOf, composeAmbientFrame, renderAmbientBody, type AmbientJobView } from '../src/ambient.ts'
import { appendTurn, appendUser, appendAssistant, appendToolCall, appendToolResult, buildTextSession, longText, wholeSurfaceRangeView } from './helpers.ts'

// ── fixtures ────────────────────────────────────────────────────────────────

/** Append one frame row exactly as the pre-step listener does. */
function appendFrame(session: Session, turn: number, body: string): number {
  return appendAmbientRow(session, composeAmbientFrame(turn, body))
}

/** Append an already-composed frame TEXT (marker line included), as the host does. */
function appendAmbientRow(session: Session, text: string): number {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-proactive-compaction' },
  }), { surfaceOp: 'append' })
  const nodes = session.surface.nodes
  return nodes[nodes.length - 1]!
}

function endTurn(session: Session, turn: number): void {
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function job(overrides: Partial<AmbientJobView> & { id: string }): AmbientJobView {
  return {
    kind: 'bash',
    label: 'pnpm build',
    status: 'running',
    startedAt: 1_000_000,
    ...overrides,
  }
}

function makeEnv(limit = 128000): ToolEnvironment {
  return {
    kernel: createCore({}) as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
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
    callId: 'call-acp',
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext
}

function toolOf(env: ToolEnvironment, name: string) {
  const tool = makeTools(env).find((definition) => definition.name === name)
  assert.ok(tool, `tool ${name} registered`)
  return tool
}

/** Push the tested span out of the kernel's recent-5 protection. */
function padTail(session: Session): void {
  appendTurn(session, 2)
  appendUser(session, longText('pad-q1', 90))
  appendAssistant(session, longText('pad-a1', 91), 2, 1)
  appendTurn(session, 3)
  appendUser(session, longText('pad-q2', 92))
  appendAssistant(session, longText('pad-a2', 93), 3, 1)
}

/**
 * A compressible session: user turn, a long tool-call/tool-result round, then a
 * closing assistant message and a fresh user turn.
 *
 * Built this way because the kernel keeps EVERY `user-turn`-provenance message
 * verbatim with no window (`collectUserVerbatimIds` in acp-kernel/src/prune.ts),
 * so a span of alternating user/assistant text can never be compressed at all —
 * the gate under test would then never be reached. Tool rounds are `assistant`/
 * `tool` role and fold freely, which is exactly the shape real compression
 * targets. The trailing user turn exists because the newest real user turn is
 * hard-guarded (issue #196), so the tested span must end before it.
 */
function buildToolSession(): Session {
  const session = Session.create('ambient-tools')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  for (let index = 0; index < 6; index += 1) {
    appendToolCall(session, longText(`step-${index}`, index), `call_${index}`)
    appendToolResult(session, longText(`out-${index}`, index), `call_${index}`)
  }
  appendAssistant(session, longText('done', 0), 1, 8)
  appendUser(session, longText('followup', 99))
  return session
}

// ── 1. injection shape ──────────────────────────────────────────────────────

test('ambient 1: the engine owns the marker and stamps the open turn', () => {
  const text = composeAmbientFrame(7, 'running build-1 "pnpm build" 4m')
  assert.ok(text.startsWith(AMBIENT_FRAME_PREFIX), 'the marker leads the row')
  assert.equal(ambientTurnOfText(text), 7, 'the turn ordinal is readable back out')
  assert.equal(ambientTurnOfText('no marker here'), null, 'a row without the marker has no turn')
  assert.equal(ambientTurnOfText(`${AMBIENT_FRAME_PREFIX} body only`), null, 'a marker without turn= yields null rather than guessing')
})

test('ambient 2: only engine-authored rows carrying the marker are frames', () => {
  const session = Session.create('classify')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const frameSeq = appendFrame(session, 1, 'running build-1')
  // Same plugin name, DIFFERENT purpose: a compress-pair replacement stub.
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'compress-pair stub' }],
    source: { kind: 'plugin:dsh-proactive-compaction' },
  }), { surfaceOp: 'append' })
  const stubSeq = session.surface.nodes[session.surface.nodes.length - 1]!

  const frame = session.eventAt(frameSeq)!
  const stub = session.eventAt(stubSeq)!
  assert.equal(isAmbientRow(frame), true, 'a marked row from our plugin is a frame')
  assert.equal(isAmbientRow(stub), false, 'an unmarked row from the same plugin is NOT a frame (it must keep folding)')
  const user = session.eventAt(session.surface.nodes[0]!)!
  assert.equal(isAmbientRow(user), false, 'a real user row is never a frame')
})

test('ambient 3: an empty ledger still reports, and says absence is DSH-side only', () => {
  const body = renderAmbientBody([], { maxChars: 600 })
  assert.ok(body !== null, 'an empty ledger still produces a body — "nothing recorded" is information')
  assert.match(body!, /DSH/, 'the body names the scope of the absence')
  assert.match(body!, /restart/, 'and says a restart is what erases rows')
  assert.match(body!, /output file/, 'pointing at the artifact the model must check before re-running')
})

test('ambient 4: truncation is marked and never eats the marker line', () => {
  const jobs = Array.from({ length: 12 }, (_, index) => job({ id: `job-${index}`, startedAt: 1_000_000 + index }))
  const body = renderAmbientBody(jobs, { maxChars: 120, now: 1_000_000 })!
  assert.ok(body.length <= 120, `body respects the cap (got ${body.length})`)
  assert.match(body, /…\(truncated\)$/, 'the cut is visible, never silent')
  const text = composeAmbientFrame(3, body)
  assert.ok(text.startsWith(AMBIENT_FRAME_PREFIX), 'the marker survives truncation — identity before content')
  assert.equal(ambientTurnOfText(text), 3)
})

test('ambient 5: running jobs lead, settled ones follow newest-first', () => {
  const jobs = [
    job({ id: 'done-old', status: 'completed', finishedAt: 1_000_100 }),
    job({ id: 'live', status: 'running' }),
    job({ id: 'done-new', status: 'completed', finishedAt: 1_000_900 }),
  ]
  const body = renderAmbientBody(jobs, { maxChars: 600, now: 2_000_000 })!
  const lines = body.split('\n')
  assert.match(lines[0]!, /^running live/, 'a running job is the actionable one and leads')
  assert.match(lines[1]!, /done-new/, 'settled jobs are newest-first')
  assert.match(lines[2]!, /done-old/)
})

test('ambient 6: a job that exited with a code is reported as exited(code), not just "completed"', () => {
  const body = renderAmbientBody([job({ id: 'b1', status: 'failed', detail: 'exit code: 3' })], {
    maxChars: 600,
    now: 1_000_000,
  })!
  assert.match(body, /exited\(3\)/, 'the exit code is carried through — a silent "failed" invites a blind re-run')
})

// ── 2. guarding: exactly the newest frame of the open turn ──────────────────

test('ambient 7: three frames in one turn — only the newest is guarded', () => {
  const session = Session.create('guard-open')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const first = appendFrame(session, 1, 'running job-a')
  const second = appendFrame(session, 1, 'running job-a\nrunning job-b')
  const third = appendFrame(session, 1, 'running job-a\nrunning job-b\nrunning job-c')

  const guarded = guardedSurfaceSeqsOf(session)
  assert.equal(ambientGuardSeqOf(session), third, 'the newest frame is the live one')
  assert.ok(guarded.has(third), 'and it is in the hard-reject set')
  assert.ok(!guarded.has(first), 'superseded frames are compressible — their content is gone from live state')
  assert.ok(!guarded.has(second), 'same for the middle one')
})

test('ambient 8: after turn/end nothing is guarded, and the old frame is compressible', () => {
  const session = Session.create('guard-closed')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const frame = appendFrame(session, 1, 'running job-a')
  assert.ok(guardedSurfaceSeqsOf(session).has(frame), 'guarded while the turn is open')

  endTurn(session, 1)
  assert.equal(findOpenTurn(session.snapshotEvents()), null, 'the log ends between turns')
  assert.equal(ambientGuardSeqOf(session), null, 'nothing to guard outside a turn')
  assert.ok(!guardedSurfaceSeqsOf(session).has(frame), 'the frame is now ordinary metadata and folds')
})

test('ambient 9: a frame from an EARLIER turn is never guarded, even if the log still shows it open', () => {
  const session = Session.create('guard-stale')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))
  const stale = appendFrame(session, 1, 'running job-a')
  // Turn 2 starts but never ends (crash / hard kill): findOpenTurn reports 2.
  appendTurn(session, 2)
  appendUser(session, longText('q2', 1))

  assert.equal(findOpenTurn(session.snapshotEvents()), 2, 'the stale open turn is what the log says')
  assert.equal(ambientGuardSeqOf(session), null, 'but the turn-1 frame does not belong to it — the embedded ordinal wins')
  assert.ok(!guardedSurfaceSeqsOf(session).has(stale))
})

test('ambient 10: hard-reject set and range-table geometry agree on the frame', () => {
  const session = buildTextSession(12)
  padTail(session)
  // Stamped with the turn that is actually open AFTER padTail: the guard is
  // turn-scoped by design, so a frame from an earlier turn is correctly NOT
  // guarded and would make this assertion vacuous.
  const frame = appendFrame(session, 3, 'running job-a')

  const guarded = guardedSurfaceSeqsOf(session)
  assert.ok(guarded.has(frame), 'the frame is guarded')

  const view = wholeSurfaceRangeView(session)
  const ranges = buildCompressibleSeqRanges(session, view, { preserveRecent: 0 })
  const covering = ranges.filter((range) => range.start <= frame && frame <= range.end)
  // preserveRecent: 0 removes the tail protection so the ONLY thing that can
  // keep the frame out of a range is the guard set itself.
  assert.deepEqual(covering, [], 'no offered range covers the guarded frame — the model is never shown a range it would be refused')
})

test('ambient 11: dedup keys on the frame IDENTITY — turn stamp in, elapsed seconds out', () => {
  const body = 'running job-a 4m'
  const sameTurnA = composeAmbientFrame(1, body)
  const sameTurnB = composeAmbientFrame(1, body)
  assert.equal(sameTurnA, sameTurnB, 'within one turn an identical body is an identical row — the second is skipped')

  const nextTurn = composeAmbientFrame(2, body)
  assert.notEqual(
    sameTurnA,
    nextTurn,
    'across turns the row MUST differ: reusing turn=1 would leave the frame stamped with a turn that is no longer open, and ambientGuardSeqOf would guard nothing',
  )
  const changed = composeAmbientFrame(1, 'running job-b 4m')
  assert.notEqual(
    ambientIdentityOf(sameTurnA),
    ambientIdentityOf(changed),
    'a changed STATUS/progress/id/label is new information and must inject',
  )
})

test('ambient 11b: elapsed seconds alone do NOT re-inject — the per-step cache break is gone', () => {
  // The regression this pins: `elapsedOf` is a wall clock reading, so the raw
  // text of a frame describing one unchanged live job differs on every step.
  // Under whole-text dedup it re-injected once per step; each row is a fresh
  // tail message that invalidates the prompt-prefix cache for zero new
  // information (measured: 8 frames in a 16-step turn, one per step, all
  // describing the same already-exited job).
  const a = composeAmbientFrame(7, 'running bash-d6f1e3aa "pnpm build" 0s')
  const b = composeAmbientFrame(7, 'running bash-d6f1e3aa "pnpm build" 6s')
  const c = composeAmbientFrame(7, 'running bash-d6f1e3aa "pnpm build" 51s')
  const minutes = composeAmbientFrame(7, 'running bash-d6f1e3aa "pnpm build" 12m')
  assert.notEqual(a, b, 'the rendered rows genuinely differ (this is what defeated whole-text dedup)')
  assert.equal(ambientIdentityOf(a), ambientIdentityOf(b), 'but they are the SAME frame: only the clock moved')
  assert.equal(ambientIdentityOf(a), ambientIdentityOf(c), 'seconds keep ticking without re-injecting')
  assert.equal(ambientIdentityOf(a), ambientIdentityOf(minutes), 'the s → m unit change is still the same frame')

  // A settled job: the elapsed field keeps ticking after exit, same rule.
  const exitedA = composeAmbientFrame(7, 'exited(0) bash-abc "pytest" 0s')
  const exitedB = composeAmbientFrame(7, 'exited(0) bash-abc "pytest" 23s')
  assert.equal(ambientIdentityOf(exitedA), ambientIdentityOf(exitedB), 'an exited job does not re-inject on elapsed')

  // Everything actionable survives the strip.
  assert.notEqual(
    ambientIdentityOf('exited(0) bash-abc "pytest" 5s'),
    ambientIdentityOf('exited(3) bash-abc "pytest" 5s'),
    'a changed EXIT CODE is new information',
  )
  assert.notEqual(
    ambientIdentityOf('running bash-abc "pytest" 5s'),
    ambientIdentityOf('exited(0) bash-abc "pytest" 5s'),
    'a status transition is new information',
  )
  assert.notEqual(
    ambientIdentityOf('running bash-abc "pytest" 5s progress 3/10'),
    ambientIdentityOf('running bash-abc "pytest" 5s progress 7/10'),
    'progress is new information',
  )
  assert.notEqual(
    ambientIdentityOf('running bash-abc "build" 5s\nrunning bash-def "test" 5s'),
    ambientIdentityOf('running bash-def "test" 5s'),
    'a job joining/leaving the ledger is new information',
  )
  // Across turns the stamp still forces a re-inject (guard set correctness).
  assert.notEqual(
    ambientIdentityOf(composeAmbientFrame(7, 'running bash-abc "x" 5s')),
    ambientIdentityOf(composeAmbientFrame(8, 'running bash-abc "x" 5s')),
    'the turn stamp is part of the identity, so a new turn re-injects',
  )
})

test('ambient 11c: a label that merely CONTAINS an elapsed-looking token is never stripped', () => {
  // Labels are JSON.stringify-quoted, so a `5m` inside one is followed by `"`,
  // not by whitespace/end — the field regex must not eat it.
  const withLabel = 'exited(0) bash-abc "pnpm build 5m" 3s'
  assert.equal(
    ambientIdentityOf(withLabel),
    'exited(0) bash-abc "pnpm build 5m" ',
    'only the standalone trailing elapsed field is removed; the label keeps its text',
  )
})

// ── 3. the summary gate ─────────────────────────────────────────────────────

test('ambient 12: the summary gate recognises the marker only', () => {
  assert.equal(summaryCoversAmbientFrame(`state: ${AMBIENT_FRAME_PREFIX} turn=1\nrunning job-a`), true)
  assert.equal(summaryCoversAmbientFrame('a summary about background jobs'), false, 'discussing jobs is not copying a frame')
})

test('ambient 13: a summary carrying the marker is refused BEFORE the kernel, so no block lands', async () => {
  const env = makeEnv()
  const session = buildToolSession()
  const compress = toolOf(env, 'compress')
  const nodes = session.surface.nodes
  const startSeq = nodes[2]!
  const endSeq = nodes[5]!
  const blocksBefore = env.store.stateFor(session).blocks.length
  const surfaceBefore = nodes.length

  const result = await compress.execute({
    content: [{
      startSeq,
      endSeq,
      summary: `The jobs were: ${AMBIENT_FRAME_PREFIX} turn=1\nrunning build-1 "pnpm build" 4m`,
    }],
  } as never, fakeExec(session)) as { text: string }

  assert.match(result.text, /\[ACP-STATE\]/, 'the refusal names the marker so the model can fix the summary')
  assert.match(result.text, /rejected/, 'and is a rejection, not a silent no-op')
  assert.equal(
    env.store.stateFor(session).blocks.length,
    blocksBefore,
    'the kernel never saw the range — no block can exist without a durable transaction behind it',
  )
  assert.equal(session.surface.nodes.length, surfaceBefore, 'and the surface is untouched — nothing was shadowed')
})

test('ambient 14: a clean summary over the same span still lands (the gate is not a blanket refusal)', async () => {
  const env = makeEnv()
  const session = buildToolSession()
  const compress = toolOf(env, 'compress')
  const nodes = session.surface.nodes

  const result = await compress.execute({
    content: [{ startSeq: nodes[2]!, endSeq: nodes[5]!, summary: longText('clean summary', 7) }],
  } as never, fakeExec(session)) as { text: string }

  assert.match(result.text, /Compressed 1 block/, `the same span lands when the summary is clean (got: ${result.text.slice(0, 160)})`)
  assert.ok(env.store.stateFor(session).blocks.length > 0, 'a block exists in the kernel state')
})

// ── 4. the engine wiring (assertion ⑦ from the review: a null provider must
//      never hand back an empty message list, which would END the turn) ──────

/** Mount a real engine on a bare Context and run one pre-step waterfall. */
async function runPreStep(
  config: Record<string, unknown>,
  session: Session,
  defaultMessages: readonly unknown[],
): Promise<{ kind: string; messages: readonly { content?: unknown }[] }> {
  const root = new Context()
  const engine = new AcpCompactionEngine(root, config as never)
  const agent = { id: session.id, session, options: { provider: 'p', model: 'm' }, ctx: root } as unknown as Agent
  const decision = await root.waterfall(
    'agent/pre-step' as never,
    { agent } as never,
    async () => ({ kind: 'enter', messages: defaultMessages }) as never,
  )
  await root.dispose?.()
  void engine
  return decision as { kind: string; messages: readonly { content?: unknown }[] }
}

function textOfMessage(message: { content?: unknown }): string {
  const content = message.content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block as { text?: string }).text ?? '').join('')
}

test('ambient 15: a null provider returns the decision untouched — never an empty message list', async () => {
  const session = buildTextSession(4)
  // The default handler returns NO messages (the worst case: step 0 with an
  // empty claim). Returning a rebuilt `[]` here would make dsh-agent-loop end the
  // turn silently (`phase.step === 0 && decision.messages.length === 0`).
  const decision = await runPreStep(
    { autoNudge: false, autoTools: false, autoCommand: false, ambientProvider: () => null },
    session,
    [],
  )
  assert.equal(decision.kind, 'enter')
  assert.deepEqual(decision.messages, [], 'the decision passes through byte-identically — no message was added or removed')
})

test('ambient 16: a provider body is appended as ONE tail row carrying the marker', async () => {
  const session = buildTextSession(4)
  const decision = await runPreStep(
    {
      autoNudge: false,
      autoTools: false,
      autoCommand: false,
      ambientProvider: () => 'running job-1 "pnpm build" 4m',
    },
    session,
    [],
  )
  assert.equal(decision.messages.length, 1, 'exactly one row is appended')
  const text = textOfMessage(decision.messages[0]!)
  assert.ok(text.startsWith(AMBIENT_FRAME_PREFIX), 'and it is identifiable as a frame')
})

test('ambient 19: the frame is stamped with the session\'s REAL open turn, never the ?? 0 fallback', async () => {
  // Regression: the stamp used to be `findOpenTurn(surfaceEventsOf(session))`.
  // `turn/start` / `turn/end` are not message events, so they never join the
  // host's surface (SURFACE_EVENT_TYPES) and that call could only return null →
  // `?? 0` → EVERY frame said `turn=0`. ambient 16 above passed straight
  // through the bug because it only asserts the marker prefix, so this test
  // pins the ordinal itself on a session whose open turn is NOT the first one.
  const session = buildTextSession(4)
  endTurn(session, 1)
  appendTurn(session, 2)
  appendUser(session, longText('msg', 9))
  assert.equal(findOpenTurn(session.snapshotEvents()), 2, 'fixture premise: turn 2 is the open turn')

  const decision = await runPreStep(
    {
      autoNudge: false,
      autoTools: false,
      autoCommand: false,
      ambientProvider: () => 'running job-1 "pnpm build" 4m',
    },
    session,
    [],
  )
  assert.equal(decision.messages.length, 1, 'one frame row')
  const frameText = textOfMessage(decision.messages[0]!)
  assert.equal(
    ambientTurnOfText(frameText),
    2,
    'the stamp is the open turn — 0 here means the frame lost its turn number',
  )

  // The stamp is not cosmetic: `ambientGuardSeqOf` matches the embedded ordinal
  // against the log's open turn, so the old `turn=0` made it return null and
  // left the frame compressible — the row that tells the model "a job is still
  // running" could be folded into a summary and freeze there as "no jobs".
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: frameText }],
    source: { kind: 'plugin:dsh-proactive-compaction' },
  }), { surfaceOp: 'append' })
  const nodes = session.surface.nodes
  const frameSeq = nodes[nodes.length - 1]!
  assert.equal(ambientGuardSeqOf(session), frameSeq, 'and the frame is the guarded row — the protection the old stamp silently lost')
})

test('ambient 20: a live job does NOT re-inject on every step — the measured cache break, end to end', async () => {
  // The regression this pins, in the shape it was measured in: ONE unchanged
  // running job, several consecutive steps of the SAME turn, each rebuild
  // reading a LATER wall clock. Under whole-text dedup every step injected a
  // fresh frame (real session: 8 frames across a 16-step turn, one per step,
  // all describing the same already-exited bash job), and every injected row is
  // a new tail message that invalidates the prompt-prefix cache for zero new
  // information.
  const session = buildTextSession(4)
  const config = {
    autoNudge: false,
    autoTools: false,
    autoCommand: false,
    // The provider re-renders on every call, exactly like the real job ledger:
    // same job, same status, a clock that keeps moving.
    ambientProvider: () => `running bash-d6f1e3aa "pnpm build" ${elapsedCalls++}s`,
  }
  let elapsedCalls = 0

  // Step 1: nothing on the surface yet — the frame lands.
  const first = await runPreStep(config, session, [])
  assert.equal(first.messages.length, 1, 'the first frame of the turn is injected')
  const firstText = textOfMessage(first.messages[0]!)
  appendAmbientRow(session, firstText)

  // Step 2 with a DIFFERENT rendered elapsed: same job, so no re-injection.
  const second = await runPreStep(config, session, [])
  assert.deepEqual(
    second.messages,
    [],
    'a later step whose only difference is the elapsed clock must not inject — this is the per-step cache break',
  )

  // Step 3, further along: still the same frame.
  const third = await runPreStep(config, session, [])
  assert.deepEqual(third.messages, [], 'the clock keeps moving; the frame does not re-inject')

  // A REAL change still injects: the job finishes.
  const settled = await runPreStep(
    { ...config, ambientProvider: () => 'exited(0) bash-d6f1e3aa "pnpm build" 41s' },
    session,
    [],
  )
  assert.equal(settled.messages.length, 1, 'a status transition IS new information and re-injects')
  appendAmbientRow(session, textOfMessage(settled.messages[0]!))

  // And a new turn re-injects even with an identical body, because the stamp
  // is part of the identity (the guard set reads it).
  endTurn(session, 1)
  appendTurn(session, 2)
  appendUser(session, longText('next question', 5))
  const nextTurn = await runPreStep(
    { ...config, ambientProvider: () => 'exited(0) bash-d6f1e3aa "pnpm build" 41s' },
    session,
    [],
  )
  assert.equal(nextTurn.messages.length, 1, 'a new turn re-injects — the turn stamp is load-bearing for the guard set')
  assert.equal(ambientTurnOfText(textOfMessage(nextTurn.messages[0]!)), 2, 'and it carries the NEW turn ordinal')
})

test('ambient 17: ambient.enabled false disables injection entirely', async () => {
  const session = buildTextSession(4)
  const decision = await runPreStep(
    {
      autoNudge: false,
      autoTools: false,
      autoCommand: false,
      ambient: { enabled: false },
      ambientProvider: () => 'running job-1',
    },
    session,
    [],
  )
  assert.deepEqual(decision.messages, [], 'a disabled feature must not inject even when a provider exists')
})

test('ambient 18: a throwing provider is skipped, never fatal', async () => {
  const session = buildTextSession(4)
  const decision = await runPreStep(
    {
      autoNudge: false,
      autoTools: false,
      autoCommand: false,
      ambientProvider: () => {
        throw new Error('host ledger exploded')
      },
    },
    session,
    [],
  )
  assert.equal(decision.kind, 'enter', 'the step still runs')
  assert.deepEqual(decision.messages, [], 'and carries no frame — the failure costs the frame, not the turn')
})

// ── 4. range-table contract (建议 1 + 建议 2) ───────────────────────────────

/** The surface seq of the node an append just landed (append helpers return void). */
function lastSurfaceSeq(session: Session): number {
  const nodes = session.surface.nodes
  return nodes[nodes.length - 1]!
}

/** Append a real user turn and return its surface seq. */
function appendUserRow(session: Session, text: string): number {
  appendUser(session, text)
  return lastSurfaceSeq(session)
}

/** Append a user row with an arbitrary source payload and return its surface seq. */
function appendSourceRow(session: Session, source: Record<string, unknown>, text: string): number {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source,
  }), { surfaceOp: 'append' })
  return lastSurfaceSeq(session)
}

test('ambient 21: stale [ACP-STATE] frames are never offered as compressible (建议 2)', () => {
  // A frame from an OLD turn is NOT the guarded one (ambientGuardSeqOf returns
  // null once the turn closes), but it is still a per-turn rebuilt host frame:
  // compressing it reclaims nothing durable and a summary that embeds it is
  // hard-rejected. It must be a barrier in the offered range table.
  const session = buildTextSession(12)
  const staleFrame = appendFrame(session, 1, 'running old job')
  padTail(session) // opens turns 2 and 3; turn 1's frame is now stale
  assert.equal(findOpenTurn(session.snapshotEvents()), 3)
  assert.equal(
    ambientGuardSeqOf(session) === staleFrame,
    false,
    'the stale frame is not the guarded one — the old guard-only design offered it',
  )

  const view = wholeSurfaceRangeView(session)
  const ranges = buildCompressibleSeqRanges(session, view, { preserveRecent: 0 })
  const covering = ranges.filter((r) => r.start <= staleFrame && staleFrame <= r.end)
  assert.deepEqual(covering, [], 'no offered range covers the stale host frame')
})

test('ambient 22: range rows carry source identity so host/plugin/model rows are not mistaken for user text (建议 1 + D audit)', () => {
  // Three channels share role=user/assistant but mean different things, and the
  // range table must label them apart so the model can weigh "does folding this
  // cost me fidelity?":
  //  - a real user turn is now a BARRIER (every user row is — the kernel folds
  //    none of them), so it must not be offered at all;
  //  - the NEWEST runtime-context snapshot is the row its producer re-emits, so
  //    it is guarded too (B audit) — its SUPERSEDED older copy is the row that
  //    still appears, labelled `runtime-meta`;
  //  - a plugin-declared foldable frame (`form: 'all'`) is machine output, so it
  //    is labelled `plugin`, not `runtime-meta` (D audit: subtodo reminders and
  //    nudge echoes used to claim the host rebuilds them every turn);
  //  - assistant prose is model output, labelled `assistant` (it used to fall
  //    through provenanceOfEvent's "not projected as user" branch into `user`).
  const session = Session.create('source-label')
  appendTurn(session, 1)
  const realUser = appendUserRow(session, longText('real-user-question', 120))
  appendAssistant(session, longText('answer-0', 120), 1, 1)
  const oldSnapshot = appendSourceRow(session, { kind: 'runtime-context' }, longText('old-snapshot', 121))
  appendAssistant(session, longText('answer-1', 121), 1, 2)
  const pluginRow = appendSourceRow(session, { kind: 'plugin:dsh-subtodo-trace', plugin: 'dsh-subtodo-trace', form: 'all' }, longText('subtodo', 122))
  appendAssistant(session, longText('answer-2', 122), 1, 3)
  const newestSnapshot = appendSourceRow(session, { kind: 'runtime-context' }, longText('newest-snapshot', 123))
  for (let i = 3; i < 8; i += 1) {
    appendAssistant(session, longText(`answer-${i}`, 123 + i), 1, i + 1)
  }

  const ranges = buildCompressibleSeqRanges(session, wholeSurfaceRangeView(session), { preserveRecent: 0 })
  const labels = ranges.map((r) => r.source).filter((s): s is string => typeof s === 'string')
  const covers = (seq: number): boolean => ranges.some((r) => r.start <= seq && seq <= r.end)
  assert.ok(!covers(realUser), 'a real user turn is never offered (barrier)')
  assert.ok(!covers(newestSnapshot), 'the newest snapshot row is the one the host re-emits, so it is guarded')
  assert.ok(covers(oldSnapshot), 'a superseded snapshot copy is still offered')
  assert.ok(covers(pluginRow), 'a form:"all" plugin frame folds like ordinary content')
  assert.ok(labels.some((l) => l.includes('runtime-meta')), `the superseded runtime-context row is labeled runtime-meta: ${labels}`)
  assert.ok(labels.some((l) => l.includes('plugin')), `a plugin-declared frame is labeled plugin: ${labels}`)
  assert.ok(labels.some((l) => l.includes('assistant')), `assistant prose is labeled assistant: ${labels}`)
  assert.ok(!labels.some((l) => l.includes('user')), `no row claims to be the user's words: ${labels}`)

  // And the default template renders the {source} placeholder by contract.
  assert.match(DEFAULT_PROMPTS.rangeTable.line, /\{source\}/, 'the default range line carries {source}')
})

