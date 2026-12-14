/**
 * Host-state frame rendering — the `[ACP-STATE]` tail injection.
 *
 * Why this exists at all: a background-job list changes every turn, so it cannot
 * live in a stable prefix (it would invalidate the cache once and then go stale
 * inside it) and it must never be distilled into a summary (a summary is the
 * ONLY record of its range — freezing "3 jobs running" into one makes the model
 * reason about a dead turn forever). A tail row that is REBUILT every turn and
 * rejected from every summary is the shape that satisfies both.
 *
 * What this module owns: turning a host job ledger into a bounded, honest text
 * frame. What it does NOT own: the marker (src/messages.ts), the guard set
 * (src/region.ts) and the summary gate (src/tools.ts) — those all key off
 * `AMBIENT_FRAME_PREFIX`, and none of them may be re-spelled here.
 * @module dsh-proactive-compaction/ambient
 */

import { AMBIENT_FRAME_PREFIX } from './messages.ts'

/**
 * The slice of `ctx.jobs` this module reads, declared STRUCTURALLY on purpose:
 * `@deepseek-ai/dsh-jobs` is an optional host service (a composition without it
 * has no jobs at all), and importing its type as a hard dependency would make a
 * pure types-only concern into a runtime coupling the peer range does not
 * promise. Field names mirror `JobView` exactly.
 */
export interface AmbientJobView {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly progress?: string
  readonly detail?: string
  readonly startedAt: number
  readonly finishedAt?: number
}

export interface AmbientJobRegistry {
  list(caller?: string): readonly AmbientJobView[]
}

/** Most job rows rendered per frame; the char cap is the real limit, this is a floor. */
const MAX_JOB_ROWS = 6

/** Render one job's state word. See the module docstring on `interrupted`. */
function stateWordOf(job: AmbientJobView): string {
  switch (job.status) {
    case 'running':
      return 'running'
    case 'stopping':
      return 'stopping'
    case 'completed':
      return exitWordOf(job) ?? 'exited'
    case 'failed':
      return exitWordOf(job) ?? 'failed'
    case 'killed':
      return exitWordOf(job) ?? 'killed'
    default:
      return job.status
  }
}

/** `exited(3)` when the host recorded an exit code in `detail`, else null. */
function exitWordOf(job: AmbientJobView): string | null {
  const detail = job.detail
  if (detail === undefined) return null
  const match = /exit(?:\s+code)?:?\s*(-?\d+)/i.exec(detail)
  if (match === null) return null
  return `exited(${match[1]})`
}

function elapsedOf(ms: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - ms) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  return `${Math.round(minutes / 60)}h`
}

/** One compact row: `running  build-7f2a "pnpm build" 4m  progress 3/10`. */
function rowOf(job: AmbientJobView, now: number): string {
  const parts = [stateWordOf(job), job.id, JSON.stringify(job.label)]
  const since = job.finishedAt ?? job.startedAt
  if (Number.isFinite(since)) parts.push(elapsedOf(since, now))
  if (job.progress !== undefined && job.progress !== '') parts.push(`progress ${job.progress}`)
  return parts.join(' ')
}

/**
 * One rendered elapsed token (`4s` / `12m` / `3h`) as a STANDALONE field.
 *
 * Anchored on whitespace on both sides so a job LABEL that merely contains such
 * a token (`"pnpm build 5m"` — quoted by `JSON.stringify`, so followed by `"`)
 * is never mistaken for one. Captured group keeps the leading separator so
 * stripping leaves the row's spacing intact.
 */
const ELAPSED_FIELD = /(^|[ \n])\d+[smh](?=[ \n]|$)/g

/**
 * The DE-DUPLICABLE identity of a rendered frame: the whole row minus its
 * elapsed-time fields.
 *
 * Why this exists: `elapsedOf` is a wall clock reading, so a frame carrying a
 * live job differs from its own previous copy on EVERY step even when nothing
 * the model can act on has changed. Dedup compared the raw text, so
 * `latestAmbientTextOf(session) === text` was never true for a running job and
 * the frame re-injected once per step — each injection a fresh tail row that
 * breaks the prompt-prefix cache for zero new information (measured: 8 frames
 * in a 16-step turn, one per step, all describing the same already-exited job).
 *
 * Everything that IS actionable stays in the identity: status word (including
 * `exited(0)` exit codes), job id, label, progress, the ordering of rows, and
 * the marker's `turn=` stamp — so a job starting, finishing, changing progress,
 * or a new turn taking over all still re-inject, while the seconds ticking on an
 * unchanged job no longer do.
 */
export function ambientIdentityOf(frameText: string): string {
  return frameText.replace(ELAPSED_FIELD, '$1')
}

/**
 * Running jobs first (they are the actionable ones — the model must know a job
 * is still writing to an output file before it starts a second one), then the
 * most recently settled. Ties keep the registry's own registration order.
 */
function orderedJobsOf(jobs: readonly AmbientJobView[]): AmbientJobView[] {
  const running = jobs.filter((job) => job.status === 'running' || job.status === 'stopping')
  const settled = jobs
    .filter((job) => job.status !== 'running' && job.status !== 'stopping')
    .slice()
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
  return [...running, ...settled]
}

/**
 * Truncate the BODY, keeping the marker line intact: the marker is the identity
 * of the row (guard set, summary gate, dedup all read it), so losing it to a
 * character cap would turn a transient frame into an unidentifiable tail row.
 * The cut is always marked.
 */
function truncateBody(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body
  const marker = '…(truncated)'
  const keep = Math.max(0, maxChars - marker.length)
  return `${body.slice(0, keep)}${marker}`
}

export interface RenderAmbientOptions {
  /** Hard cap on the body, in characters. */
  readonly maxChars: number
  /** Injected clock for tests. */
  readonly now?: number
}

/**
 * Render the frame BODY (no marker line — the caller stamps that, so the marker
 * has exactly one writer: the engine, at injection).
 *
 * Returns null only when the cap leaves no room for anything at all. An empty
 * ledger is NOT null, and that is the one place honesty outranks brevity: the
 * host ledger is in-process (`dsh-jobs-local` keeps a Map), so a DSH restart
 * erases every row while `setsid`/`nohup` jobs keep running. Answering "no
 * background jobs" there is actively harmful — the model re-runs a job that is
 * still writing the same output file or holding the same lock. The frame
 * therefore states that absence is DSH-side only and points at the output file.
 */
export function renderAmbientBody(jobs: readonly AmbientJobView[], options: RenderAmbientOptions): string | null {
  const now = options.now ?? Date.now()
  if (jobs.length === 0) {
    const note = 'no jobs recorded in this DSH process; a job started before a DSH restart is invisible here but may still be running — check its output file before re-running it'
    return truncateBody(note, options.maxChars)
  }
  const ordered = orderedJobsOf(jobs)
  const shown = ordered.slice(0, MAX_JOB_ROWS)
  const lines = shown.map((job) => rowOf(job, now))
  if (ordered.length > shown.length) lines.push(`+${ordered.length - shown.length} more`)
  return truncateBody(lines.join('\n'), options.maxChars)
}

/**
 * Compose the injected row: the engine-owned marker line, then the body.
 * `turn` is the open turn ordinal (0 when the log ends between turns) — the
 * guard set reads it back through `ambientTurnOfText` to decide whether this row
 * still belongs to the live turn (see src/region.ts).
 */
export function composeAmbientFrame(turn: number, body: string): string {
  return `${AMBIENT_FRAME_PREFIX} turn=${turn}\n${body}`
}
