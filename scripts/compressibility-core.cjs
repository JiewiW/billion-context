/**
 * compressibility-core.js — 会话轨迹「注入帧可压缩性」分析的纯算法核心。
 *
 * 这份文件是命令行脚本 (analyze-compressibility.mjs) 与 web 设置面板
 * (client.js) 共享的唯一算法源，保证两边算出的数字逐位一致。
 *
 * 设计边界（有意为之，见 docs/form-spec.md）：
 *   - 纯机械：只做字符统计、集合运算、前缀比较。不调用 LLM，不做语义推断。
 *   - 不判「应该压什么」：只给出「按 form 语义表，可压体积会是多少」的度量。
 *   - uniqueInfoRatio 只作参考信号输出，不参与自动判定。
 *
 * 模块形态：UMD-like。Node 侧 module.exports；浏览器侧挂到
 * globalThis.CompressibilityCore。不依赖任何 node 内置模块。
 */
;(function (root, factory) {
  var api = factory()
  // 浏览器（无 module）只挂全局；Node（有 module.exports）两者都设，便于复用。
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api
  } else if (root) {
    root.CompressibilityCore = api
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  /** 输出 schema 版本。字段破坏性变更时必须递增。 */
  var SCHEMA_VERSION = 2

  /** form 语义表（docs/form-spec.md）：只有三值，未声明按 protected。 */
  var FORM_FOLDABLE = { all: true, latest: true }
  var FORM_BARRIER = { protected: true }

  /**
   * 运行时审计表（src/messages.ts）——form 之外的"按身份豁免"通道。
   * 分析器必须与运行时逐条对齐，否则会把引擎实际可压的族报成屏障、把引擎
   * 实际保护的用户帧报成可压。这些表是纯名单，不引入任何语义推断。
   */
  var METADATA_PLUGINS = { 'acp-nudge': true, 'dsh-proactive-compaction': true, 'billion-context': true }
  var REAL_CONTENT_PLUGINS = {
    '@deepseek-ai/dsh-system-prompt': true,
    'user-approval': true,
    'tools-ptc': true,
  }
  var REAL_CONTENT_KINDS = { 'runtime-context': true, 'ptc-mode': true, 'time-context': true }
  /**
   * 宿主状态快照通道（src/messages.ts:SNAPSHOT_CONTENT_KINDS / isHostSnapshotRow）：
   * 最新可见一份被运行时守卫（宿主在该 retained 行被替换时重贴快照），旧副本可折叠。
   */
  var SNAPSHOT_KINDS = { 'runtime-context': true, 'time-context': true }
  var AUDITED_RELAY_KINDS = { 'subagent-report': true, 'subagent-settled': true }
  var HOST_INSTRUCTION_KINDS = { 'agent-instructions': true, 'skill-catalog': true, 'compact-basic': true }

  /**
   * 运行时唯一认可的三值契约（src/messages.ts:749 FORM_TAGS / formTagOf）。
   * notice/snapshot/catalog/instructions 等是 producer 的历史拼写，引擎有意
   * 不认（messages.ts:735-739）。
   */
  var RUNTIME_RECOGNIZED = { all: true, latest: true, protected: true }

  /** 不看 form 也认的身份通道：metadata / real-content / 宿主策略 / 转述 / 用户。 */
  function auditedByRuntime(kind, plugin) {
    if (plugin === '-') plugin = undefined
    if (kind === 'compact-checkpoint') return true
    if (plugin !== undefined && METADATA_PLUGINS[plugin]) return true
    if (plugin !== undefined && REAL_CONTENT_PLUGINS[plugin]) return true
    if (HOST_INSTRUCTION_KINDS[kind]) return true
    if (REAL_CONTENT_KINDS[kind] || AUDITED_RELAY_KINDS[kind]) return true
    if (kind === 'user' || kind === '(no-kind)') return true
    return false
  }

  function runtimeRecognitionOf(family) {
    if (RUNTIME_RECOGNIZED[family.form]) return 'recognized'
    var audited = auditedByRuntime(family.kind, family.plugin)
    if (family.form === '(none)') return audited ? 'audited' : 'absent'
    return audited ? 'audited' : 'unrecognized-legacy-form'
  }

  /** 复刻 src/messages.ts 的 sourcePluginOf：V3 wrapper 与 V4 `plugin:<name>` 同表。 */
  function sourcePluginOf(source) {
    if (!source) return undefined
    var kind = typeof source.kind === 'string' ? source.kind : ''
    if (kind === 'plugin') return typeof source.plugin === 'string' && source.plugin ? source.plugin : undefined
    if (kind.indexOf('plugin:') === 0 && kind.length > 7) return kind.slice(7)
    if (typeof source.plugin === 'string' && source.plugin) return source.plugin
    return undefined
  }

  /**
   * 复刻运行时 classifySurfaceEventRaw（user/message 分支）+ 投影 provenance，
   * 输出分析器使用的五类：
   *   checkpoint   —— 压缩产物节点（引擎内部）
   *   metadata     —— 引擎自写元数据（可折叠）
   *   real-content —— 宿主真实内容通道（可折叠）
   *   real-user    —— 真实用户消息（内核原文保护，无窗口）
   *   instruction  —— 屏障
   */
  function runtimeClassOf(family) {
    var kind = family.kind
    var plugin = family.plugin
    if (plugin === '-') plugin = undefined
    var form = family.form
    if (kind === 'compact-checkpoint') return 'checkpoint'
    if (plugin !== undefined && METADATA_PLUGINS[plugin]) return 'metadata'
    if (plugin !== undefined && REAL_CONTENT_PLUGINS[plugin]) return 'real-content'
    if (kind === '(no-kind)' || kind === 'user') {
      return family.hasSkillCatalogMarker ? 'instruction' : 'real-user'
    }
    if (kind === 'plugin' || plugin !== undefined) {
      return FORM_FOLDABLE[form] ? 'real-content' : 'instruction'
    }
    if (HOST_INSTRUCTION_KINDS[kind]) return 'instruction'
    if (REAL_CONTENT_KINDS[kind] || AUDITED_RELAY_KINDS[kind]) return 'real-content'
    if (FORM_FOLDABLE[form]) return 'real-content'
    return 'instruction'
  }

  // ── 归一化与向量化 ──────────────────────────────────────────────────────────

  var normalize = function (s) { return s.replace(/\s+/g, ' ').trim() }

  function tokenSet(text) {
    var parts = normalize(text)
      .toLowerCase()
      .split(/[\s,.;:!?()[\]{}<>/\\|`"'=+\-*#]+/)
      .filter(function (w) { return w.length > 1 })
    var set = Object.create(null)
    for (var i = 0; i < parts.length; i++) set[parts[i]] = true
    return set
  }

  function jaccard(a, b) {
    var aKeys = Object.keys(a)
    if (aKeys.length === 0) return 0
    var bKeys = Object.keys(b)
    if (bKeys.length === 0) return 0
    var inter = 0
    for (var i = 0; i < aKeys.length; i++) if (b[aKeys[i]]) inter++
    var union = aKeys.length + bKeys.length - inter
    return union === 0 ? 0 : inter / union
  }

  function longestCommonPrefix(texts) {
    var list = texts.map(normalize)
    if (list.length === 0) return 0
    var prefix = list[0]
    for (var i = 1; i < list.length; i++) {
      var t = list[i]
      var j = 0
      while (j < prefix.length && j < t.length && prefix[j] === t[j]) j++
      prefix = prefix.slice(0, j)
      if (!prefix) break
    }
    return prefix.length
  }

  function semanticLines(text) {
    var seen = Object.create(null)
    var parts = normalize(text).split(/(?<=[。！？\n])/)
    for (var i = 0; i < parts.length; i++) {
      var x = parts[i].trim()
      if (x.length > 3) seen[x] = true
    }
    return Object.keys(seen)
  }

  var round4 = function (x) { return Math.round(x * 10000) / 10000 }

  // ── JSONL 解析（接受整段文本；node 与浏览器都走这里） ──────────────────────

  function parseSession(raw) {
    var events = []
    var badLines = 0
    var lineNo = 0
    var lines = raw.split('\n')
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i]
      lineNo++
      if (!line.trim()) continue
      try {
        events.push({ lineNo: lineNo, event: JSON.parse(line) })
      } catch (e) {
        badLines++
      }
    }
    return { events: events, badLines: badLines, totalLines: lineNo }
  }

  function userMessageOf(entry) {
    var event = entry.event
    if (!event || event.type !== 'user/message') return undefined
    var data = event.data || {}
    var content = Array.isArray(data.content) ? data.content : []
    var text = ''
    var imageCount = 0
    var fileCount = 0
    for (var i = 0; i < content.length; i++) {
      var block = content[i]
      if (block && block.type === 'text' && typeof block.text === 'string') text += block.text
      else if (block && block.type === 'image') imageCount++
      else if (block && block.type === 'file') fileCount++
    }
    return {
      seq: event.seq,
      source: data.source || {},
      text: text,
      imageCount: imageCount,
      fileCount: fileCount,
    }
  }

  function familyKeyOf(source) {
    var kind = typeof source.kind === 'string' ? source.kind : '(no-kind)'
    var plugin = sourcePluginOf(source)
    if (plugin === undefined) plugin = '-'
    var form = typeof source.form === 'string' ? source.form : '(none)'
    return { kind: kind, plugin: plugin, form: form, key: kind + ' | ' + plugin + ' | ' + form }
  }

  // ── 核心度量 ────────────────────────────────────────────────────────────────

  function analyzeFamily(frames) {
    var texts = frames.map(function (f) { return f.text })
    var normalized = texts.map(normalize)
    var uniq = Object.create(null)
    for (var i = 0; i < normalized.length; i++) uniq[normalized[i]] = true
    var chars = texts.reduce(function (s, t) { return s + t.length }, 0)

    var adjacentSims = []
    for (var j = 1; j < texts.length; j++) {
      adjacentSims.push(jaccard(tokenSet(texts[j - 1]), tokenSet(texts[j])))
    }
    var avgSim = adjacentSims.length
      ? adjacentSims.reduce(function (s, x) { return s + x }, 0) / adjacentSims.length
      : 0
    var maxSim = adjacentSims.length ? Math.max.apply(null, adjacentSims) : 0

    var lcp = longestCommonPrefix(texts)
    var prefixes = Object.create(null)
    for (var k = 0; k < normalized.length; k++) prefixes[normalized[k].slice(0, 120)] = true

    var ratio = null
    if (frames.length >= 2) {
      var newestLines = semanticLines(frames[frames.length - 1].text)
      var seen = Object.create(null)
      for (var n = 0; n < newestLines.length; n++) seen[newestLines[n]] = true
      var novel = 0
      var redundant = 0
      for (var m = frames.length - 2; m >= 0; m--) {
        var lines = semanticLines(frames[m].text)
        for (var q = 0; q < lines.length; q++) {
          if (seen[lines[q]]) redundant++
          else { novel++; seen[lines[q]] = true }
        }
      }
      var total = novel + redundant
      ratio = total === 0 ? null : novel / total
    }

    return {
      messages: frames.length,
      chars: chars,
      uniqueTexts: Object.keys(uniq).length,
      adjacentJaccard: { avg: round4(avgSim), max: round4(maxSim) },
      longestCommonPrefix: lcp,
      uniquePrefix120: Object.keys(prefixes).length,
      uniqueInfoRatio: ratio === null ? null : round4(ratio),
      media: {
        images: frames.reduce(function (s, f) { return s + f.imageCount }, 0),
        files: frames.reduce(function (s, f) { return s + f.fileCount }, 0),
      },
    }
  }

  function analyzeCadence(frames, turnStarts) {
    var perTurn = {}
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i]
      var turn = 0
      for (var t = 0; t < turnStarts.length; t++) {
        if (turnStarts[t].seq <= f.seq) turn = turnStarts[t].turn
        else break
      }
      perTurn[turn] = (perTurn[turn] || 0) + 1
    }
    var gaps = []
    for (var g = 1; g < frames.length; g++) gaps.push(frames[g].seq - frames[g - 1].seq)
    var avgGap = null
    var sdGap = null
    var cv = null
    if (gaps.length > 0) {
      avgGap = gaps.reduce(function (s, x) { return s + x }, 0) / gaps.length
      sdGap = Math.sqrt(gaps.reduce(function (s, x) { return s + (x - avgGap) * (x - avgGap) }, 0) / gaps.length)
      cv = avgGap === 0 ? null : sdGap / avgGap
    }
    return {
      perTurn: perTurn,
      turnsSeen: Object.keys(perTurn).length,
      gap: {
        avg: avgGap === null ? null : Math.round(avgGap),
        sd: sdGap === null ? null : Math.round(sdGap),
        max: gaps.length ? Math.max.apply(null, gaps) : null,
        cv: cv === null ? null : round4(cv),
      },
    }
  }

  function suggest(family) {
    var kind = family.kind
    var plugin = family.plugin
    var form = family.form
    var runtimeClass = runtimeClassOf(family)
    if (runtimeClass === 'checkpoint') {
      return {
        verdict: 'barrier', layer: 'engine-internal', runtimeClass: runtimeClass,
        reason: '压缩产物节点，由引擎的 checkpoint 判定处理，不走 form 生态',
      }
    }
    if (runtimeClass === 'instruction') {
      if (family.hasSkillCatalogMarker) {
        return {
          verdict: 'barrier', layer: 'skill-catalog', runtimeClass: runtimeClass,
          reason: '含 <available_skills> 标记：技能目录行，压掉会永久失去技能发现',
        }
      }
      if (HOST_INSTRUCTION_KINDS[kind]) {
        return {
          verdict: 'barrier', layer: 'host-policy', runtimeClass: runtimeClass,
          reason: '宿主策略行（' + kind + '），引擎无条件保护，form 声明也不能解除',
        }
      }
      if (FORM_BARRIER[form]) {
        return {
          verdict: 'barrier', layer: 'form-table', runtimeClass: runtimeClass,
          reason: 'form="protected"：producer 声明压掉会丢信息',
        }
      }
      if (form !== '(none)' && !RUNTIME_RECOGNIZED[form]) {
        return {
          verdict: 'barrier', layer: 'unknown-form', runtimeClass: runtimeClass,
          reason: 'form="' + form + '" 不在运行时三值契约内，且该 producer 不在运行时审计表——引擎按 protected 处理',
        }
      }
      return {
        verdict: 'barrier', layer: 'unknown-no-form', runtimeClass: runtimeClass,
        reason: plugin === '-'
          ? '无 source.form 且不在运行时审计表（宿主直发 kind），保守按屏障处理'
          : '插件 ' + plugin + ' 未声明可用 source.form，且不在运行时审计表；建议接入规范或由用户白名单',
      }
    }
    if (runtimeClass === 'real-user') {
      return {
        verdict: 'barrier', layer: 'user-verbatim', runtimeClass: runtimeClass,
        reason: '真实用户消息：内核原文保护没有窗口，所有真实用户消息都不可折叠（设计如此）',
      }
    }
    // metadata / real-content：运行时明确可折叠。
    if (plugin !== undefined && METADATA_PLUGINS[plugin]) {
      return {
        verdict: 'compressible', layer: 'runtime-audit', runtimeClass: runtimeClass,
        reason: '引擎自有元数据行（' + plugin + '），随所在段一起折叠',
      }
    }
    if (plugin !== undefined && REAL_CONTENT_PLUGINS[plugin]) {
      return {
        verdict: 'compressible', layer: 'runtime-audit', runtimeClass: runtimeClass,
        reason: '宿主真实内容通道（' + plugin + '），与 assistant 内容同等可折叠',
      }
    }
    if (REAL_CONTENT_KINDS[kind] || AUDITED_RELAY_KINDS[kind]) {
      if (SNAPSHOT_KINDS[kind] || form === 'snapshot') {
        return {
          verdict: 'compressible', layer: 'runtime-audit', runtimeClass: runtimeClass,
          reason: '宿主状态快照（' + (SNAPSHOT_KINDS[kind] ? kind : form) + '）：最新可见一份受保护（宿主在该 retained 行被替换时重贴快照），旧副本可折叠',
        }
      }
      return {
        verdict: 'compressible', layer: 'runtime-audit', runtimeClass: runtimeClass,
        reason: '运行时审计 kind（' + kind + '），与 assistant 内容同等可折叠',
      }
    }
    if (FORM_FOLDABLE[form]) {
      return {
        verdict: 'compressible', layer: 'form-table', runtimeClass: runtimeClass,
        reason: form === 'all'
          ? 'form="all"：每一帧都可重建，包括最新一帧'
          : 'form="latest"：同族只保留最新一帧，旧帧可压（最新帧运行时受保护）',
      }
    }
    return {
      verdict: 'barrier', layer: 'unknown-form', runtimeClass: runtimeClass,
      reason: '无法识别的帧形态，保守按屏障处理',
    }
  }

  // ── 主分析入口 ──────────────────────────────────────────────────────────────

  /**
   * @param {string} raw        JSONL 全文
   * @param {object} meta       可选：{ name, bytes, path } 来源信息
   * @returns {object|null}     分析结果；无 user/message 时返回 null
   */
  function analyze(raw, meta) {
    meta = meta || {}
    var parsed = parseSession(raw)
    var events = parsed.events

    var turnStarts = []
    for (var i = 0; i < events.length; i++) {
      var e = events[i].event
      if (e && e.type === 'turn/start' && e.data && typeof e.data.turn === 'number') {
        turnStarts.push({ turn: e.data.turn, seq: e.seq })
      }
    }
    turnStarts.sort(function (a, b) { return a.seq - b.seq })

    var families = Object.create(null)
    var order = []
    var totalUserMessages = 0
    for (var j = 0; j < events.length; j++) {
      var msg = userMessageOf(events[j])
      if (!msg) continue
      totalUserMessages++
      var fam = familyKeyOf(msg.source)
      if (!families[fam.key]) {
        families[fam.key] = { kind: fam.kind, plugin: fam.plugin, form: fam.form, key: fam.key, hasSkillCatalogMarker: false, frames: [] }
        order.push(fam.key)
      }
      if (msg.text.indexOf('<available_skills>') !== -1) families[fam.key].hasSkillCatalogMarker = true
      families[fam.key].frames.push(msg)
    }
    if (totalUserMessages === 0) return null

    var rows = []
    for (var k = 0; k < order.length; k++) {
      var f = families[order[k]]
      f.frames.sort(function (a, b) { return a.seq - b.seq })
      var metrics = analyzeFamily(f.frames)
      var cadence = analyzeCadence(f.frames, turnStarts)
      var advice = suggest(f)
      var row = { key: f.key, kind: f.kind, plugin: f.plugin, form: f.form }
      for (var key in metrics) if (Object.prototype.hasOwnProperty.call(metrics, key)) row[key] = metrics[key]
      row.runtimeClass = runtimeClassOf(f)
      row.runtimeRecognition = runtimeRecognitionOf(f)
      row.cadence = cadence
      row.suggestion = advice
      rows.push(row)
    }
    rows.sort(function (a, b) { return b.chars - a.chars })

    var totalChars = rows.reduce(function (s, r) { return s + r.chars }, 0)
    var compressibleChars = rows.filter(function (r) { return r.suggestion.verdict === 'compressible' })
      .reduce(function (s, r) { return s + r.chars }, 0)
    var formDistribution = {}
    var recognitionSummary = { recognized: 0, audited: 0, absent: 0, unrecognizedLegacyForm: 0 }
    var legacyFormChars = 0
    for (var d = 0; d < rows.length; d++) {
      var r = rows[d]
      if (!formDistribution[r.form]) formDistribution[r.form] = { families: 0, messages: 0, chars: 0 }
      formDistribution[r.form].families++
      formDistribution[r.form].messages += r.messages
      formDistribution[r.form].chars += r.chars
      if (r.runtimeRecognition === 'recognized') recognitionSummary.recognized++
      else if (r.runtimeRecognition === 'audited') recognitionSummary.audited++
      else if (r.runtimeRecognition === 'absent') recognitionSummary.absent++
      else {
        recognitionSummary.unrecognizedLegacyForm++
        legacyFormChars += r.chars
      }
    }
    recognitionSummary.unrecognizedLegacyFormChars = legacyFormChars

    return {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      generator: 'dsh-proactive-compaction/scripts/compressibility-core.cjs',
      input: {
        name: meta.name || null,
        path: meta.path || null,
        bytes: typeof meta.bytes === 'number' ? meta.bytes : null,
        lines: parsed.totalLines,
        badLines: parsed.badLines,
      },
      summary: {
        userMessages: totalUserMessages,
        families: rows.length,
        totalChars: totalChars,
        compressibleChars: compressibleChars,
        compressibleRatio: totalChars ? round4(compressibleChars / totalChars) : 0,
        barrierChars: totalChars - compressibleChars,
        turns: turnStarts.length,
      },
      runtimeRecognitionSummary: recognitionSummary,
      formDistribution: formDistribution,
      families: rows,
      notes: [
        'uniqueInfoRatio 是参考信号：高表示旧帧承载不可由最新帧重建的信息（不该压），低表示模板重述（可压）。它不参与 suggestion 的机械判定。',
        'cadence.gap.cv 低 = 固定节奏重注（状态/心跳类）；高 = 事件驱动新增。',
        'runtimeClass 复刻运行时的 classifySurfaceEventRaw + 投影 provenance：metadata/real-content 可折叠，real-user 受内核原文保护不可折叠，instruction 为屏障，checkpoint 由引擎内部处理。',
        'runtimeRecognition：recognized=form 在三值契约内；audited=form 缺失或为历史拼写，但 producer 在运行时审计表（metadata/real-content/宿主策略/转述/用户）；absent=两者都没有；unrecognized-legacy-form=历史拼写且不在审计表（真正的塌缩信号）。',
        'suggestion 只覆盖 form 语义表与运行时审计表；用户白名单在宿主配置中，本分析不读取。',
        '本文件可整份交给 agent 做 LLM 层解读，分析本身不做语义推断。',
      ],
    }
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    parseSession: parseSession,
    analyze: analyze,
    suggest: suggest,
    round4: round4,
  }
})
