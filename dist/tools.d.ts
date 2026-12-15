/**
 * M3 — the four model tools: compress / decompress / search_context /
 * acp_status, registered through `ctx.tools` (defineTool).
 *
 * compress is the heart of ACP: the model writes the summary and the tool
 * lands it as a durable surface replacement (no second LLM summarization
 * call). decompress recovers shadowed content read-only from the log (DSH
 * keeps the originals — V5). search_context scores blocks rebuilt from the
 * log. acp_status reports the block ledger and pressure.
 * @module dsh-proactive-compaction/tools
 */
import { type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { type CompressionCore, type SearchDoc } from 'acp-kernel';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type { AcpStateStore } from './state.ts';
import { type KernelConfigInput } from './config.ts';
import { type AcpWindow } from './window.ts';
import { type ResolvedPrompts } from './prompts.ts';
import type { SettingsCommandSurface } from './settings.ts';
import type { PresetName } from './presets.ts';
export interface ToolEnvironment extends KernelConfigInput {
    readonly kernel: CompressionCore;
    readonly store: AcpStateStore;
    /** Display-only: the named preset that produced the nudge thresholds above, if any (`/acp-prune status` names it). Never read by the kernel path. */
    readonly preset?: PresetName;
    /** Resolve the effective context window for an agent (optional: status falls back to modelContextLimit). */
    readonly windowFor?: (agent: Agent) => Promise<AcpWindow>;
    /** Resolved prompt templates (optional: falls back to DEFAULT_RESOLVED). */
    readonly prompts?: ResolvedPrompts;
    /**
     * Call ids of compress invocations that created a durable block. The engine
     * listens for the matching `tool/result` and hides the call/result pair from
     * the surface, preventing the compaction summary from sitting between them
     * (strict providers reject that sequence with HTTP 400).
     */
    readonly compressCallIdsToHide?: Set<string>;
    /**
     * Read/write access to the runtime settings layer for `/acp-prune config`.
     * Absent surfaces (never expected — the engine always builds one) would
     * degrade the command to advice text.
     */
    readonly settingsCommand?: SettingsCommandSurface;
    /**
     * #acp-status-range: gate the kernel's protected-row screening on acp_status
     * range rows (see settings.ts). Read live from the settings source.
     */
    readonly acpStatusProtectFlags?: boolean;
    /**
     * #acp-status-range: replace the full acp_status range listing with the
     * nudge's compressible-only geometry (see settings.ts). Read live.
     */
    readonly acpStatusCompressibleOnly?: boolean;
}
/**
 * Resolve the effective context window for a tool or command run: probe the
 * agent's real window via `windowFor` when provided, otherwise fall back to
 * the environment's `modelContextLimit`. Shared by the compress and
 * acp_status tool handlers and the `/acp-prune` command so the resolution logic
 * lives in exactly one place (issue #63 — the tools used the 128K fallback
 * for pressure decisions even when auto-detection had found a larger window).
 */
export declare function resolveEffectiveWindow(env: ToolEnvironment, agent: Agent): Promise<AcpWindow>;
export declare const compressParameters: {
    readonly arguments: {
        readonly type: 'json';
        readonly description: 'Tolerated wrapped-arguments form (model-generated); unwrapped in handleCompress. Prefer passing content directly.';
    };
    readonly topic: {
        readonly type: 'string';
        readonly description: 'Fallback topic for entries without their own.';
    };
    readonly content: {
        readonly type: 'array';
        readonly description: 'One or more ranges to compress, each with startSeq/endSeq boundaries (surface seqs) and a dense summary. Required — pass it directly, not wrapped in an arguments key.';
        readonly items: {
            readonly type: 'object';
            readonly properties: {
                readonly startSeq: {
                    readonly required: true;
                    readonly oneOf: readonly [{
                        readonly type: 'integer';
                        readonly description: 'First surface seq of the range.';
                    }, {
                        readonly type: 'string';
                        readonly description: 'Seq as text; a trailing #callId fragment is ignored. A drilldown mN ref ("m00306") or a kernel block id ("b1", as acp_status lists) is also accepted — a block id resolves to that block\'s checkpoint seq, which makes the fold a tier 2/3 distillation.';
                    }];
                };
                readonly endSeq: {
                    readonly required: true;
                    readonly oneOf: readonly [{
                        readonly type: 'integer';
                        readonly description: 'Inclusive last surface seq of the range.';
                    }, {
                        readonly type: 'string';
                        readonly description: 'Seq as text; a trailing #callId fragment is ignored. Also accepts a drilldown mN ref or a kernel block id ("b3") — for a multi-block condense name the LAST block id (tier 3).';
                    }];
                };
                readonly summary: {
                    readonly type: 'string';
                    readonly required: true;
                    readonly description: 'Complete technical summary replacing the range; keep paths, decisions, values verbatim. Minimum 50 characters.';
                };
                readonly topic: {
                    readonly type: 'string';
                    readonly description: 'Short label (3-5 words) for this range.';
                };
                readonly verifiedReadings: {
                    readonly type: 'array';
                    readonly items: {
                        readonly type: 'string';
                    };
                    readonly description: 'Optional: acceptance readings that are already green before this compression (e.g. "t0-fastpath 8/8", "closedloop 414/414"). Stored structurally on the compaction/summary event and recovered by verifiedReadingsOf, so later steps need not re-run the checks.';
                };
            };
            readonly additionalProperties: false;
        };
    };
};
/** Exported so the ref-width contract test can pin it without a 100K-message fixture. */
export declare function mnRefIndex(value: string): number | null;
/**
 * Resolve a compress boundary arg to a surface seq. Accepts:
 *  - a bare surface seq (number, "295", "295#call_00_x" — `parseSeq`);
 *  - a drilldown mN ref ("m00306" / "m306") — reverse-mapped via the CURRENT
 *    turn's `messageRefs.byRef` (CoreMessage.id = seq or "seq#callId" → split
 *    on "#"). Unknown mN (never assigned on the current surface) fails with
 *    guidance; a valid mN whose span was already compressed falls through to
 *    the existing recover-stale / already-compressed semantics (rule 7);
 *  - a kernel block ref ("b1") — the id `acp_status` prints per active block and
 *    `decompress` already accepts — resolved to that block's checkpoint seq
 *    (`summarySeqOfKernelBlock`). Naming the checkpoint node is what makes the
 *    fold a tier 2/3 distillation: the resolver then sees the edge ON the
 *    carrier, `blockRefForSummarySeq` hands the kernel the block ref back, and
 *    `liveCheckpointCarriersInSpan`'s guard stands down (that guard exists to
 *    refuse a PLAIN seq range swallowing a live carrier). Before this, the
 *    reject note's own advice — "distill it with the block ids" — led to
 *    `invalid seq "b1"`, i.e. the tool told the model to make a call no parser
 *    accepted. A block id that is not an ACTIVE block (superseded, or never
 *    existed) fails with guidance.
 * `byRef` MUST come from `turn.state.messageRefs` (after `processTurn`), not
 * the persisted store state: acp_status's turn is never persisted, so mN refs
 * shown in a drilldown (including refs for messages that arrived since the
 * last nudge/compress) only exist on the current turn's ref map — a lookup
 * against the stored state would report a false "unknown mN" and dead-loop
 * the model between acp_status and compress.
 */
/**
 * Re-order a block-ref boundary pair whose two checkpoints sit in the OPPOSITE
 * order on the surface, or return null when no re-ordering applies.
 *
 * A checkpoint's seq is assigned when its block LANDS, not when the position it
 * occupies was first used: after a couple of compressions the surface is locally
 * non-monotonic, so `b1..b2` can name seqs 795→799 that occupy positions 17→16.
 * Both this host (`resolveSurfaceRange`) and the released session writer
 * (`surface replace: start seq … is after end seq …`) validate the span
 * POSITIONALLY, so such a pair is unreachable as named — yet "these two blocks,
 * in surface order" is exactly what the model meant and IS reachable.
 *
 * Only NOTATIONAL ref pairs are re-ordered: a BLOCK ref pair (bN) and an mN
 * ref pair. Both name a *span* by snapshot refs, not literal nodes — the kernel
 * itself swaps a reversed mN pair (`resolveBoundaries` · `orderedRefPair`), so
 * the host must do the same or a direction-safe pair from acp_status/nudge
 * fails here with `reversed range`. A plain numeric-seq pair remains literal:
 * the model naming literal nodes positionally backwards is a real mistake and
 * must keep failing.
 */
export declare function normalizeBlockBoundaryPair(session: Session, rawStart: number | string, rawEnd: number | string, startSeq: number, endSeq: number): {
    start: number;
    end: number;
} | null;
interface CompressArgs {
    /** Tolerated wrapped-arguments form (model-generated double-nesting). */
    arguments?: string | {
        content?: CompressArgs['content'];
    };
    topic?: string;
    content?: Array<{
        startSeq: number | string;
        endSeq: number | string;
        summary: string;
        topic?: string;
        verifiedReadings?: string[];
    }>;
}
/**
 * Refuse top-level arguments compress would silently IGNORE.
 *
 * Two live shapes motivated this. (1) A call carrying BOTH carriers —
 * `{ arguments: '{"topic": "…"}', content: [...] }` — took the unwrapped path,
 * so the envelope (and the topic inside it) was dropped without a word and the
 * block landed as `(no topic)` (session-5763e635, tool call seq 24148).
 * (2) Any other unknown top-level key (a `ranges` typo, a stray `summary`) is
 * equally invisible: the schema declares no `additionalProperties` at the top
 * level because the wrapped form must pass, so the host gate cannot catch it.
 * Both are reported as ONE violation class with the fix named: per-range labels
 * belong inside each content entry.
 */
export declare function rejectIgnoredTopLevelArgs(args: CompressArgs): void;
/**
 * Summary gate for host-state frames.
 *
 * A `[ACP-STATE]` row is rebuilt from live host state at the start of every
 * turn, so its content is stale by construction one turn later. A summary is the
 * ONLY record of its range — freezing a frame into one makes the model reason
 * about a dead turn forever, and nothing can repair it afterwards (the summary
 * is what later readers see; the frame it copied is gone from the surface). This
 * is therefore a REJECT, not a warning: unlike a wasted compression, a summary
 * that captured a frame cannot be undone without decompressing and redoing the
 * whole range.
 *
 * The check is textual and deliberate about that: the marker is the ONLY handle
 * available (the summary is free text the model wrote), and the system prompt
 * states the rule so a compliant model never trips it. A summary that merely
 * DISCUSSES the marker — e.g. quoting this very rule — is indistinguishable from
 * one that copied a frame; erring toward refusal is the right side because the
 * cost of a false reject is one rewritten summary, while a false accept is
 * permanent.
 */
export declare function summaryCoversAmbientFrame(summary: string): boolean;
/** Rejection text for a range whose summary copied a host-state frame. */
export declare function ambientSummaryRejectionNote(startSeq: unknown, endSeq: unknown): string;
/**
 * Pure gate helpers for the compress tool's CURRENT-instruction-row rejection.
 *
 * Decision history (issue #71 review): the first draft only WARNED when a
 * manual compress range swallowed a current injected row (F7), because the
 * compression is safe and self-healing. The owner reversed that during PR1
 * review: compressing a CURRENT row has NO legitimate outcome — the host
 * re-injects the newest AGENTS.md copy unconditionally the moment it leaves
 * the surface (presence gate, deepseek-harness
 * packages/context/agent-instructions/src/index.ts:137/:163), so the tokens
 * come straight back and the call is pure waste — and a hard reject keeps the
 * manual path consistent with the system-side GC's iron rule (PR2: never
 * clear a group's newest row). STALE copies stay compressible: removing them
 * while the newest stays visible is the actual cleanup and triggers no
 * re-injection. Skill-catalog rows joined the guard set for a DIFFERENT
 * reason (issue #185): they are not self-healing at all — the host resends
 * the catalog only when its digest changes, so a folded catalog stays gone
 * until the catalog actually changes. The range table
 * (buildCompressibleSeqRanges) never offers these rows, so the gate only fires
 * on hand-built ranges.
 *
 * `guardedRowsInSpan` is the overlap probe. It takes the POSITIONAL span the
 * transaction will actually shadow (`shadowedSeqsOf`), never a numeric
 * `start <= seq <= end` interval: the surface is locally non-monotonic after
 * earlier replacements (a checkpoint seq spliced ahead of older residual
 * nodes), so a tier-2 distill of two checkpoints can carry a CURRENT
 * instruction row numerically inside its edges while the sliced span excludes
 * it — the interval probe rejected exactly the call the nudge hands the model
 * (issue #71 review B1). Probing the slice also keeps guard and effect in
 * agreement: `shadowedSeqsOf` is what the transaction prices and
 * `assertProvenance` verifies.
 * `protectedRowRejectionNote` renders the rejection the model sees: it names
 * the offending seqs AND the compressible slices left in the span, so the model
 * can re-cut (or split into two calls) instead of retrying the same call.
 * `guardedSurfaceSeqsOf` supplies the protected set.
 */
export declare function guardedRowsInSpan(guarded: ReadonlySet<number>, shadowed: readonly number[]): number[];
/**
 * Advisory note for a plain range that would fold a LIVE block's checkpoint
 * carrier (see `liveCheckpointCarriersInSpan`). Names the block ids the model
 * can use instead — a block-ref boundary is the call that legitimately folds
 * carriers (tier 2/3 distillation).
 */
export declare function liveCarrierRejectionNote(start: number, end: number, carriers: readonly {
    seq: number;
    kernelBlockId: string;
}[], shadowed?: readonly number[], compressibleSpans?: readonly {
    start: number;
    end: number;
}[]): string;
export declare function protectedRowRejectionNote(start: number, end: number, hits: readonly number[], shadowed: readonly number[], session?: Session): string;
/**
 * Kernel ref for one RESOLVED range edge's surface node (issue #155).
 * Resolved edges are tool-pairing-balanced and anchorable, but NO LONGER
 * guaranteed to carry a bare-`${seq}` ref: a multi-tool-call assistant
 * projects to `${seq}#${callId}` sub-ids, and an empty tool result projects
 * to nothing. Three tiers, in order:
 *
 *  1. the bare-seq id (user turns, single-call assistants, text-bearing results);
 *  2. the node's sub-ids in projection (= content) order — FIRST for a start
 *     edge (the kernel must consume the whole node from its first sub-message),
 *     LAST for an end edge (unreachable in practice: a node with open calls
 *     makes every cut after it unbalanced, so it can never be a resolved end
 *     edge);
 *  3. the nearest message-bearing LIVE node between this edge and the opposite
 *     edge (inclusive), walked along the SURFACE — never raw-id space, where
 *     shadowed nodes keep their refs and would anchor onto already-compressed
 *     messages. Walking inward only also guarantees the returned ref names a
 *     message the transaction actually shadows; a span whose interior carries
 *     no message at all (two adjacent empty results) yields undefined and the
 *     caller raises the existing "no assigned ref" error.
 */
export declare function edgeRefForSeq(session: Session, byRaw: Readonly<Record<string, string>>, seq: number, role: 'start' | 'end', oppositeSeq: number): string | undefined;
/**
 * Build the unified SearchDoc[] from the log: one block doc per ledger entry
 * (ref = compactionId, so `decompress({ blockId })` closes the loop) plus one
 * message doc per shadowed ORIGINAL (expanded through distilled parents; each
 * seq is claimed by the earliest/innermost block that covered it, mirroring
 * pi's owner map — decompress on that block recovers the original).
 * Cached per log snapshot (see searchDocsCache). Exported for the issue #133
 * regression tests (not part of the public API — index.ts re-exports only).
 */
export declare function buildSearchDocs(session: Session): SearchDoc[];
/** Build the four ACP model tools bound to one engine. */
export declare function makeTools(env: ToolEnvironment): ToolDefinition[];
export {};
