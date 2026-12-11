#!/usr/bin/env node
/**
 * analyze-compressibility.mjs — 会话轨迹的「注入帧可压缩性」机械分析器
 *
 * 这个脚本把调查 billion-context 压缩收益衰减时用到的全部量化指标固化成程序：
 * 不再需要临时写 probe.mjs，也不再需要模型逐轮解释数字。输出是一份带 schema
 * 版本号的格式化 JSON，供人/agent 直接阅读（尚未接入设置面板——设置页的
 * 「上下文压缩 (ACP)」标签页只编辑白名单，不跑分析）。
 *
 * 设计边界（有意为之）：
 *   - 纯机械：只做字符统计、集合运算、前缀比较。不调用 LLM，不做语义推断。
 *   - 不判「应该压什么」：只给出「如果按 X 判据，可压体积会是多少」的度量。
 *     真正的取舍（例如累积性知识帧是否该压）留给读这份 JSON 的 agent/人。
 *   - 不做自包含性自动推断（用户已明确否决把该判据作为运行时行为），
 *     但 uniqueInfoRatio 仍会算出来并作为「参考信号」输出——
 *     它是人阅读时最有用的一个数，只是不参与自动判定。
 *
 * 用法：
 *   node scripts/analyze-compressibility.mjs <session.jsonl> [-o out.json]
 *   node scripts/analyze-compressibility.mjs <session.jsonl> --pretty
 *
 * 退出码：0 成功；2 参数/文件错误；3 无可用 user/message 事件。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 输出 schema 版本。字段一旦有破坏性变更必须递增，下游消费方据此判断能否读。 */
const SCHEMA_VERSION = 1

/** 默认输出文件名后缀。 */
const DEFAULT_OUT_SUFFIX = '.compressibility.json'

// ─────────────────────────────────────────────────────────────────────────────
// 参数解析
// ─────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { input: undefined, output: undefined, pretty: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--pretty') args.pretty = true
    else if (a === '-o' || a === '--output') args.output = argv[++i]
    else if (a === '-h' || a === '--help') args.help = true
    else if (!args.input) args.input = a
  }
  return args
}

const HELP = `analyze-compressibility.mjs — 会话轨迹注入帧可压缩性分析

用法：
  node scripts/analyze-compressibility.mjs <session.jsonl> [-o out.json] [--pretty]

参数：
  <session.jsonl>   DSH 会话轨迹文件（每行一个 JSON 事件）
  -o, --output      输出路径；缺省为 <input>.compressibility.json
  --pretty          缩进输出（人读用；面板消费请用默认紧凑格式）
  -h, --help        显示本帮助

输出：schemaVersion ${SCHEMA_VERSION} 的 JSON，含逐帧族的量化指标与判定建议。`

// ─────────────────────────────────────────────────────────────────────────────
// 归一化与向量化（判定口径必须稳定，否则跨会话的数字不可比）
// ─────────────────────────────────────────────────────────────────────────────

/** 折叠所有空白为单空格并去首尾——前缀比较、指纹比较都基于这个形态。 */
const normalize = (s) => s.replace(/\s+/g, ' ').trim()

/**
 * 词集合。分隔符与 billion-context 的语义行切分口径保持独立：
 * 这里要的是「字面重合度」，不是「语义行包含」。
 */
function tokenSet(text) {
  return new Set(
    normalize(text)
      .toLowerCase()
      .split(/[\s,.;:!?()[\]{}<>/\\|`"'=+\-*#]+/)
      .filter((w) => w.length > 1),
  )
}

/** Jaccard 相似度。空集返回 0（不把「两条都空」算成相同）。 */
function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

/** 一组文本的最长公共前缀长度（按归一化形态）。 */
function longestCommonPrefix(texts) {
  const list = texts.map(normalize)
  if (list.length === 0) return 0
  let prefix = list[0]
  for (const t of list.slice(1)) {
    let i = 0
    while (i < prefix.length && i < t.length && prefix[i] === t[i]) i++
    prefix = prefix.slice(0, i)
    if (!prefix) break
  }
  return prefix.length
}

/**
 * 语义行切分——用于 uniqueInfoRatio 这个参考信号。
 *
 * 为什么按句末标点 + 换行切：注入帧的「一条信息」通常是「一句提醒」或
 * 「一个 bullet」。逐字比较会把「步骤 87 → 步骤 101」这种数字变化算成
 * 全新信息，切行后这类模板骨架才能正确归并。
 */
function semanticLines(text) {
  return new Set(
    normalize(text)
      .split(/(?<=[。！？\n])/)
      .map((x) => x.trim())
      .filter((x) => x.length > 3),
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// 会话事件读取
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 逐行解析 JSONL。坏行跳过并计数——会话文件可能被截断（进程被杀），
 * 整体失败会让一份 40MB 的日志完全没法分析。
 */
function readSession(file) {
  const raw = fs.readFileSync(file, 'utf8')
  const events = []
  let badLines = 0
  let lineNo = 0
  for (const line of raw.split('\n')) {
    lineNo++
    if (!line.trim()) continue
    try {
      events.push({ lineNo, event: JSON.parse(line) })
    } catch {
      badLines++
    }
  }
  return { events, badLines, totalLines: lineNo }
}

/** 从一个 user/message 事件抽出 (source, text) 二元。text 取所有 text block 的拼接。 */
function userMessageOf(entry) {
  const { event } = entry
  if (event?.type !== 'user/message') return undefined
  const data = event.data ?? {}
  const content = Array.isArray(data.content) ? data.content : []
  let text = ''
  let imageCount = 0
  let fileCount = 0
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text
    else if (block?.type === 'image') imageCount++
    else if (block?.type === 'file') fileCount++
  }
  return {
    seq: event.seq,
    source: data.source ?? {},
    text,
    imageCount,
    fileCount,
  }
}

/**
 * 归族键。
 *
 * 关键设计：**不按插件名归族**。实测 plugin:billion-context 的 13 条帧里
 * {kind} 与 {form,kind} 两种形状并存，且 [ACP-STATE] 与 "Compressed N block(s)"
 * 是完全不同的语义——同一插件名下可以承载多种帧。三元键把语义面也纳入，
 * 才能让 form 判定落在正确的粒度上。
 */
function familyKeyOf(source) {
  const kind = typeof source.kind === 'string' ? source.kind : '(no-kind)'
  const plugin = typeof source.plugin === 'string' ? source.plugin : '-'
  const form = typeof source.form === 'string' ? source.form : '(none)'
  return { kind, plugin, form, key: `${kind} | ${plugin} | ${form}` }
}

// ─────────────────────────────────────────────────────────────────────────────
// 核心度量
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 单族统计。
 *
 * uniqueInfoRatio 的口径：把族内除最新一条以外的所有行并入一个集合，
 * 扣除已被最新一条覆盖的部分，剩余「只存在于旧帧」的行占全部旧帧行的比例。
 * 高 = 旧帧承载不可重建的信息（不该丢）；低 = 只是模板重述（可丢）。
 */
function analyzeFamily(frames) {
  const texts = frames.map((f) => f.text)
  const normalized = texts.map(normalize)
  const uniqueTexts = new Set(normalized)
  const chars = texts.reduce((s, t) => s + t.length, 0)

  // 相邻 Jaccard
  const adjacentSims = []
  for (let i = 1; i < texts.length; i++) {
    adjacentSims.push(jaccard(tokenSet(texts[i - 1]), tokenSet(texts[i])))
  }
  const avgSim = adjacentSims.length
    ? adjacentSims.reduce((s, x) => s + x, 0) / adjacentSims.length
    : 0
  const maxSim = adjacentSims.length ? Math.max(...adjacentSims) : 0

  // 前缀稳定性：固定骨架的帧前缀长，逐条变化的帧前缀 0
  const lcp = longestCommonPrefix(texts)
  const prefixUnique = new Set(normalized.map((t) => t.slice(0, 120))).size

  // uniqueInfoRatio（参考信号，不参与自动判定）
  let ratio = null
  if (frames.length >= 2) {
    const newestLines = semanticLines(frames[frames.length - 1].text)
    const seen = new Set(newestLines)
    let novel = 0
    let redundant = 0
    for (let i = frames.length - 2; i >= 0; i--) {
      for (const line of semanticLines(frames[i].text)) {
        if (seen.has(line)) redundant++
        else {
          novel++
          seen.add(line)
        }
      }
    }
    const total = novel + redundant
    ratio = total === 0 ? null : novel / total
  }

  return {
    messages: frames.length,
    chars,
    uniqueTexts: uniqueTexts.size,
    adjacentJaccard: { avg: round4(avgSim), max: round4(maxSim) },
    longestCommonPrefix: lcp,
    uniquePrefix120: prefixUnique,
    uniqueInfoRatio: ratio === null ? null : round4(ratio),
    media: {
      images: frames.reduce((s, f) => s + f.imageCount, 0),
      files: frames.reduce((s, f) => s + f.fileCount, 0),
    },
  }
}

const round4 = (x) => Math.round(x * 10000) / 10000

/**
 * 重注节奏：每 turn 条数分布 + 帧间 seq 间隔的变异系数。
 *
 * CV 低 = 固定节奏重注（心跳/状态类，压了必回来）；CV 高 = 事件驱动。
 * 这是唯一能独立于插件名区分「状态帧」与「知识帧」的机械信号。
 */
function analyzeCadence(frames, turnStarts) {
  const perTurn = {}
  for (const f of frames) {
    let turn = 0
    for (const t of turnStarts) {
      if (t.seq <= f.seq) turn = t.turn
      else break
    }
    perTurn[turn] = (perTurn[turn] ?? 0) + 1
  }
  const gaps = []
  for (let i = 1; i < frames.length; i++) gaps.push(frames[i].seq - frames[i - 1].seq)
  let avgGap = null
  let sdGap = null
  let cv = null
  if (gaps.length > 0) {
    avgGap = gaps.reduce((s, x) => s + x, 0) / gaps.length
    sdGap = Math.sqrt(gaps.reduce((s, x) => s + (x - avgGap) ** 2, 0) / gaps.length)
    cv = avgGap === 0 ? null : sdGap / avgGap
  }
  return {
    perTurn,
    turnsSeen: Object.keys(perTurn).length,
    gap: {
      avg: avgGap === null ? null : Math.round(avgGap),
      sd: sdGap === null ? null : Math.round(sdGap),
      max: gaps.length ? Math.max(...gaps) : null,
      cv: cv === null ? null : round4(cv),
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 判定建议（机械、可复现，不含语义推断）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 三层判定的**机械形态**。
 *
 * 第 1 层 form 语义表：这是唯一在运行时真正生效的判据，词汇表以
 * docs/form-spec.md 为准，恰好三个值，未声明的按 protected 处理。
 * 表外的 form 值不猜——fall through 到 unknown-form 并保守按屏障处理。
 *
 * 第 2 层用户白名单：由设置面板（client.js 的「上下文压缩 (ACP)」标签页）
 * 写入，脚本不读宿主配置，因此这里只输出「该插件尚未被 form 覆盖」这样的
 * 建议，不臆造白名单内容。
 */
const FORM_COMPRESSIBLE = new Set(['all'])
const FORM_LATEST = new Set(['latest'])
const FORM_BARRIER = new Set(['protected'])

function suggest(family) {
  const { kind, plugin, form } = family
  // 引擎自身产物：checkpoint 是压缩结果，判定不归属 form 生态
  if (kind === 'compact-checkpoint') {
    return {
      verdict: 'barrier',
      layer: 'engine-internal',
      reason: '压缩产物节点，由引擎的 checkpoint 判定处理，不走 form 生态',
    }
  }
  if (form === '(none)') {
    return {
      verdict: 'barrier',
      layer: 'unknown-no-form',
      reason: plugin === '-'
        ? '无 source.form 且非插件注入（宿主直发 kind），保守按屏障处理'
        : `插件 ${plugin} 未声明 source.form；建议该插件接入规范，或由用户在设置面板手动白名单`,
    }
  }
  if (FORM_COMPRESSIBLE.has(form)) {
    return {
      verdict: 'compressible',
      layer: 'form-table',
      reason: 'form="all"：每一帧都是可重建的，包括最新一帧',
    }
  }
  if (FORM_LATEST.has(form)) {
    return {
      verdict: 'compressible',
      layer: 'form-table',
      reason: 'form="latest"：同族只保留最新一帧，更旧的帧可压（最新帧运行时受保护）',
    }
  }
  if (FORM_BARRIER.has(form)) {
    return {
      verdict: 'barrier',
      layer: 'form-table',
      reason: 'form="protected"：producer 声明压掉会丢信息',
    }
  }
  return {
    verdict: 'barrier',
    layer: 'unknown-form',
    reason: `form="${form}" 不在语义表内，保守按屏障处理；需扩充规范或手动归类`,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(HELP)
    return 0
  }
  if (!args.input) {
    console.error('错误：缺少输入文件。\n')
    console.error(HELP)
    return 2
  }
  const inputPath = path.resolve(args.input)
  if (!fs.existsSync(inputPath)) {
    console.error(`错误：文件不存在 ${inputPath}`)
    return 2
  }

  const { events, badLines, totalLines } = readSession(inputPath)

  // turn 边界（cadence 分析需要）
  const turnStarts = []
  for (const { event } of events) {
    if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') {
      turnStarts.push({ turn: event.data.turn, seq: event.seq })
    }
  }
  turnStarts.sort((a, b) => a.seq - b.seq)

  // 收集全部 user/message 并按三元键归族
  const families = new Map()
  let totalUserMessages = 0
  for (const entry of events) {
    const msg = userMessageOf(entry)
    if (!msg) continue
    totalUserMessages++
    const fam = familyKeyOf(msg.source)
    if (!families.has(fam.key)) {
      families.set(fam.key, { ...fam, frames: [] })
    }
    families.get(fam.key).frames.push(msg)
  }

  if (totalUserMessages === 0) {
    console.error('错误：该会话没有任何 user/message 事件，无法分析。')
    return 3
  }

  // 逐族分析 + 汇总
  const rows = []
  for (const fam of families.values()) {
    fam.frames.sort((a, b) => a.seq - b.seq)
    const metrics = analyzeFamily(fam.frames)
    const cadence = analyzeCadence(fam.frames, turnStarts)
    const advice = suggest(fam)
    rows.push({
      key: fam.key,
      kind: fam.kind,
      plugin: fam.plugin,
      form: fam.form,
      ...metrics,
      cadence,
      suggestion: advice,
    })
  }
  // 体积降序：读者先看到真正占地方的
  rows.sort((a, b) => b.chars - a.chars)

  const totalChars = rows.reduce((s, r) => s + r.chars, 0)
  const compressibleChars = rows
    .filter((r) => r.suggestion.verdict === 'compressible')
    .reduce((s, r) => s + r.chars, 0)
  const barrierChars = totalChars - compressibleChars

  // form 取值分布——这是判断「生态铺开到什么程度」的核心视图
  const formDistribution = {}
  for (const r of rows) {
    if (!formDistribution[r.form]) {
      formDistribution[r.form] = { families: 0, messages: 0, chars: 0 }
    }
    const d = formDistribution[r.form]
    d.families++
    d.messages += r.messages
    d.chars += r.chars
  }

  const result = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    generator: 'billion-context/scripts/analyze-compressibility.mjs',
    input: {
      path: inputPath,
      bytes: fs.statSync(inputPath).size,
      lines: totalLines,
      badLines,
    },
    summary: {
      userMessages: totalUserMessages,
      families: rows.length,
      totalChars,
      compressibleChars,
      compressibleRatio: totalChars ? round4(compressibleChars / totalChars) : 0,
      barrierChars,
      turns: turnStarts.length,
    },
    formDistribution,
    families: rows,
    notes: [
      'uniqueInfoRatio 是参考信号：高表示旧帧承载不可由最新帧重建的信息（不该压），低表示模板重述（可压）。它不参与 suggestion 的机械判定。',
      'cadence.gap.cv 低 = 固定节奏重注（状态/心跳类）；高 = 事件驱动新增。',
      'suggestion 只覆盖 form 语义表与引擎内部判定；用户白名单在宿主配置中，脚本不读取。',
      '本文件可整份交给 agent 做 LLM 层解读，脚本本身不做语义推断。',
    ],
  }

  const outPath = args.output
    ? path.resolve(args.output)
    : `${inputPath}${DEFAULT_OUT_SUFFIX}`
  const json = args.pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result)
  fs.writeFileSync(outPath, json, 'utf8')

  // 人读摘要打到 stderr，stdout 保持干净（便于管道）
  console.error(`已分析 ${inputPath}`)
  console.error(`  事件 ${totalLines} 行（坏行 ${badLines}），user/message ${totalUserMessages} 条，帧族 ${rows.length} 个`)
  console.error(`  总字符 ${totalChars}，按 form 表可压 ${compressibleChars}（${(result.summary.compressibleRatio * 100).toFixed(1)}%）`)
  console.error(`  结果已写入 ${outPath}`)
  return 0
}

process.exit(main())
