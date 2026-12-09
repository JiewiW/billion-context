/**
 * g5-governance.test.ts — B3 (structured loss-prevention basis: verified
 * readings) and nudge-guidance regression coverage.
 *
 * Post-review state (maintainer review of #132, 2026-09-11; updated 0.5.2):
 * - B3's `verifiedReadings` ride inside the rawOutput block-ledger payload
 *   (issue #141 discipline: NO top-level members on compaction/summary) and
 *   must stay readable back through `verifiedReadingsOf` AND through the raw
 *   payload decode itself.
 * - 0.5.2 REVERSED the B6 "slim nudge" decision: the B6 premise (guidance lives
 *   in the one-shot system prompt, so repeating it in every nudge is waste)
 *   failed in long flash-model sessions — the fixed-prefix system prompt gets
 *   diluted after hundreds of steps and T2/T3 escalation stops being honored.
 *   HOW TO COMPRESS now rides in EVERY nudge, the only channel that fires at
 *   the exact moment a compression decision is needed. Assertions pin REAL
 *   rendered nudge substrings, not round-trips through the same constants.
 * - All log access goes through the seam API (`sessionEventsOf` /
 *   `eventAtOf`) — dsh-session 0.1.5 exposes no `.events` getter.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '@deepseek-ai/dsh-session'
import { runCompactionTransaction, readCompactionSummary, verifiedReadingsOf, type CompactionTransactionInput } from '../src/region.ts'
import { compressParameters } from '../src/tools.ts'
import { buildNudgeText } from '../src/nudge.ts'
import type { NudgeDecision } from 'acp-kernel'
import { ACP_SYSTEM_PROMPT } from '../src/system-prompt.ts'
import { DEFAULT_PROMPTS, resolvePrompts } from '../src/prompts.ts'
import { decodeAcpBlockLedger } from '../src/block-ledger.ts'
import { eventAtOf, sessionEventsOf } from '../src/session-events.ts'
import { buildTextSession, wholeSurfaceRangeView } from './helpers.ts'

const tx = (session: Session, extra: Partial<CompactionTransactionInput> = {}) => runCompactionTransaction(session, {
  start: 1,
  end: 4,
  shadowedSeqs: [1, 2, 3, 4],
  summary: [{ type: 'text', text: 'Summary with enough detail.' }],
  shadowedTokenCount: 100,
  provider: 'p',
  model: 'm',
  ...extra,
})

test('B3-1 已绿验收读数结构化落盘：存进 rawOutput ledger 载荷，读面可读回', () => {
  const session = buildTextSession(6)
  const { seqs } = tx(session, { verifiedReadings: ['t0-fastpath 8/8 绿', '闭环侧 400/400 绿'] })
  const event = eventAtOf(session, seqs[1]!)!
  assert.equal(event.type, 'compaction/summary')
  assert.deepEqual([...verifiedReadingsOf(event)], ['t0-fastpath 8/8 绿', '闭环侧 400/400 绿'])
  const decoded = decodeAcpBlockLedger(readCompactionSummary(event).rawOutput)
  assert.deepEqual([...(decoded.verifiedReadings ?? [])], ['t0-fastpath 8/8 绿', '闭环侧 400/400 绿'])
  assert.equal(Object.hasOwn(event.data, 'verifiedReadings'), false, '#141 纪律：verifiedReadings 不得是顶层成员')
})

test('B3-2 缺位=不写键、读面空数组（绝不抛）', () => {
  const session = buildTextSession(6)
  const { seqs } = tx(session)
  const event = eventAtOf(session, seqs[1]!)!
  assert.equal(Object.hasOwn(event.data, 'verifiedReadings'), false, '缺位不写键（round-trip 纪律）')
  assert.deepEqual(verifiedReadingsOf(event), [])
})

test('B3-3 非摘要事件读面防御：空数组而非抛', () => {
  const session = buildTextSession(2)
  const nonSummary = sessionEventsOf(session)[0]!
  assert.deepEqual(verifiedReadingsOf(nonSummary), [])
})

test('G2-1 nudge 带 imperative 框 + 上下文分解', () => {
  const session = buildTextSession(12)
  const decision: NudgeDecision = {
    shouldInject: true,
    reason: 'probe',
    compressibleRanges: [],
    tierTargetBlocks: [],
    contextUsage: 0.5,
    tier: null,
    breakdown: { usage: 0.5, growth: 0, growthReference: 0, effectiveThreshold: 0, nudgeGrowthTokens: 50000, growthFloor: 20000, currentTokens: 50000, referenceTokens: 50000 } as never,
    contextBreakdown: { system: 1000, tool: 2000, summaries: 0, code: 0, text: 3000 },
  } as never
  const text = buildNudgeText(decision, false, session, wholeSurfaceRangeView(session))
  assert.match(text, /COMPRESSION REQUIRED/, '仍保留「该压缩了」的 imperative 框')
  assert.ok(text.includes('Context breakdown:'), 'nudge 仍带上下文分解行')
})

test('G2-2 HOW TO COMPRESS 指导随每条 nudge 注入（0.5.2 恢复，长会话 flash 模型需要）', () => {
  assert.ok(ACP_SYSTEM_PROMPT.includes('HOW TO COMPRESS'), '系统提示仍保留压缩规则')
  const session = buildTextSession(12)
  const decision: NudgeDecision = {
    shouldInject: true,
    reason: 'probe',
    compressibleRanges: [],
    tierTargetBlocks: [],
    contextUsage: 0.5,
    tier: null,
    breakdown: { usage: 0.5, growth: 0, growthReference: 0, effectiveThreshold: 0, nudgeGrowthTokens: 50000, growthFloor: 20000, currentTokens: 50000, referenceTokens: 50000 } as never,
    contextBreakdown: { system: 1000, tool: 2000, summaries: 0, code: 0, text: 3000 },
  } as never
  const text = buildNudgeText(decision, false, session, wholeSurfaceRangeView(session))
  assert.match(text, /COMPRESSION REQUIRED/, 'nudge 仍带 imperative 压缩框')
  assert.ok(text.includes('HOW TO COMPRESS'), '压缩指导已随 nudge 注入')
  assert.ok(text.includes('KEEP VERBATIM'), 'HOW TO COMPRESS 的核心规则段完整出现')
  // 哲学段仍只在系统提示里（生效模板不含 {philosophy}），nudge 不必复读
  assert.equal(text.includes('Compression Philosophy:'), false, '哲学段不复读（仅指导规则段跟随 nudge）')
})

test('G2-4 模板路径（宿主覆盖任一 nudge 槽）同样带指引段', () => {
  const session = buildTextSession(12)
  const prompts = resolvePrompts({ nudge: { tip: '自定义尾注' } })
  const text = buildNudgeText({ shouldInject: true, reason: 'probe', compressibleRanges: [], tierTargetBlocks: [], contextUsage: 0.5, tier: null, contextBreakdown: { system: 1000, tool: 2000, summaries: 0, code: 0, text: 3000 } } as never, false, session, wholeSurfaceRangeView(session), prompts)
  assert.ok(text.includes('HOW TO COMPRESS'), '模板路径也带压缩指导')
  assert.ok(text.includes('自定义尾注'), '宿主自定义槽位仍生效')
})

test('B6-3 默认模板不再内嵌 {philosophy}，但 systemPrompt 覆盖通道仍认它', () => {
  assert.equal(DEFAULT_PROMPTS.nudge.normal.includes('{philosophy}'), false, 'nudge 正文模板不含 {philosophy}')
  assert.equal(DEFAULT_PROMPTS.nudge.emergency.includes('{philosophy}'), false)
  const custom = resolvePrompts({ systemPrompt: '自定义提示\n{philosophy}' })
  assert.ok(custom.systemPromptTemplate.includes('{philosophy}'), 'systemPrompt 的 {philosophy} 占位仍合法（覆盖能力不回收）')
})

// 独立复核（2026-09-08 重载后活体核验）发现：B3-1/B3-2 只经 region.ts 的
// runCompactionTransaction 验证，绕过了工具的参数 schema 闸。而
// compressParameters.content.items 声明了 additionalProperties:false 却没列出
// verifiedReadings → 实调用被 schema 闸拒收
// （`invalid arguments: "content[0].verifiedReadings" is not a declared property`），
// 结构化字段在模型工具面上不可达。此例锁住「声明面必须暴露该字段」，
// 同时锁住 additionalProperties 仍为 false（不放宽未知字段）。
test('B3-4 工具面可达：compress 参数 schema 必须声明 verifiedReadings', () => {
  const items = compressParameters.content.items
  assert.equal(items.additionalProperties, false, '未知字段仍应被拒（不靠放宽 additionalProperties 修）')
  const prop = items.properties.verifiedReadings
  assert.ok(prop, 'content[].verifiedReadings 必须在声明里，否则 schema 闸会拒收合法调用')
  assert.equal(prop.type, 'array')
  assert.equal(prop.items.type, 'string')
  assert.ok(prop.description.length > 0, '声明面需带说明，模型才知道该字段存在')
  assert.ok(DEFAULT_PROMPTS.tools.compress.includes('verifiedReadings'), '工具描述同样要提到该字段')
})
