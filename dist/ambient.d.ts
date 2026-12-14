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
/**
 * The slice of `ctx.jobs` this module reads, declared STRUCTURALLY on purpose:
 * `@deepseek-ai/dsh-jobs` is an optional host service (a composition without it
 * has no jobs at all), and importing its type as a hard dependency would make a
 * pure types-only concern into a runtime coupling the peer range does not
 * promise. Field names mirror `JobView` exactly.
 */
export interface AmbientJobView {
    readonly id: string;
    readonly kind: string;
    readonly label: string;
    readonly status: string;
    readonly progress?: string;
    readonly detail?: string;
    readonly startedAt: number;
    readonly finishedAt?: number;
}
export interface AmbientJobRegistry {
    list(caller?: string): readonly AmbientJobView[];
}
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
export declare function ambientIdentityOf(frameText: string): string;
export interface RenderAmbientOptions {
    /** Hard cap on the body, in characters. */
    readonly maxChars: number;
    /** Injected clock for tests. */
    readonly now?: number;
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
export declare function renderAmbientBody(jobs: readonly AmbientJobView[], options: RenderAmbientOptions): string | null;
/**
 * Compose the injected row: the engine-owned marker line, then the body.
 * `turn` is the open turn ordinal (0 when the log ends between turns) — the
 * guard set reads it back through `ambientTurnOfText` to decide whether this row
 * still belongs to the live turn (see src/region.ts).
 */
export declare function composeAmbientFrame(turn: number, body: string): string;
