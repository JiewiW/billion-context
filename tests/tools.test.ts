import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCore, indexToRef, type CompressionCore } from 'acp-kernel'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { AcpStateStore } from '../src/state.ts'
import { edgeRefForSeq, makeTools, mnRefIndex, normalizeBlockBoundaryPair, type ToolEnvironment } from '../src/tools.ts'
import { blockRegistry, rebuildBlockLedger, sliceDecompressPage, DEFAULT_DECOMPRESS_PAGE, DEFAULT_DECOMPRESS_PAGE_CHARS } from '../src/region.ts'
import { rangeTable } from '../src/nudge.ts'
import { SUMMARY_FRAME_PREFIX } from '../src/messages.ts'
import { appendTurn, appendToolResult, appendEmptyToolResult, appendToolCall, appendMultiToolCall, appendUser, appendAssistant, buildTextSession, buildShortTextSession, longText, wholeSurfaceRangeView } from './helpers.ts'

function makeEnv(limit = 128000): ToolEnvironment {
  return {
    kernel: createCore({}) as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
    // 逃生阀 = 1：只保护「最近 1 条 user」。这正是本套用例写作时的既成语义
    // （宿主 PR#196 只硬拒覆盖**最新** user 轮的范围，旧 user 轮可压）。
    // 不显式给值会落到内核默认 0（方案 A = 全部 user 受保护），而
    // buildTextSession 造的会话只有个位数 user 轮，跨度必然被整段拒绝。
    userVerbatimKeep: 1,
    compressCallIdsToHide: new Set(),
  }
}

// 内核除 userVerbatimKeep 之外还保「最近 5 条消息」。buildTextSession(12) 只有 12 条
// 消息，seq 7..9 这类尾段跨度会整段落在那个保护区里而被内核拒（与本套用例要验的
// 多范围/批量语义无关），尾部补两轮占位对话即可把被测跨度挤出保护区。
// 注意：surface seq 会顺延到补的轮次上，相关计数断言已同步。
function padTail(session: Session): void {
  appendTurn(session, 2)
  appendUser(session, longText('pad-q1', 90))
  appendAssistant(session, longText('pad-a1', 91), 2, 1)
  appendTurn(session, 3)
  appendUser(session, longText('pad-q2', 92))
  appendAssistant(session, longText('pad-a2', 93), 3, 1)
}

function recordingCore(modelContextLimits: number[]): CompressionCore {
  const core = createCore({})
  return {
    ...core,
    processTurn(input) {
      modelContextLimits.push(input.config.modelContextLimit)
      return core.processTurn(input)
    },
  }
}

/** Minimal agent handle: the tools only read session/options. */
function fakeExec(session: Parameters<typeof buildTextSession>[0] extends never ? never : import('@deepseek-ai/dsh-session').Session, overrides: Partial<ToolRunContext> = {}): ToolRunContext {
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
    ...overrides,
  } as unknown as ToolRunContext
}

function toolOf(env: ToolEnvironment, name: string) {
  const tool = makeTools(env).find((definition) => definition.name === name)
  assert.ok(tool, `tool ${name} registered`)
  return tool
}

/**
 * Walk a paged decompress to completion and concatenate every page's text.
 * Large-message fixtures now page to one message per call under the char budget,
 * so tests that verify a block's FULL content must follow the continue hint
 * instead of assuming a single call returns everything.
 */
async function decompressAll(env: ToolEnvironment, session: Session, blockId: string): Promise<string> {
  const decompress = toolOf(env, 'decompress')
  const chunks: string[] = []
  let offset = 0
  for (;;) {
    const args: { blockId: string; offset?: number } = { blockId }
    if (offset !== 0) args.offset = offset
    const result = await decompress.execute(args, fakeExec(session))
    const text = (result as { text: string }).text
    chunks.push(text)
    const next = /offset: (\d+) \}/.exec(text)
    if (next === null) break
    offset = Number(next[1])
  }
  return chunks.join('\n\n')
}









test('M3: decompress malformed or unknown bN forms are not found, not normalised', async () => {
  const env = makeEnv()
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  await compress.execute({
    content: [{
      startSeq: 1,
      endSeq: 5,
      summary: 'Authentication summary with enough technical detail to satisfy the kernel threshold: JWT, Redis refresh tokens, login flow, rate limiting, bcrypt.',
    }],
  } as never, fakeExec(session))

  const decompress = toolOf(env, 'decompress')
  // Unknown ref, zero-padded ref, and uppercase are all NOT the canonical bN.
  for (const arg of ['b99', 'b0', 'b01', 'B1', 'b1 ', 'b1x']) {
    const result = await decompress.execute({ blockId: arg }, fakeExec(session))
    assert.match((result as { text: string }).text, /not found \(see acp_status/, `"${arg}" must be reported not found`)
  }
})







test('M3: acp_status uses the auto-detected window for pressure without showing window rows', async () => {
  const modelContextLimits: number[] = []
  const env = {
    ...makeEnv(),
    kernel: recordingCore(modelContextLimits),
    windowFor: async () => ({
      limit: 1000000,
      source: 'auto' as const,
      provider: 'test-provider',
      model: 'test-model',
    }),
  }
  const session = buildTextSession(12)
  const status = await toolOf(env, 'acp_status').execute({}, fakeExec(session))
  const text = (status as { text: string }).text
  assert.match(text, /CONTEXT BREAKDOWN/, 'kernel breakdown still rendered')
  // The window is a human-side (/acp-prune) concern; the model tool never sees it.
  assert.ok(!/context window/.test(text), 'window rows stay out of the model tool even with a probed window')
  assert.ok(!/estimated context/.test(text), 'window-occupancy rows stay out of the model tool')
  assert.deepEqual(modelContextLimits, [1000000], 'acp_status gives the kernel the auto-detected window, not the 128K fallback')
})

test('M3: acp_status spells out the ⚠ legend when flag screening is on, and omits it when off', async () => {
  const session = buildTextSession(12)
  // Default (方案2 ON): the legend must explain the bare ⚠ in plain words.
  const on = await toolOf(makeEnv(), 'acp_status').execute({}, fakeExec(session))
  const onText = (on as { text: string }).text
  assert.match(onText, /⚠ = DO NOT compress this row/, 'legend present by default')
  assert.match(onText, /rejects it as a whole/, 'legend explains why the whole row fails')
  // Guard OFF (byte-stable legacy): no flags, so no legend either.
  const off = await toolOf({ ...makeEnv(), acpStatusProtectFlags: false }, 'acp_status').execute({}, fakeExec(session))
  assert.ok(!/⚠ = DO NOT compress/.test((off as { text: string }).text), 'legend gone when screening is off')
})


test('M3: acp_status pressure follows the probed window, not the fallback (issue #63 false alarm)', async () => {
  // Issue #63: the model tool fed the kernel the env FALLBACK window (500),
  // so the same session read 25× over-limit → ACTIVE false alarm. With the
  // probed window (1M) the pressure the model sees drops to ~1% → idle. The
  // ACTIVE test above is the control: without windowFor the fallback path
  // still arbitrates ACTIVE, so this probe is what defuses the alarm.
  const env = {
    ...makeEnv(500),
    windowFor: async () => ({
      limit: 1000000,
      source: 'auto' as const,
      provider: 'test-provider',
      model: 'test-model',
    }),
  }
  const session = buildTextSession(12)
  const status = await toolOf(env, 'acp_status').execute({}, fakeExec(session))
  const text = (status as { text: string }).text
  assert.match(text, /Nudge: idle — /, 'probed window defuses the 128K-fallback false alarm')
})


test('M3: acp_status attributes tool results to their real tool name (toolName backfill)', async () => {
  // Mixed session in the REAL DSH shape (helpers.appendToolResult writes
  // source.callId + a nested tool-result block, no message.toolName): the tool
  // output must be counted under "bash", not an empty-name bucket — which
  // previously made Top tools render ` (62%)` and the kernel Tip `tool:""`.
  const env = makeEnv()
  const session = Session.create('test-session')
  appendTurn(session, 1)
  appendUser(session, 'list the workspace')
  appendToolCall(session, 'calling bash', 'call_1', 1, 1)
  appendToolResult(session, longText('tool output', 1), 'call_1', 1, 1)
  const status = await toolOf(env, 'acp_status').execute({}, fakeExec(session))
  const text = (status as { text: string }).text
  assert.match(text, /Top tools: bash/, 'tool result attributed to bash, not an empty-name bucket')
  assert.match(text, /tool:"bash"/, 'kernel Tip interpolates the real top tool, not tool:""')
  assert.ok(!/tool:""/.test(text), 'no empty tool name leaks into the Tip')
})

test('M3: acp_status drilldown passes scope/view/tool/sort/limit to the kernel report', async () => {
  const env = makeEnv()
  const session = buildTextSession(12)
  const status = toolOf(env, 'acp_status')

  // Messages view: per-message rows, sort + limit honored, surface anchor kept.
  const messages = await status.execute({ scope: 'uncompressed', view: 'messages', limit: 3 }, fakeExec(session))
  const msgText = (messages as { text: string }).text
  assert.match(msgText, /UNCOMPRESSED — .*\| 12 msgs/, 'kernel drilldown header lists all visible messages')
  assert.match(msgText, /Sorted by size/, 'kernel sort passthrough (default size)')
  assert.match(msgText, /m\d{5} \(/, 'per-message rows carry kernel refs (mN)')
  assert.match(msgText, /3 of 12 shown\./, 'limit truncation reported')
  assert.match(msgText, /Surface: 12 nodes, seqs 1\.\.12/, 'the surface seq anchor stays in drilldown mode')
  assert.ok(!/Nudge:/.test(msgText), 'drilldown mode omits the nudge decision line (upstream `if (args.scope) return base`)')
  assert.ok(!/Checkpoint seqs/.test(msgText), 'drilldown mode omits the overview-only checkpoint-seq row (issue #60 P2)')

  // Tool filter narrows rows; an empty filter renders a zero-row header.
  const filtered = await status.execute({ scope: 'uncompressed', view: 'messages', tool: 'text' }, fakeExec(session))
  assert.match((filtered as { text: string }).text, /UNCOMPRESSED — text: /, 'tool filter reflected in the header')
  const empty = await status.execute({ scope: 'uncompressed', view: 'messages', tool: 'nonexistent' }, fakeExec(session))
  assert.match((empty as { text: string }).text, /0 msgs/, 'empty tool filter renders a zero-row header without crashing')

  // Ranges view merges visible messages into ranges.
  const ranges = await status.execute({ scope: 'uncompressed' }, fakeExec(session))
  assert.match((ranges as { text: string }).text, /UNCOMPRESSED — .*\| 12 visible messages/, 'ranges view header')

  // Compressed drilldown with zero blocks renders a zero-block header.
  const compressed = await status.execute({ scope: 'compressed' }, fakeExec(session))
  assert.match((compressed as { text: string }).text, /COMPRESSED — 0 blocks/, 'zero-block compressed drilldown renders without crashing')
})

test('M3: acp_status drilldown labels kernel refs (mN) and notes they are compress-acceptable', async () => {
  // P1-1/issue #31: kernel drilldown rows are mN (dense log-order refs). Since
  // the mN→seq adaptation, compress accepts them (auto-mapped to live seqs),
  // so the drilldown note tells the model to feed mN straight to compress.
  const env = makeEnv()
  const session = buildTextSession(12)
  const status = toolOf(env, 'acp_status')
  const text = (await status.execute({ scope: 'uncompressed', view: 'messages' }, fakeExec(session)) as { text: string }).text
  assert.match(text, /Note: drilldown rows are kernel refs \(mN\) — feed them straight to compress \(auto-mapped to the live surface seq\); an unknown mN fails with guidance\./, 'explicit mN-acceptable note in drilldown mode')
  // Overview mode does NOT carry the drilldown note (it has no mN rows).
  const overview = await toolOf(env, 'acp_status').execute({}, fakeExec(session))
  assert.ok(!/drilldown rows are kernel refs/.test((overview as { text: string }).text), 'note is drilldown-only')
})



test('M3: drilldown mN refs stay parseable past the kernel ref-width bump', () => {
  // The kernel numbers refs upward inside a session and never reuses one, so a
  // long session keeps climbing: 0.0.101 widened `REF_PATTERN`/`MAX_INDEX` from
  // 5 digits / 99999 to 7 digits / 9999999. A host parser still capped at five
  // digits would reject acp_status's OWN `m100000` rows as "not a ref" — in
  // exactly the sessions the bump exists to rescue (issue #187's ~100K-event
  // sessions). Pin the boundary against the kernel's own formatter, so a future
  // widening fails HERE instead of silently degrading the model's boundaries.
  assert.equal(mnRefIndex(indexToRef(99_999)), 99_999, 'the last pre-bump ref still parses')
  assert.equal(mnRefIndex(indexToRef(100_000)), 100_000, 'the first 6-digit ref parses (was silently rejected)')
  assert.equal(mnRefIndex(indexToRef(9_999_999)), 9_999_999, 'the kernel cap parses')
  // Non-refs still fall through to the bare-seq parser (no false positives).
  assert.equal(mnRefIndex('m10000000'), null, 'an 8-digit number is not a kernel ref')
  assert.equal(mnRefIndex('m000'), null, 'ref indices start at 1')
  assert.equal(mnRefIndex('295'), null, 'a bare seq is not an mN ref')
})

test('M3: acp_status drilldown survives multi-tool-call nodes (seq#callId ids)', async () => {
  // Multi-call assistant nodes project to id `seq#callId` (messages.ts:147);
  // drilldown refs are still assigned and rendered per call.
  const env = makeEnv()
  const session = Session.create('test-session')
  appendTurn(session, 1)
  appendUser(session, 'run two tools')
  appendMultiToolCall(session, 'run two tools', ['call_a', 'call_b'], 1, 1)
  appendToolResult(session, longText('bash output', 1), 'call_a', 1, 1)
  appendToolResult(session, longText('read output', 1), 'call_b', 1, 1)
  const status = await toolOf(env, 'acp_status').execute({ scope: 'uncompressed', view: 'messages' }, fakeExec(session))
  const text = (status as { text: string }).text
  assert.match(text, /UNCOMPRESSED — /, 'drilldown renders with multi-call nodes')
  assert.match(text, /m\d{5} \(/, 'per-call rows still carry kernel refs')
  assert.ok(!/undefined/.test(text), 'no undefined leaks from seq#callId refs')
})

test('M3: acp_status peels the wrapped { arguments: {...} } envelope the model channel emits', async () => {
  // Live-verified: a drilldown acp_status call arrived as
  // `{"arguments":{"scope":"compressed"}}` and silently rendered the overview —
  // acp_status is the ONLY all-optional tool, so the envelope passes schema
  // validation and previously dropped the params at the handler. (decompress /
  // search_context reject the envelope at schema level — required blockId/query
  // absent — which is a loud, correct failure; compress has its own unwrap.)
  const env = makeEnv()
  const session = buildTextSession(12)
  const status = toolOf(env, 'acp_status')
  const wrapped = await status.execute({ arguments: { scope: 'uncompressed', view: 'messages', limit: 3 } } as never, fakeExec(session))
  const wrappedText = (wrapped as { text: string }).text
  assert.match(wrappedText, /UNCOMPRESSED — .*\| 12 msgs/, 'envelope-peeled drilldown renders (object form)')
  assert.ok(!/Nudge:/.test(wrappedText), 'drilldown after peel omits the nudge line')
  const strWrapped = await status.execute({ arguments: '{"scope":"uncompressed","view":"messages","limit":3}' } as never, fakeExec(session))
  assert.match((strWrapped as { text: string }).text, /UNCOMPRESSED — .*\| 12 msgs/, 'string-form envelope peels too')
  const plain = await status.execute({ scope: 'uncompressed', view: 'messages' }, fakeExec(session))
  assert.match((plain as { text: string }).text, /UNCOMPRESSED — /, 'plain args still work')
  const wrappedCompressed = await status.execute({ arguments: { scope: 'compressed' } } as never, fakeExec(session))
  assert.match((wrappedCompressed as { text: string }).text, /COMPRESSED — 0 blocks/, 'compressed drilldown peels the envelope too')
})



test('M3: tools refuse to run without an agent context', async () => {
  const env = makeEnv()
  const session = buildTextSession(4)
  const compress = toolOf(env, 'compress')
  const exec = fakeExec(session, { agent: undefined })
  await assert.rejects(
    compress.execute({ content: [] } as never, exec),
    /requires an agent execution context/,
  )
})


test('M3: compress reports a clear error when neither form carries content', async () => {
  const env = makeEnv()
  const session = buildTextSession(4)
  const compress = toolOf(env, 'compress')
  const result = await compress.execute({ arguments: 'not even json' } as never, fakeExec(session))
  assert.match((result as { text: string }).text, /missing content/, 'no content in either form yields the guidance message')
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'no block lands without content')
})


const SUMMARY_SAMPLE = 'Authentication summary with enough technical detail to satisfy the kernel threshold: JWT, Redis refresh tokens, login flow, rate limiting, bcrypt.'

test('M3: compress schema gate rejects a topic-only entry, naming the missing seq fields', async () => {
  // The other half of the live failure mode: a `{ topic }`-only entry omits
  // startSeq/endSeq too. The gate must name every missing field, not fall
  // through to the kernel's field-less `invalid seq "undefined"`.
  const env = makeEnv()
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  await assert.rejects(
    compress.execute({ content: [{ topic: 'no seqs, no summary' }] } as never, fakeExec(session)),
    (error: unknown) => {
      const message = (error as Error).message
      return (
        message.includes('missing required property "content[0].startSeq"') &&
        message.includes('missing required property "content[0].endSeq"') &&
        message.includes('missing required property "content[0].summary"')
      )
    },
    'a topic-only entry names all three missing fields at the schema gate',
  )
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'no block lands from a schema-rejected topic-only call')
})

test('M3: compress rejects a summary-less entry in the wrapped { arguments } form too', async () => {
  // The DSH schema gate only sees the model's TOP-LEVEL arguments, so a call
  // wrapped as { arguments: { content: [...] } } bypasses the items check and
  // used to fall through to the kernel's field-less "Summary is empty" — the
  // retry-loop window survived in the wrapped form. handleCompress now runs
  // the same per-item check on the unwrapped content, with the SAME error
  // surface the gate produces for the direct form.
  const env = makeEnv()
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  await assert.rejects(
    compress.execute({ arguments: { content: [{ startSeq: 1, endSeq: 5 }] } } as never, fakeExec(session)),
    /missing required property "content\[0\]\.summary"/,
    'the wrapped form is rejected with the exact field path, not the late kernel error',
  )
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'no block lands from a wrapped schema-rejected call')
  // L1: an empty/whitespace summary counts as missing, not merely present.
  await assert.rejects(
    compress.execute({ arguments: { content: [{ startSeq: 1, endSeq: 5, summary: '   ' }] } } as never, fakeExec(session)),
    /missing required property "content\[0\]\.summary"/,
    'a whitespace-only summary is treated as missing at the gate',
  )
})


test('M3: an empty array content is benign — zero blocks, no error', async () => {
  // content: [] passes the gate (present, no items) and resolves to a no-op.
  // Pin that benign outcome so a future stricter gate is a deliberate change.
  const env = makeEnv()
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  const result = await compress.execute({ content: [] } as never, fakeExec(session))
  assert.match((result as { text: string }).text, /Compressed 0 block\(s\)/, 'an empty content array is a no-op, not an error')
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'no block lands from an empty content array')
})

/** A session whose second node is a multi-tool-call assistant message. */
function buildMultiCallSession(): Session {
  const session = Session.create('multi')
  appendTurn(session, 1)
  appendUser(session, longText('msg', 0))                     // seq 1
  appendMultiToolCall(session, 'plan', ['c1', 'c2'], 1, 1)   // seq 2 (2 calls: no bare ref)
  appendToolResult(session, longText('res', 0), 'c1', 1, 1)  // seq 3
  appendToolResult(session, longText('res', 1), 'c2', 1, 1)  // seq 4
  appendUser(session, longText('msg', 1))                     // seq 5
  appendAssistant(session, longText('reply', 1), 1, 2)        // seq 6
  appendUser(session, longText('msg', 2))                     // seq 7
  appendAssistant(session, longText('reply', 2), 1, 3)        // seq 8
  appendUser(session, longText('msg', 3))                     // seq 9
  appendAssistant(session, longText('reply', 3), 1, 4)        // seq 10
  return session
}

test('M3: compress maps a lone multi-tool-call boundary onto its own round (issue #155)', async () => {
  const env = makeEnv()
  const session = buildMultiCallSession()
  const compress = toolOf(env, 'compress')
  // seq 2 is a multi-tool-call assistant message: it has NO bare '2' ref (the
  // projection keys are '2#c1' / '2#c2'). Pre-#155 a lone request on it
  // expanded outward to the whole round INCLUDING the previous user turn
  // (1..4); now node 2 anchors its own call/result round (2..4), and the start
  // edge's kernel ref is its FIRST sub-id — so the kernel consumes exactly the
  // messages the durable transaction shadows.
  const result = await compress.execute({
    content: [{
      startSeq: 2,
      endSeq: 2,
      summary: 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.',
    }],
  } as never, fakeExec(session))

  assert.match((result as { text: string }).text, /Compressed 1 block/)
  const ledger = rebuildBlockLedger(session.snapshotEvents())
  assert.equal(ledger.length, 1)
  assert.deepEqual(ledger[0]!.shadowedSeqs, [2, 3, 4])
})

test('M3: edgeRefForSeq falls back through sub-ids and the live surface (issue #155)', () => {
  // Fixture A: [1 user, 2 multi-call(a,b), 3 EMPTY result(a), 4 text result(b)]
  const sessionA = Session.create('edgerefs-a')
  appendTurn(sessionA, 1)
  appendUser(sessionA, longText('q', 0))                      // seq 1
  appendMultiToolCall(sessionA, 'plan', ['a', 'b'], 1, 1)     // seq 2
  appendEmptyToolResult(sessionA, 'a', 1, 1)                  // seq 3 (no ref of any kind)
  appendToolResult(sessionA, longText('res', 0), 'b', 1, 1)   // seq 4
  const byRawA: Record<string, string> = {
    '1': 'm00001',
    '2#a': 'm00002',
    '2#b': 'm00003',
    '4': 'm00004',
  }
  // Tier 1: a bare-ref node is returned as-is.
  assert.equal(edgeRefForSeq(sessionA, byRawA, 1, 'start', 4), 'm00001')
  // Tier 2: a multi-call node anchors via ITS OWN sub-ids, ordered by the
  // message content — first sub-id for a start edge, last for an end edge.
  assert.equal(edgeRefForSeq(sessionA, byRawA, 2, 'start', 4), 'm00002')
  assert.equal(edgeRefForSeq(sessionA, byRawA, 2, 'end', 1), 'm00003')
  // Tier 3: a ref-less node (empty result) borrows the nearest ref-bearing
  // LIVE surface node toward the opposite edge — forward for a start edge...
  assert.equal(edgeRefForSeq(sessionA, byRawA, 3, 'start', 4), 'm00004')
  // ...backward for an end edge (landing on the multi-call's last sub-id).
  assert.equal(edgeRefForSeq(sessionA, byRawA, 3, 'end', 2), 'm00003')

  // Fixture B: two ADJACENT empty results — a span with no messages at all.
  const sessionB = Session.create('edgerefs-b')
  appendTurn(sessionB, 1)
  appendUser(sessionB, longText('q', 0))                      // seq 1
  appendMultiToolCall(sessionB, 'plan', ['a', 'b'], 1, 1)     // seq 2
  appendEmptyToolResult(sessionB, 'a', 1, 1)                  // seq 3
  appendEmptyToolResult(sessionB, 'b', 1, 1)                  // seq 4
  const byRawB: Record<string, string> = {
    '1': 'm00001',
    '2#a': 'm00002',
    '2#b': 'm00003',
  }
  // The walk is clamped to the span; when no node in it carries a ref the
  // caller keeps its existing "no assigned ref" error instead of guessing.
  assert.equal(edgeRefForSeq(sessionB, byRawB, 3, 'start', 4), undefined)
  assert.equal(edgeRefForSeq(sessionB, byRawB, 4, 'end', 3), undefined)
})

test('M3: compressing an all-empty round folds only the multi-call subs (issue #155 review)', async () => {
  // The exact shape from the PR review: a LIVE user turn precedes a fully
  // consumed multi-call round whose results are BOTH empty. PR #156's fallback
  // anchored the end edge on that preceding user turn (inverted range → visible
  // content folded into the block); the end edge must fall back onto the round's
  // own last sub-id instead, so only the two sub-messages are consumed.
  const env = makeEnv()
  const session = Session.create('allempty')
  appendTurn(session, 1)
  appendUser(session, longText('q', 0))                      // seq 1 (must survive)
  // Multi-call round whose RESULTS are empty — the span's volume comes from
  // the call arguments (the kernel's 5000-char minimum), not from any result.
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [
        { type: 'text', text: 'plan' },
        { type: 'tool-call', id: 'a', name: 'bash', arguments: longText('cmd-a', 0) },
        { type: 'tool-call', id: 'b', name: 'bash', arguments: longText('cmd-b', 1) },
      ],
      provider: 'test-provider',
      model: 'test-model',
    }),
  }, { surfaceOp: 'append' })                                // seq 2
  appendEmptyToolResult(session, 'a', 1, 1)                  // seq 3
  appendEmptyToolResult(session, 'b', 1, 1)                  // seq 4
  const result = await toolOf(env, 'compress').execute({
    content: [{
      startSeq: 2,
      endSeq: 4,
      summary: 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.',
    }],
  } as never, fakeExec(session))

  assert.match((result as { text: string }).text, /Compressed 1 block/)
  const ledger = rebuildBlockLedger(session.snapshotEvents())
  assert.equal(ledger.length, 1)
  assert.deepEqual(ledger[0]!.shadowedSeqs, [2, 3, 4])
  // The kernel folded EXACTLY the two sub-messages — nothing before or after.
  assert.deepEqual([...ledger[0]!.effectiveMessageIds!], ['2#a', '2#b'])
  const nodes = session.surface.nodes
  assert.ok(nodes.includes(1), 'the preceding live user turn survives on the surface')
  for (const gone of [2, 3, 4]) {
    assert.ok(!nodes.includes(gone), `seq ${gone} is shadowed off the surface`)
  }
})

test('M3: compress shadows multi-tool-call messages inside a clean range', async () => {
  const env = makeEnv()
  const session = buildMultiCallSession()
  const compress = toolOf(env, 'compress')
  // v0.5.0 user-verbatim protection: a range may NOT span a user turn
  // (`user-turn` / `user-material` messages stay verbatim — that is the whole
  // point of the provenance tags). The multi-call round (2..4) is tool traffic
  // between two user turns, so it is exactly the foldable unit here.
  const result = await compress.execute({
    content: [{
      startSeq: 2,
      endSeq: 4,
      summary: 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.',
    }],
  } as never, fakeExec(session))

  assert.match((result as { text: string }).text, /Compressed 1 block/)
  const ledger = rebuildBlockLedger(session.snapshotEvents())
  assert.equal(ledger.length, 1)
  assert.deepEqual(ledger[0]!.shadowedSeqs, [2, 3, 4])
})

test('M3: nudge range-table edges compress successfully (plain-ref boundaries)', async () => {
  const env = makeEnv()
  const session = buildMultiCallSession()
  const table = rangeTable(session, wholeSurfaceRangeView(session))
  assert.ok(/seq \d+\.\.\d+/.test(table), 'range table renders a compressible span')

  const compress = toolOf(env, 'compress')
  // v0.5.0: the range table's advertised span may cross a user turn, which the
  // kernel now refuses (user-verbatim protection). Compress the tool-only round
  // between two user turns — the plain-ref boundary form still has to work.
  const result = await compress.execute({
    content: [{
      startSeq: 2,
      endSeq: 4,
      summary: 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.',
    }],
  } as never, fakeExec(session))
  assert.match((result as { text: string }).text, /Compressed 1 block/)
})

const TIER_SUMMARY = 'Tiered distillation test summary covering the authentication subsystem, the refresh-token lifecycle, the login flow, the rate-limiting strategy, the bcrypt cost factor, the session revocation rules, the deployment pipeline, the kubernetes canary rollout, and the health-check probe configuration with all critical file paths and decisions preserved verbatim for later recovery. '.repeat(50)








test('M3: a kernel-rejected range does not poison the rest of the compress call', async () => {
  const env = makeEnv()
  // The newest REAL user turn is seq 11, so the rejected range below (12..12,
  // the assistant tail) sits in the kernel's protected zone WITHOUT covering
  // the guarded active user turn — issue #196 moved that protection
  // engine-side, and a range over seq 11 would be hard-rejected here instead
  // of reaching the kernel.
  const session = buildTextSession(12)
  const compress = toolOf(env, 'compress')
  const result = await compress.execute({
    content: [
      {
        // v0.5.0 user-verbatim protection: buildTextSession alternates
        // user(odd)/assistant(even), so a foldable range is a single assistant
        // row — anything wider would span a `user-turn` and be refused.
        startSeq: 2,
        endSeq: 2,
        summary: 'Authentication system: JWT access tokens with 15 minute expiry, refresh tokens in Redis with 30 day TTL, login flow in src/auth/login.ts with sliding-window rate limiting at 10 requests per minute per IP address, bcrypt hashing at cost factor 12.',
      },
      {
        startSeq: 12,
        endSeq: 12,
        summary: 'The assistant tail falls inside the kernel protected zone, so the kernel rejects this range while the first range still lands.',
      },
    ],
  } as never, fakeExec(session))
  const text = (result as { text: string }).text
  assert.match(text, /Compressed 1 block/, 'the healthy range still lands')
  assert.match(text, /protected zone/, 'the rejected range is reported, not fatal')
  const ledger = rebuildBlockLedger(session.snapshotEvents())
  assert.equal(ledger.length, 1, 'exactly the healthy range produced a block')
})



test('M3: sliceDecompressPage caps the limit, guards bad input, and stops at the char budget', () => {
  const many = Array.from({ length: 200 }, (_, i) => i)

  // Tiny messages (10 chars): the 100-message ceiling binds, not the char budget.
  const capped = sliceDecompressPage(many, 0, DEFAULT_DECOMPRESS_PAGE, DEFAULT_DECOMPRESS_PAGE_CHARS, () => 10)
  assert.equal(capped.seqs.length, DEFAULT_DECOMPRESS_PAGE, 'the default page is capped at the message ceiling')
  assert.ok(!capped.exhausted)

  const hugeLimit = sliceDecompressPage(many, 0, 100000, DEFAULT_DECOMPRESS_PAGE_CHARS, () => 10)
  assert.equal(hugeLimit.seqs.length, DEFAULT_DECOMPRESS_PAGE, 'an oversized explicit limit is clamped to the ceiling')

  // 1000-char messages: the char budget binds first — floor(7000/1000) fit.
  const budgeted = sliceDecompressPage(many, 0, DEFAULT_DECOMPRESS_PAGE, DEFAULT_DECOMPRESS_PAGE_CHARS, () => 1000)
  assert.equal(budgeted.seqs.length, Math.floor(DEFAULT_DECOMPRESS_PAGE_CHARS / 1000), `char budget bounds the page (got ${budgeted.seqs.length})`)

  // Non-numeric offset/limit fall back to defaults instead of producing a NaN slice.
  const badInput = sliceDecompressPage(many, Number.NaN, Number.NaN, DEFAULT_DECOMPRESS_PAGE_CHARS, () => 10)
  assert.equal(badInput.offset, 0)
  assert.equal(badInput.seqs.length, DEFAULT_DECOMPRESS_PAGE)

  // An offset past the end yields an empty, exhausted page.
  const pastEnd = sliceDecompressPage([1, 2, 3], 100, 10, DEFAULT_DECOMPRESS_PAGE_CHARS, () => 10)
  assert.deepEqual(pastEnd.seqs, [])
  assert.equal(pastEnd.total, 3)
  assert.ok(pastEnd.exhausted)

  // A single message larger than the whole budget still returns one message (forward progress).
  const loneHuge = sliceDecompressPage([1, 2], 0, 10, 100, () => 5000)
  assert.deepEqual(loneHuge.seqs, [1])
  assert.ok(!loneHuge.exhausted, 'a second message exists beyond the over-budget first one')
})

test('M3: decompress keeps every tool-heavy page under the host pruner threshold (issue #112)', async () => {
  const env = makeEnv()
  const session = Session.create('tool-heavy')
  appendTurn(session, 1)
  appendUser(session, longText('request', 0))
  for (let i = 0; i < 6; i += 1) {
    appendToolCall(session, `run step ${i}`, `call_${i}`)
    appendToolResult(session, longText(`tool-out`, i), `call_${i}`)
  }
  appendAssistant(session, longText('done', 0), 1, 8)
  // A follow-up user turn AFTER the span: every real user turn is hard-guarded,
  // so the span below must both start after the request row (seq 1) and end
  // before it.
  appendUser(session, longText('followup', 99))
  const compress = toolOf(env, 'compress')
  await compress.execute({
    content: [{ startSeq: 2, endSeq: 14, summary: 'Six large bash tool outputs and their steps: JWT access tokens, Redis refresh tokens, login flow, rate limiting, bcrypt cost 12, session revocation.' }],
  } as never, fakeExec(session))
  const blockId = rebuildBlockLedger(session.snapshotEvents())[0]!.blockId
  const decompress = toolOf(env, 'decompress')

  // Walk every page; each one must come back intact under the host pruner threshold.
  let offset = 0
  let pages = 0
  const recovered: string[] = []
  for (;;) {
    const args: { blockId: string; offset?: number } = { blockId }
    if (offset !== 0) args.offset = offset
    const text = ((await decompress.execute(args, fakeExec(session))) as { text: string }).text
    pages += 1
    recovered.push(text)
    assert.ok(pages <= 50, 'the walk must terminate')
    assert.ok(text.length < 8192, `page ${pages} stays under the host pruner threshold (got ${text.length} chars)`)
    const next = /offset: (\d+) \}/.exec(text)
    if (next === null) break
    offset = Number(next[1])
  }
  const all = recovered.join('\n\n')
  assert.ok(pages >= 2, 'a multi-KB tool block spans more than one page')
  assert.match(all, /\[tool-out \d+\]/, 'extractEventText recurses into the nested tool-result content on every page')
})

test('M3/v0.5.0: a range spanning a user turn is rejected with an executable split hint', async () => {
  const env = makeEnv()
  const session = buildMultiCallSession()
  const compress = toolOf(env, 'compress')
  // 1..5 spans user turns at seq 1 and seq 5. The kernel must refuse rather
  // than silently carve them: a host persists a fold as "replace this span",
  // so a quiet carve would drop the user's own words off the surface without
  // joining the new block's coverage — loss, not protection. Since the A-audit
  // fix the HOST refuses first (every real user turn is guarded), which is why
  // the split hint is the host's wording rather than the kernel's.
  const result = await compress.execute({
    content: [{
      startSeq: 1,
      endSeq: 5,
      summary: 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.',
    }],
  } as never, fakeExec(session))
  const text = (result as { text: string }).text
  assert.match(text, /user message/i, 'the rejection names user messages as the cause')
  assert.match(text, /verbatim/, 'the rejection explains WHY (verbatim protection)')
  assert.match(text, /compressible part of this span is seq 2\.\.4/, 'the rejection carries an executable split hint naming the interior run')
  assert.match(text, /separate content entries/, 'and tells the model how to re-cut (one entry per run)')
  const ledger = rebuildBlockLedger(session.snapshotEvents())
  assert.equal(ledger.length, 0, 'nothing was folded')
})

test('M3/C-audit: an OLDER user turn (not the newest) is refused by the host before the kernel poisons the batch', async () => {
  const env = makeEnv()
  const session = buildMultiCallSession()
  const compress = toolOf(env, 'compress')
  // seq 1 is the FIRST user turn; the newest one is seq 5. The kernel's verbatim
  // gate has no window, so a batch containing any older user row is rejected
  // wholesale (live-measured: 5 ranges → zero blocks + a forced compaction). The
  // host must therefore speak first and name the reason for an OLD row too.
  const result = await compress.execute({
    content: [{
      startSeq: 1,
      endSeq: 2,
      summary: 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.',
    }],
  } as never, fakeExec(session))
  const text = (result as { text: string }).text
  assert.match(text, /user messages stay verbatim/, 'the user-turn reason is named even for an older turn')
  assert.doesNotMatch(text, /active user message/, 'the wording is no longer about the "active" turn only')
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'nothing was folded')
})

test('M3/C-audit: ignored top-level arguments are refused instead of silently dropped', async () => {
  const env = makeEnv()
  const session = buildMultiCallSession()
  const compress = toolOf(env, 'compress')
  const summary = 'This summary is long enough to pass the kernel minimum length threshold of fifty characters for the compressible content range.'

  // The live shape that lost its topic (session-5763e635, tool call seq 24148):
  // content at the top level AND an `arguments` envelope carrying `topic`. The
  // envelope is only read when content is absent, so it used to vanish without a
  // word and the block landed as `(no topic)`.
  await assert.rejects(
    async () => compress.execute({
      content: [{ startSeq: 2, endSeq: 4, summary }],
      arguments: '{"topic": "plug-in refactor"}',
    } as never, fakeExec(session)),
    (error: unknown) => {
      const message = (error as { message?: string }).message ?? ''
      assert.match(message, /"arguments" is ignored/)
      assert.match(message, /topic/)
      return true
    },
  )
  // An unknown key is equally invisible to the host gate (the top-level schema
  // cannot set additionalProperties because the wrapped form must pass), so the
  // handler names it too.
  await assert.rejects(
    async () => compress.execute({
      content: [{ startSeq: 2, endSeq: 4, summary }],
      ranges: [{ startSeq: 2, endSeq: 4 }],
    } as never, fakeExec(session)),
    (error: unknown) => {
      assert.match((error as { message?: string }).message ?? '', /"ranges" is not a compress argument/)
      return true
    },
  )
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'neither call folded anything')

  // The wrapped form remains accepted as-is (models emit it), including the
  // per-entry topic the label needs.
  const wrapped = await compress.execute({
    arguments: JSON.stringify({ content: [{ startSeq: 2, endSeq: 4, summary, topic: 'wrapped call' }] }),
  } as never, fakeExec(session))
  assert.match((wrapped as { text: string }).text, /Compressed/)
  const block = rebuildBlockLedger(session.snapshotEvents())[0]
  assert.equal(block?.topic, 'wrapped call', 'the topic survives the wrapped form')
})

test('M3/direction-safe mN endpoints: mN pair is positionally normalised, bare seq pair is not', () => {
  const session = buildTextSession(8)
  const nodes = session.surface.nodes
  assert.ok(nodes.length >= 4)
  const early = nodes[1]!
  const late = nodes[4]!

  // An mN pair naming the same two nodes in reverse positional order is
  // NOTATIONAL (kernel resolveBoundaries swaps it): the host must swap too.
  const swapped = normalizeBlockBoundaryPair(session, 'm00005', 'm00002', late, early)
  assert.deepEqual(swapped, { start: early, end: late })

  // In positional order there is nothing to normalise.
  assert.equal(normalizeBlockBoundaryPair(session, 'm00002', 'm00005', early, late), null)

  // A bare numeric-seq pair naming literal nodes backwards is a REAL mistake:
  // it must NOT be silently swapped (only ref pairs are notational).
  assert.equal(normalizeBlockBoundaryPair(session, late, early, late, early), null)

  // Same ref twice is not a pair at all.
  assert.equal(normalizeBlockBoundaryPair(session, 'm00002', 'm00002', early, early), null)
})
