/**
 * The `source.form` declaration contract (docs/form-spec.md).
 *
 * What is under test — the ONE door by which a producer the engine has never
 * audited can make its injected rows foldable, without a name allowlist that
 * can never catch up with the world:
 *
 *  - `form: 'all'`    → classifier says 'real'; nothing is guarded, so the
 *                       newest frame folds too.
 *  - `form: 'latest'` → classifier says 'real'; the NEWEST frame of each
 *                       family is guarded (range table must not offer it, and
 *                       the compress entry point hard-rejects it), while older
 *                       frames of the same family stay compressible.
 *  - `form: 'protected'`, a missing form, or a value outside the three-tag
 *                       contract → 'instruction' (barrier), unchanged from
 *                       before this feature.
 *
 * Two invariants the tests pin because breaking either produces the engine's
 * worst state (offer a range, then refuse it):
 *  - `protectedSurfaceSeqs` (range-table geometry) and `guardedSurfaceSeqsOf`
 *    (compress hard-reject) must agree on every 'latest' family's newest row.
 *  - A `form` tag on an AUDITED host policy row (AGENTS.md, skill catalog) must
 *    NOT un-bar it: those guards exist to stop a re-injection loop, and a
 *    producer's declaration about its own channel is not a statement about the
 *    host's policy files.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createCore } from 'acp-kernel'
import {
  classifySurfaceEvent,
  forcedCompressPluginsOf,
  formFamilyKeyOf,
  formTagOf,
  isRealUserTurn,
  provenanceOfEvent,
  setForcedCompressPlugins,
} from '../src/messages.ts'
import { AcpStateStore } from '../src/state.ts'
import { makeTools, type ToolEnvironment } from '../src/tools.ts'
import {
  buildCompressibleSeqRanges,
  guardedSurfaceSeqsOf,
  newestFormLatestSeqsOf,
} from '../src/region.ts'
import { sessionEventsOf } from '../src/session-events.ts'
import {
  appendAssistant,
  appendToolCall,
  appendToolResult,
  appendTurn,
  appendUser,
  buildTextSession,
  longText,
  wholeSurfaceRangeView,
} from './helpers.ts'

/** A row shape a third-party plugin would produce after adopting the spec. */
function pluginRow(plugin: string, form: unknown, text: string) {
  return createUserMessage({
    content: [{ type: 'text' as const, text }],
    source: {
      kind: `plugin:${plugin}`,
      plugin,
      ...(form === undefined ? {} : { form }),
    } as never,
  })
}

/** Append one plugin row to a session's surface. */
function appendPluginRow(session: Session, plugin: string, form: unknown, text: string): void {
  session.append('user/message', pluginRow(plugin, form, text), { surfaceOp: 'append' })
}

/** The newest user/message EVENT (classifier input). */
function lastUserEvent(session: Session) {
  const events = sessionEventsOf(session)
  for (let seq = events.length - 1; seq >= 0; seq -= 1) {
    const event = events[seq]
    if (event?.type === 'user/message') return event
  }
  return undefined
}

/** Surface seqs whose source declares the given form. */
function rowsWithForm(session: Session, form: string): number[] {
  const events = sessionEventsOf(session)
  return session.surface.nodes.filter((seq) => {
    const event = events[seq]
    const source = (event?.data as { source?: { form?: unknown } })?.source
    return source?.form === form
  }) as number[]
}

// ─────────────────────────────────────────────────────────────────────────────
// formTagOf / formFamilyKeyOf — the tag reader itself
// ─────────────────────────────────────────────────────────────────────────────

test('form: three legal tags are recognized exactly', () => {
  assert.equal(formTagOf({ form: 'all' }), 'all')
  assert.equal(formTagOf({ form: 'latest' }), 'latest')
  assert.equal(formTagOf({ form: 'protected' }), 'protected')
})

test('form: anything else is undefined, which callers must treat as protected', () => {
  // A producer's private vocabulary — the real spellings in the wild today
  // include these, and none of them may be silently reinterpreted.
  for (const value of ['notice', 'snapshot', 'catalog', 'instructions', 'summary', 'ALL', 'Latest', '']) {
    assert.equal(formTagOf({ form: value }), undefined, `form "${value}" must not be recognized`)
  }
  assert.equal(formTagOf({}), undefined)
  assert.equal(formTagOf(undefined), undefined)
  // Non-string shapes must not throw or coerce.
  assert.equal(formTagOf({ form: 42 }), undefined)
  assert.equal(formTagOf({ form: { nested: 'all' } }), undefined)
})

test('formFamilyKeyOf: plugin name wins, else the direct kind', () => {
  assert.equal(formFamilyKeyOf({ kind: 'plugin:acme', plugin: 'acme' }), 'plugin:acme')
  // Legacy V3 wrapper shape resolves through sourcePluginOf.
  assert.equal(formFamilyKeyOf({ kind: 'plugin', plugin: 'acme' }), 'plugin:acme')
  assert.equal(formFamilyKeyOf({ kind: 'runtime-context' }), 'kind:runtime-context')
  // A `plugin` field is NOT a plugin attribution unless the kind says so:
  // sourcePluginOf only trusts `kind:'plugin'` or `kind:'plugin:<name>'`, so a
  // direct kind keeps its own namespace even with a stray plugin member.
  assert.equal(formFamilyKeyOf({ kind: 'runtime-context', plugin: 'acme' }), 'kind:runtime-context')
  assert.equal(formFamilyKeyOf({}), undefined)
})

// ─────────────────────────────────────────────────────────────────────────────
// Classifier — the declaration door
// ─────────────────────────────────────────────────────────────────────────────

test('form: an unknown plugin with form=all becomes foldable content', () => {
  const session = Session.create('form-all')
  appendTurn(session, 1)
  appendPluginRow(session, 'never-audited', 'all', 'reminder text')
  const event = lastUserEvent(session)
  assert.ok(event, 'fixture must contain a user/message row')
  assert.equal(classifySurfaceEvent(event), 'real')
})

test('form: an unknown plugin with form=latest also becomes foldable content', () => {
  const session = Session.create('form-latest')
  appendTurn(session, 1)
  appendPluginRow(session, 'never-audited', 'latest', 'status snapshot')
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(classifySurfaceEvent(event), 'real')
})

test('form: an unknown plugin without a form stays a barrier (unchanged behavior)', () => {
  const session = Session.create('form-none')
  appendTurn(session, 1)
  appendPluginRow(session, 'never-audited', undefined, 'policy-ish')
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(classifySurfaceEvent(event), 'instruction')
})

test('form: form=protected stays a barrier', () => {
  const session = Session.create('form-protected')
  appendTurn(session, 1)
  appendPluginRow(session, 'never-audited', 'protected', 'accumulated conclusions')
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(classifySurfaceEvent(event), 'instruction')
})

test('form: an unrecognized tag stays a barrier (never guessed into foldable)', () => {
  for (const tag of ['notice', 'snapshot', 'summary', 'bogus']) {
    const session = Session.create(`form-bogus-${tag}`)
    appendTurn(session, 1)
    appendPluginRow(session, 'never-audited', tag, 'text')
    const event = lastUserEvent(session)
    assert.ok(event)
    assert.equal(
      classifySurfaceEvent(event),
      'instruction',
      `form "${tag}" must not become foldable content by accident`,
    )
  }
})

test('form: a host policy row cannot be un-barred by a form tag', () => {
  // AGENTS.md / skill-catalog guards exist to stop the compress → re-inject
  // loop. A producer declaration about ITS OWN channel must never reach them.
  const session = Session.create('form-host-policy')
  appendTurn(session, 1)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'AGENTS content' }],
    source: { kind: 'agent-instructions', form: 'all' } as never,
  }), { surfaceOp: 'append' })
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(classifySurfaceEvent(event), 'instruction')
})

// ─────────────────────────────────────────────────────────────────────────────
// 'latest' family protection — the whole difference from 'all'
// ─────────────────────────────────────────────────────────────────────────────

test('latest: only the newest frame of each family is guarded', () => {
  const session = Session.create('form-latest-family')
  appendTurn(session, 1)
  appendPluginRow(session, 'acme', 'latest', 'snapshot v1')
  appendPluginRow(session, 'acme', 'latest', 'snapshot v2')
  appendPluginRow(session, 'acme', 'latest', 'snapshot v3')

  const guarded = guardedSurfaceSeqsOf(session)
  const latestRows = rowsWithForm(session, 'latest')
  assert.equal(latestRows.length, 3, 'fixture must expose three latest rows')

  const guardedLatest = latestRows.filter((seq) => guarded.has(seq as never))
  assert.equal(guardedLatest.length, 1, 'exactly one representative must survive')
  assert.equal(
    guardedLatest[0],
    Math.max(...latestRows),
    'the surviving frame must be the newest',
  )
})

test('latest: families are independent of each other', () => {
  const session = Session.create('form-latest-two-families')
  appendTurn(session, 1)
  appendPluginRow(session, 'acme', 'latest', 'acme v1')
  appendPluginRow(session, 'other', 'latest', 'other v1')
  appendPluginRow(session, 'acme', 'latest', 'acme v2')

  const newest = newestFormLatestSeqsOf(session)
  assert.equal(newest.size, 2, 'one survivor per family')
})

test('all: nothing is guarded, so even the newest frame folds', () => {
  const session = Session.create('form-all-guarded')
  appendTurn(session, 1)
  appendPluginRow(session, 'acme', 'all', 'reminder 1')
  appendPluginRow(session, 'acme', 'all', 'reminder 2')

  const guarded = guardedSurfaceSeqsOf(session)
  const allRows = rowsWithForm(session, 'all')
  assert.equal(allRows.length, 2)
  for (const seq of allRows) {
    assert.equal(guarded.has(seq as never), false, 'form:all rows must never be guarded')
  }
})

test('latest: range table never offers the surviving frame but does offer older ones', () => {
  // A surface long enough that an offered range EXISTS (preserveRecent: 1, so
  // the tail rule does not swallow the whole fixture — an empty range list
  // would make every loop below vacuous).
  const session = buildTextSession(12)
  appendPluginRow(session, 'acme', 'latest', longText('snapshot', 1))
  appendPluginRow(session, 'acme', 'latest', longText('snapshot', 2))
  const latestRows = rowsWithForm(session, 'latest')
  assert.equal(latestRows.length, 2, 'fixture must expose two latest rows')
  const older = Math.min(...latestRows)

  const newest = [...newestFormLatestSeqsOf(session)][0]
  assert.ok(newest !== undefined, 'the family must have a survivor')

  const ranges = buildCompressibleSeqRanges(session, wholeSurfaceRangeView(session), { preserveRecent: 1 })
  assert.ok(ranges.length > 0, 'fixture must yield at least one offered range (else the loop is vacuous)')
  const covers = (range: { start: number; end: number }, seq: number): boolean => seq >= range.start && seq <= range.end
  assert.equal(
    ranges.some((range) => covers(range, older)),
    true,
    'the OLDER latest frame must stay compressible — otherwise `latest` behaves like `protected`',
  )
  for (const range of ranges) {
    assert.equal(
      covers(range, newest),
      false,
      `range ${range.start}..${range.end} must not cover the surviving latest frame ${newest}`,
    )
  }
})

test('latest: the range table and the compress hard-reject agree on every survivor', () => {
  const session = buildTextSession(12)
  appendPluginRow(session, 'acme', 'latest', longText('snapshot', 1))
  appendPluginRow(session, 'acme', 'latest', longText('snapshot', 2))
  appendPluginRow(session, 'beta', 'latest', longText('state', 3))

  const newest = newestFormLatestSeqsOf(session)
  assert.equal(newest.size, 2)

  const guarded = guardedSurfaceSeqsOf(session)
  for (const seq of newest) {
    assert.ok(guarded.has(seq as never), `guardedSurfaceSeqsOf must guard survivor ${seq}`)
  }
  // And the geometry must exclude each survivor from every offered range —
  // otherwise the model is shown a range it will be refused for. The range list
  // is asserted NON-EMPTY first: an empty list would make this pass vacuously
  // even if the guard set were dropped entirely.
  const ranges = buildCompressibleSeqRanges(session, wholeSurfaceRangeView(session), { preserveRecent: 1 })
  assert.ok(ranges.length > 0, 'fixture must yield at least one offered range')
  for (const seq of newest) {
    for (const range of ranges) {
      assert.equal(
        seq >= range.start && seq <= range.end,
        false,
        `offered range ${range.start}..${range.end} covers hard-rejected survivor ${seq}`,
      )
    }
  }
})

test('latest: a family whose newest frame is not on the surface guards nothing stale', () => {
  // Defensive property of the guard set: it is built by scanning the SURFACE and
  // asking "is this seq the family's newest?", so an invisible survivor must not
  // be resurrected as a phantom guard (which would pin a seq the range builder
  // never sees). The range-table side of the same invariant is covered by the
  // two tests above, which assert against real offered geometry.
  const session = Session.create('form-latest-gone')
  appendTurn(session, 1)
  appendPluginRow(session, 'acme', 'latest', 'snapshot v1')

  const newest = newestFormLatestSeqsOf(session)
  assert.equal(newest.size, 1)
  const survivor = [...newest][0]!
  assert.ok(guardedSurfaceSeqsOf(session).has(survivor as never), 'precondition: visible survivor is guarded')

  // Shadow that row with a replacement node, the way compaction does, so the
  // frame disappears from the surface while staying in the log.
  session.append(
    'user/message',
    createUserMessage({
      content: [{ type: 'text', text: 'folded summary' }],
      source: { kind: 'runtime-context' } as never,
    }),
    {
      surfaceOp: { op: 'replace', startSeq: survivor as never, endSeq: survivor as never },
      sourceEventSeqs: [survivor as never],
    } as never,
  )
  assert.equal(session.surface.nodes.includes(survivor as never), false, 'precondition: survivor left the surface')
  // The LOG still has the frame, so the family scan still names it…
  assert.ok(newestFormLatestSeqsOf(session).has(survivor), 'the log-based scan still sees the survivor')
  // …but the guard applied to the (now empty) surface must NOT resurrect it.
  assert.equal(
    guardedSurfaceSeqsOf(session).has(survivor as never),
    false,
    'an invisible survivor must not be pinned into the guard set',
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// Operator whitelist — the settings-panel override of the whole contract
// ─────────────────────────────────────────────────────────────────────────────

test('whitelist: a checked plugin becomes foldable even without declaring a form', () => {
  const session = Session.create('whitelist-forced')
  appendTurn(session, 1)
  appendPluginRow(session, 'never-adopts-spec', undefined, 'noise')
  const event = lastUserEvent(session)
  assert.ok(event)
  // Before the operator checks it: conservative barrier.
  assert.equal(classifySurfaceEvent(event), 'instruction')

  setForcedCompressPlugins(['never-adopts-spec'])
  try {
    assert.equal(classifySurfaceEvent(event), 'real')
  } finally {
    setForcedCompressPlugins([])
  }
})

test('whitelist: it outranks a producer that declared protected', () => {
  const session = Session.create('whitelist-outranks')
  appendTurn(session, 1)
  appendPluginRow(session, 'stubborn', 'protected', 'accumulated knowledge')
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(classifySurfaceEvent(event), 'instruction')

  setForcedCompressPlugins(['stubborn'])
  try {
    assert.equal(classifySurfaceEvent(event), 'real')
  } finally {
    setForcedCompressPlugins([])
  }
})

test('whitelist: a checked plugin never wins user-turn protection', () => {
  // Otherwise the newest frame — the one the operator checked the box for —
  // would be pinned by the protected tail and stay uncompressible.
  const session = Session.create('whitelist-user-turn')
  appendTurn(session, 1)
  appendPluginRow(session, 'noisy', undefined, 'frame text')
  const event = lastUserEvent(session)
  assert.ok(event)

  setForcedCompressPlugins(['noisy'])
  try {
    assert.equal(isRealUserTurn(event), false)
  } finally {
    setForcedCompressPlugins([])
  }
})

test('whitelist: unchecking restores the conservative default immediately', () => {
  const session = Session.create('whitelist-restore')
  appendTurn(session, 1)
  appendPluginRow(session, 'noisy', undefined, 'frame text')
  const event = lastUserEvent(session)
  assert.ok(event)

  setForcedCompressPlugins(['noisy'])
  assert.equal(classifySurfaceEvent(event), 'real')
  setForcedCompressPlugins([])
  assert.equal(classifySurfaceEvent(event), 'instruction')
  assert.equal(forcedCompressPluginsOf().size, 0)
})

test('whitelist: garbage entries are ignored, never crash the classifier', () => {
  setForcedCompressPlugins(['ok', '', undefined as never, 42 as never])
  try {
    assert.deepEqual([...forcedCompressPluginsOf()], ['ok'])
  } finally {
    setForcedCompressPlugins([])
  }
})

test('whitelist: a DIRECT-kind channel matches by kind name (V4-renamed producers)', () => {
  // The V4 rename moved plugin channels into direct kinds with no plugin name
  // left to type, so the whitelist must match the kind too — otherwise the
  // settings tab's "every frame from this checked plugin" promise is false for
  // exactly the channels the migration produced.
  const session = Session.create('whitelist-direct-kind')
  appendTurn(session, 1)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'state snapshot' }],
    source: { kind: 'acme-snapshot' } as never,
  }), { surfaceOp: 'append' })
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(classifySurfaceEvent(event), 'instruction', 'unaudited direct kind starts as a barrier')

  setForcedCompressPlugins(['acme-snapshot'])
  try {
    assert.equal(classifySurfaceEvent(event), 'real', 'the operator check must un-bar it')
  } finally {
    setForcedCompressPlugins([])
  }
})

test('whitelist: host policy kinds can never be un-barred by name', () => {
  // Same asymmetry as the form door: a checked name is the operator speaking
  // about a producer's channel, never about the host's policy files. Honouring
  // it here would reopen the compress → re-inject loop.
  const session = Session.create('whitelist-host-policy')
  appendTurn(session, 1)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'AGENTS content' }],
    source: { kind: 'agent-instructions' } as never,
  }), { surfaceOp: 'append' })
  const event = lastUserEvent(session)
  assert.ok(event)

  setForcedCompressPlugins(['agent-instructions', 'skill-catalog', 'compact-basic'])
  try {
    assert.equal(classifySurfaceEvent(event), 'instruction', 'host policy rows stay barriers')
  } finally {
    setForcedCompressPlugins([])
  }
})

test('whitelist: kind "user" is never whitelistable (it is not a producer channel)', () => {
  // `kind: 'user'` is the human speaking. A hand-typed whitelist entry must not
  // be able to strip the protection window from every genuine user turn.
  const session = Session.create('whitelist-kind-user')
  appendTurn(session, 1)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'please do the thing' }],
    source: { kind: 'user' } as never,
  }), { surfaceOp: 'append' })
  const event = lastUserEvent(session)
  assert.ok(event)
  assert.equal(isRealUserTurn(event), true, 'precondition: a real user turn')

  setForcedCompressPlugins(['user'])
  try {
    assert.equal(isRealUserTurn(event), true, 'kind "user" must ignore the whitelist')
  } finally {
    setForcedCompressPlugins([])
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// Projection door — a form tag must reach `provenanceOfEvent`, not only
// `classifySurfaceEvent`. Regression (session 25ec75d3, 2026-12-12): the
// classifier called `form: 'all'` foldable and the range table offered the
// span, but the projection still tagged the same rows `user-turn`, so the
// kernel's verbatim gate refused exactly what the engine had offered
// ("Cannot compress user message(s) … they are the user's own words").
// Asserting the classifier alone (as the tests above did) cannot see this.
// ─────────────────────────────────────────────────────────────────────────────

function foldEnv(): ToolEnvironment {
  return {
    kernel: createCore(),
    store: new AcpStateStore(),
    modelContextLimit: 200000,
    userVerbatimKeep: 1,
    compressCallIdsToHide: new Set(),
    coreOverrides: { compress: { minCompressRange: 10 } },
  }
}

function fakeCompressExec(session: Session): ToolRunContext {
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

test('projection: form=all rows reach the kernel as foldable content', async () => {
  const session = Session.create('form-projection-fold')
  appendTurn(session, 1)
  appendUser(session, 'start the investigation') // seq 2 — real user, never folded
  appendToolCall(session, 'inspect a', 'c0') // seq 3
  appendToolResult(session, longText('r0', 1), 'c0') // seq 4
  // The producer-adopted shape; prose text (not material) so a projection that
  // ignores `form` would land on `user-turn` and be refused by the kernel.
  const frameText = '步骤轨迹提醒：请为这批工作补一条 subtodo 记录。'
  appendPluginRow(session, 'dsh-subtodo-trace', 'all', frameText) // seq 5
  appendToolCall(session, 'inspect b', 'c1') // seq 6
  appendToolResult(session, longText('r1', 2), 'c1') // seq 7
  appendAssistant(session, longText('a1', 3), 1, 2) // seq 8
  appendTurn(session, 2) // seq 9
  appendUser(session, 'continue') // seq 10
  appendAssistant(session, 'done', 2, 1) // seq 11

  const frameEvent = sessionEventsOf(session).find((event) => event.seq === 4)
  assert.ok(frameEvent && frameEvent.type === 'user/message')
  assert.equal(classifySurfaceEvent(frameEvent), 'real', 'precondition: classifier already foldable')
  assert.equal(provenanceOfEvent(frameEvent, frameText), 'host-content', 'form must reach provenance')

  const compress = makeTools(foldEnv()).find((definition) => definition.name === 'compress')
  assert.ok(compress, 'compress registered')
  const result = await compress.execute({
    content: [{ startSeq: 2, endSeq: 7, summary: 'Folded the two inspections. ' + 'z'.repeat(80) }],
  } as never, fakeCompressExec(session))
  const text = (result as { text: string }).text
  assert.match(text, /Compressed 1 block/, 'the offered span must land, not be refused')
  assert.doesNotMatch(text, /Cannot compress user message/, 'a form=all frame is not user-verbatim')
})
