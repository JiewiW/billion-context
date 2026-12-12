/**
 * M4 — `/acp-prune` slash command regression tests.
 *
 * Covers the human-side status panel: nudge arbitration (the panel now runs a
 * read-only `processTurn` and reports `nudge: idle|ACTIVE` + how many tokens
 * remain until the next nudge), and the block ledger listing.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createCore, type CompressionCore } from 'acp-kernel'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session } from '@deepseek-ai/dsh-session'
import { AcpStateStore } from '../src/state.ts'
import { acpCommand } from '../src/commands.ts'
import type { ToolEnvironment } from '../src/tools.ts'
import { DEFAULT_CONTEXT_WINDOW, type AcpWindow } from '../src/window.ts'
import { appendTurn, appendUser, appendAssistant, longText } from './helpers.ts'

function makeEnv(limit = 128000, windowFor?: (agent: Agent) => Promise<AcpWindow>): ToolEnvironment {
  return {
    kernel: createCore({}) as CompressionCore,
    store: new AcpStateStore(),
    modelContextLimit: limit,
    userVerbatimKeep: 1,
    // Engine-level defaults (src/index.ts DEFAULT_CONFIG): the nudge line the
    // human panel reports must match what the engine actually ships.
    nudgeMaxContextLimitPct: 0.7,
    nudgeEmergencyThresholdPct: 0.85,
    compressCallIdsToHide: new Set(),
    ...(windowFor === undefined ? {} : { windowFor }),
  }
}

/** A session with `count` alternating user/assistant text messages inside one open turn. */
function buildSession(count: number): Session {
  const session = Session.create('test-session')
  appendTurn(session, 1)
  for (let index = 0; index < count; index += 1) {
    if (index % 2 === 0) appendUser(session, longText('msg', index))
    else appendAssistant(session, longText('reply', index), 1, index)
  }
  return session
}

function fakeAgent(session: Session): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'test-provider', model: 'test-model' },
    ctx: new Context(),
  } as unknown as Agent
}

async function runAcp(env: ToolEnvironment, agent: Agent, rawInput: string): Promise<string> {
  const command = acpCommand(env)
  const result = await command.handler({
    commandId: 'cmd-test' as never,
    agent,
    rawInput,
    signal: new AbortController().signal,
  } as never)
  assert.equal(result.kind, 'success')
  return (result as { text: string }).text
}

test('M4: the registered slash command is named acp-prune (not the ACP-colliding bare "acp")', () => {
  // Issue #154: DSH reserves the bare name "acp" for its Agent Client Protocol,
  // so pin the registered name to "acp-prune" — a revert to "acp" must fail loudly.
  const command = acpCommand(makeEnv(128000))
  assert.equal(command.name, 'acp-prune')
  assert.notEqual(command.name, 'acp')
})

test('M4: /acp-prune status reports nudge arbitration + distance to next nudge (idle)', async () => {
  const env = makeEnv(128000)
  const session = buildSession(12)
  const text = await runAcp(env, fakeAgent(session), '')

  assert.ok(text.includes('ACP status — session test-session'), 'header line')
  assert.ok(text.includes('estimated context:'), 'context line')
  assert.ok(text.includes('context window: 128000'), 'window line')
  // The nudge line is the human-side window into kernel arbitration (pi-aligned).
  assert.match(text, /\n  nudge: idle — /, 'nudge line with kernel reason')
  assert.match(text, /\n  next nudge: ~[\d,]+ tokens to go \(usage \d+% → 70% line\)/, 'distance line uses the engine nudge line (70%)')
})






test('M4: /acp-prune status flags a failed window probe with a restart hint (issue #63)', async () => {
  // A gateway that discloses no window (probeFailed) keeps the 128K fallback
  // for the process lifetime — the panel must say so, or the operator can't
  // tell why pressure looks wrong (the issue #63 false-emergency scenario).
  const env = makeEnv(128000, async () => ({
    limit: DEFAULT_CONTEXT_WINDOW,
    source: 'default' as const,
    provider: 'test-provider',
    model: 'test-model',
    probeFailed: true,
  }))
  const session = buildSession(12)
  const text = await runAcp(env, fakeAgent(session), 'status')

  assert.match(text, /context window: 128000 \(default \(auto-detection failed — see \/acp-prune config\)\)/, 'window line labels the failure')
  assert.match(text, /window auto-detection failed — using the 128000 fallback \(change modelContextLimit or autoModelContextLimit via \/acp-prune config — or restart — to re-probe/, 'probe-failure hint line with re-probe guidance')
})

test('M4: /acp-prune status shows no probe-failure hint when the probe succeeds', async () => {
  const env = makeEnv(128000, async () => ({
    limit: 1000000,
    source: 'auto' as const,
    provider: 'test-provider',
    model: 'test-model',
  }))
  const session = buildSession(12)
  const text = await runAcp(env, fakeAgent(session), 'status')

  assert.match(text, /context window: 1000000 \(auto-detected from test-provider\/test-model\)/, 'successful probe shows the auto window')
  assert.ok(!text.includes('auto-detection failed'), 'no probe-failure hint when the probe succeeds')
})

test('M4: /acp-prune compress stamps the summary with the LIVE route, not stale agent.options', async () => {
  // Same stale-route read as the window cap: /acp-prune compress priced the
  // summary's provenance off agent.options, which points at the route the
  // session just left after a mid-session model switch.
  const env = makeEnv(128000)
  const session = buildSession(12)
  session.append('request/context', { provider: 'live-provider', model: 'live-model' })
  // seq 2 is the first assistant row (seq 1 is a user turn — every real user
  // turn is a hard barrier now, so the span starts after it).
  await runAcp(env, fakeAgent(session), 'compress 2 2 Authentication system: JWT access tokens with 15 minute expiry, refresh tokens in Redis with 30 day TTL.')

  const summaryEvent = session.snapshotEvents().find((event) => event.type === 'compaction/summary')
  assert.ok(summaryEvent, 'compaction/summary landed')
  assert.equal((summaryEvent.data as { provider?: string }).provider, 'live-provider', 'the summary carries the LIVE provider')
  assert.equal((summaryEvent.data as { model?: string }).model, 'live-model', 'the summary carries the LIVE model')
})
