/**
 * Cross-checkpoint spans (dsh-proactive-compaction#155 review follow-up: "跨 checkpoint
 * 的 span 是否 barrier").
 *
 * Two contracts are pinned here:
 *
 * 1. (permanent) The resolver + ref layer never hand a CHECKPOINT ref to a range
 *    edge the model did not name. A ref-less node can sit immediately before a
 *    checkpoint (an empty tool result, e.g.), so this is measured over every range
 *    the resolver accepts, not argued. `resolveSurfaceRange` only accepts a START
 *    edge whose cut is tool-pairing-BALANCED, and a tool/result can only sit at a
 *    balanced-before cut when no call is open there — impossible for a real result
 *    (one result per call; true orphans are pruned first) — while empty user /
 *    call-less empty assistant nodes are not anchorable at all. The tier-3 walk in
 *    `edgeRefForSeq` therefore never walks forward into a later checkpoint.
 *
 * 2. (CONTRACT since the acp-kernel 0.0.101 pin) A PLAIN range whose span
 *    crosses a live block's checkpoint carrier is REJECTED, and every carrier is
 *    marked for the kernel. The kernel recognizes a host-carried summary through
 *    `CoreMessage.summaryOfBlockId` (upstream #335, fixed by acp-kernel #338): for
 *    a plain message-ref range it keeps such a carrier visible and reports the
 *    exclusion in its warning list, while block-ref boundaries (bN..bM, tier 2/3)
 *    still fold it. Our projection attaches that marker
 *    (`kernelBlockIdByCompactionId` → `projectEvent`), and because the host
 *    transaction replaces the whole span in ONE `surfaceOp` — which would hide
 *    the carrier the kernel just kept — the compress path (and
 *    `/acp-prune compress`) refuses the span and hands back the block-id call
 *    instead. Before the pin the crossed checkpoint was folded silently: the
 *    superseded block's summary left the visible surface with no signal.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCore, type CompressionCore } from 'acp-kernel'
import { Session } from '@deepseek-ai/dsh-session'
import { allLogMessages, eventsToCoreMessages, isCheckpointNode } from '../src/messages.ts'
import { kernelConfigFor } from '../src/config.ts'
import { AcpStateStore } from '../src/state.ts'
import { blockRegistry, blockRefForSummarySeq, rebuildBlockLedger, resolveSurfaceRange, shadowedSeqsOf } from '../src/region.ts'
import { edgeRefForSeq, makeTools, type ToolEnvironment } from '../src/tools.ts'
import {
  appendAssistant,
  appendEmptyToolResult,
  appendMultiToolCall,
  appendToolResult,
  appendTurn,
  appendUser,
  longText,
} from './helpers.ts'

/** Two stacked longText copies — one message alone clears the kernel's 5000-char floor. */
const bigText = (label: string, seed: number): string => longText(label, seed) + longText(`${label}b`, seed + 100)

const SUMMARY = 'Auth: JWT access tokens 15 min expiry, refresh tokens in Redis 30 day TTL, '
  + 'login in src/auth/login.ts, rate limit 10 req/min/IP, bcrypt cost 12.'

function makeEnv(): ToolEnvironment {
  return {
    kernel: createCore({}) as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: 128000,
    userVerbatimKeep: 1,
    compressCallIdsToHide: new Set(),
  }
}

function execStub(session: Session, callId: string): never {
  const agent = {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: { tokenMeter: undefined },
  }
  return {
    callId,
    name: 'compress',
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as never
}

function tool(env: ToolEnvironment, name: string) {
  const definition = makeTools(env).find((candidate) => candidate.name === name)
  assert.ok(definition, `${name} tool registered`)
  return definition
}

/**
 * The adversarial shape: a multi-call assistant (sub-id refs, no bare ref) followed
 * by an EMPTY tool result (no ref at all), so ref-less live nodes sit right where a
 * checkpoint later lands, with a second multi-call + empty result pair behind it.
 */
function crossCheckpointFixture(id: string): Session {
  const session = Session.create(id)
  appendTurn(session, 1)
  appendUser(session, bigText('u1', 1))                        // seq 1 — ref 1
  appendMultiToolCall(session, bigText('a2', 2), ['c1', 'c2']) // seq 2 — refs 2#c1, 2#c2
  appendToolResult(session, bigText('r3', 3), 'c1')            // seq 3 — ref 3
  appendEmptyToolResult(session, 'c2')                         // seq 4 — NO ref
  appendUser(session, bigText('u5', 5))                        // seq 5 — ref 5
  appendMultiToolCall(session, bigText('a6', 6), ['c3', 'c4']) // seq 6 — refs 6#c3, 6#c4
  appendEmptyToolResult(session, 'c3')                         // seq 7 — NO ref
  appendToolResult(session, bigText('r8', 8), 'c4')            // seq 8 — ref 8
  appendUser(session, bigText('u9', 9))                        // seq 9
  appendAssistant(session, bigText('a10', 10))                 // seq 10
  appendUser(session, bigText('u11', 11))                      // seq 11
  appendAssistant(session, bigText('a12', 12))                 // seq 12
  return session
}

/** The live ref map the kernel assigns on this surface. */
function kernelRefs(env: ToolEnvironment, session: Session): Record<string, string> {
  const turn = env.kernel.processTurn({
    messages: allLogMessages(session),
    state: env.store.stateFor(session),
    config: kernelConfigFor({ modelContextLimit: 128000, userVerbatimKeep: 1 }),
    tokenCount: 300000,
  })
  return (turn.state.messageRefs?.byRaw ?? {}) as Record<string, string>
}

/** Surface seqs of the block checkpoint nodes the engine wrote into the log. */
function checkpointSeqs(session: Session): number[] {
  const seqs: number[] = []
  for (const event of session.snapshotEvents()) {
    // ONE shared classifier (the engine's own predicate, never a local copy):
    // the stored source shape follows the installed dsh-compaction line — the
    // legacy {kind:'plugin',plugin:'compact'} wrapper (measured on the
    // 0.1.5-rc.2 closure) vs the {kind:'compact-checkpoint'} producer kind
    // (measured on 0.2.0-rc.2).
    if (isCheckpointNode(event)) seqs.push(Number((event as { seq?: number }).seq))
  }
  return seqs
}

/** Append fresh turns so an older checkpoint leaves the protected recent/last-user window. */
function appendTraffic(session: Session, fromSeq: number, turns: number): void {
  for (let index = 0; index < turns; index += 1) {
    const base = fromSeq + index * 2
    appendTurn(session, base)
    appendUser(session, bigText(`u${base}`, base))
    appendAssistant(session, bigText(`a${base + 1}`, base + 1))
  }
}



test('cross-checkpoint span: an unknown block id boundary fails with guidance, not a seq error', async () => {
  const env = makeEnv()
  const session = crossCheckpointFixture('checkpoint-block-ref-unknown')
  const compress = tool(env, 'compress')
  // b9 never existed (one block at most here). Whether the failure surfaces as a
  // thrown error (nothing landed) or as an advisory line (something did) is the
  // batch-resilience rule's business — the MESSAGE is what must be right.
  const outcome = await compress
    .execute({ content: [{ startSeq: 'b9', endSeq: 'b9', summary: SUMMARY }] } as never, execStub(session, 'call-unknown-b'))
    .then(
      (result) => ({ text: (result as { text: string }).text }),
      (error: Error) => ({ text: error.message }),
    )
  assert.match(outcome.text, /block "b9" is not an active block/, 'names the problem')
  assert.match(outcome.text, /acp_status/, 'points at the live block ids')
  assert.equal(rebuildBlockLedger(session.snapshotEvents()).length, 0, 'nothing landed')
})

