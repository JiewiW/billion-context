#!/usr/bin/env node
/**
 * analyze-compressibility.mjs — 会话轨迹的「注入帧可压缩性」机械分析器（CLI 入口）
 *
 * 算法在 scripts/compressibility-core.js（与 web 设置面板共享的唯一算法源）。
 * 本文件只负责：读文件、参数解析、写结果、人读摘要。
 *
 * 设计边界见 compressibility-core.js 顶部注释与 docs/form-spec.md。
 *
 * 用法：
 *   node scripts/analyze-compressibility.mjs <session.jsonl> [-o out.json] [--pretty]
 *
 * 退出码：0 成功；2 参数/文件错误；3 无可用 user/message 事件。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

// compressibility-core.js 是 UMD（浏览器也能用 globalThis 分支），Node 侧用
// createRequire 取 CommonJS 导出，避免 ESM 默认导入拿不到 module.exports。
const require = createRequire(import.meta.url)
const core = require('./compressibility-core.cjs')

const DEFAULT_OUT_SUFFIX = '.compressibility.json'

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

输出：schemaVersion ${core.SCHEMA_VERSION} 的 JSON，含逐帧族的量化指标与判定建议。
面板入口：设置 → 上下文压缩 (ACP) →「可压缩性检测」标签页。`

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

  const raw = fs.readFileSync(inputPath, 'utf8')
  const result = core.analyze(raw, {
    name: path.basename(inputPath),
    path: inputPath,
    bytes: fs.statSync(inputPath).size,
  })
  if (!result) {
    console.error('错误：该会话没有任何 user/message 事件，无法分析。')
    return 3
  }

  const outPath = args.output
    ? path.resolve(args.output)
    : `${inputPath}${DEFAULT_OUT_SUFFIX}`
  const json = args.pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result)
  fs.writeFileSync(outPath, json, 'utf8')

  console.error(`已分析 ${inputPath}`)
  console.error(`  事件 ${result.input.lines} 行（坏行 ${result.input.badLines}），user/message ${result.summary.userMessages} 条，帧族 ${result.summary.families} 个`)
  console.error(`  总字符 ${result.summary.totalChars}，按 form 表可压 ${result.summary.compressibleChars}（${(result.summary.compressibleRatio * 100).toFixed(1)}%）`)
  console.error(`  结果已写入 ${outPath}`)
  return 0
}

process.exit(main())
