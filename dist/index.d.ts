/**
 * dsh-proactive-compaction — the model decides when and what to compress
 * (active context pruning) for the DeepSeek Harness, delivered as a
 * `CompactionEngine` backend.
 *
 * The model decides when and what to compress (pure ACP semantics):
 *  - the `compress` tool durably shadows a surface range with the model-written
 *    summary (no second LLM summarization call — the ACP cost win);
 *  - the original events stay in the append-only session log, so `decompress`,
 *    `search_context`, and replay always work;
 *  - refs are surface seqs carried by the injected nudge's range table (DSH
 *    has no in-memory message rewrite hook — see docs/dsh-porting-verification.md);
 *  - automatic policy never summarizes by itself: it nudges the model.
 *
 * Mount it wherever a compaction backend is expected:
 *
 * ```yaml
 * - id: compaction-acp
 *   name: 'dsh-proactive-compaction'
 *   config:
 *     modelContextLimit: 128000
 * ```
 *
 * The package registers `ctx.compaction` plus the four model tools and the
 * `/acp-prune` command when the hosting composition provides `ctx.tools` /
 * `ctx.commands`.
 * @module dsh-proactive-compaction
 */
import type { Context } from '@deepseek-ai/cordis';
import { CompactionEngine, type CompactionAgentContext, type CompactionResult, type CompactionTrigger, type ManualCompactAgentContext } from '@deepseek-ai/dsh-compaction';
import { type CompressionCore } from 'acp-kernel';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { AcpStateStore } from './state.ts';
import { type ToolEnvironment } from './tools.ts';
import { type AcpPrompts, type ResolvedPrompts } from './prompts.ts';
import { type AcpWindow } from './window.ts';
import { type AmbientConfig } from './config.ts';
import { type SettingsCommandSurface } from './settings.ts';
import { type PresetName } from './presets.ts';
export { AcpStateStore } from './state.ts';
export { DEFAULT_AMBIENT_MAX_CHARS, kernelConfigFor, type AmbientConfig, type KernelConfigInput } from './config.ts';
export { ambientIdentityOf, composeAmbientFrame, renderAmbientBody, type AmbientJobRegistry, type AmbientJobView } from './ambient.ts';
export { AMBIENT_FRAME_PREFIX, ambientTurnOfText, isAmbientRow } from './messages.ts';
export { ambientGuardSeqOf } from './region.ts';
export { PRESETS, PRESET_NAMES, isPresetName, resolvePreset, type NudgePreset, type PresetName, } from './presets.ts';
export { ACP_SYSTEM_PROMPT, ACP_SYSTEM_PROMPT_ORDER } from './system-prompt.ts';
export { DEFAULT_PROMPTS, DEFAULT_RESOLVED, renderSystemPrompt, renderTemplate, resolvePrompts, type AcpPrompts, type NudgePrompts, type PromptInput, type PromptOverride, type RangeTablePrompts, type ResolvedPrompts, type ToolPrompts, } from './prompts.ts';
export { makeTools, type ToolEnvironment } from './tools.ts';
export { acpCommand } from './commands.ts';
export { buildNudge, resolveTokenCount, EMERGENCY_NUDGE_MAX_PER_TURN, type NudgeEnvironment, type NudgeOutcome } from './nudge.ts';
export { DEFAULT_CONTEXT_WINDOW, detectContextWindow, projectedContextWindow, windowSourceLabel, type AcpWindow, } from './window.ts';
export { AlreadyCompressedRangeError, rebuildBlockLedger, resolveSurfaceRange, runCompactionTransaction, shadowedSeqsOf, findOpenTurn, assertNoActiveCompaction, blockRegistry, blockRefForSummarySeq, compactionIdsOfKernelBlocks, summarySeqOfKernelBlock, expandShadowedSeqs, hideCompressToolPair, stripOrphanedSurfaceToolMessages, type AcpBlockLedgerEntry, type CompactionTransactionInput, type ResolvedSurfaceRange, } from './region.ts';
export { dedupeSupersededSnapshots, eventsToCoreMessages, projectEvent, surfaceCoreMessages, surfaceEventsOf, extractEventText, } from './messages.ts';
export { ACP_SETTINGS_NAMESPACE, AcpPluginConfigSchema, AcpSettingsSchema, describeSettingsChange, filterSettingsEntry, isVolatileRef, liveSettingsFromRefs, makeSettingsCommandSurface, parseSettingValue, resolveAcpSettings, SETTINGS_KEYS, SETTING_DEFAULTS, unwrapVolatile, VOLATILE_WRITE, type AcpSettings, type AcpSettingsDescriptor, type AcpSettingsInput, type AcpSettingsService, type LegacySettingsService, type SettingsChangeEffect, type SettingsCommandSurface, type SettingsKey, } from './settings.ts';
/**
 * Compression-enforcement mode. `'off'` keeps the nudge advisory-only;
 * `'tools-only'` (name kept for config compatibility since 0.5.2) now means:
 * when a kernel nudge fires and the same turn's prior nudge was ignored, append
 * one STABLE, cache-friendly imperative instruction to `decision.messages`
 * telling the model to compress now. No tool is ever hidden.
 *
 * WHY the old mechanism was replaced (0.7.0): the pre-0.7.0 `'tools-only'`
 * used `tools.restrict({ allow: ['compress'] })`. Measured on a real flash
 * session, a failed compress left the restriction un-released for the whole
 * turn (release was gated ONLY on a landed `compaction/summary`), so `read`,
 * `job_kill`, `memory_log` etc. all became "unknown tool"; the tool-list flip
 * 75→4 also invalidated the prompt-prefix cache for two steps (~199K tokens
 * re-sent uncached), and two plugins both calling `restrict()` intersect to a
 * deadlock. Hiding tools is the wrong layer: a strong, stable prompt achieves
 * the same "the model actually compresses" goal without any of the three bugs.
 * A provider-level `tool_choice` mode remains impossible (dsh-llm's
 * GenerateOptions has no toolChoice field; dsh-llm-pi-ai drops extra fields).
 */
export type ForceCompressMode = 'off' | 'tools-only';
export interface AcpConfig {
    /**
     * The context window used for pressure decisions, in tokens. When omitted,
     * `autoModelContextLimit` (default true) resolves it automatically: the live
     * host session projection (`contextPressure.contextWindow`) is preferred,
     * then the model's real window is probed via
     * `agent.ctx.llm.resolveModelInfo(provider, model)`; an explicit value
     * always wins and disables both.
     */
    readonly modelContextLimit?: number;
    /** Auto-resolve the real context window: host session projection first, then the LLM runtime probe. Default true. */
    readonly autoModelContextLimit: boolean;
    /** Nudge window lower bound (usage fraction; validation only — the growth-driven trigger has no percentage floor). Kernel default 0.45 — same as billion-context-pi. */
    readonly nudgeMinContextLimitPct?: number;
    /**
     * Nudge window upper bound — over-limit guarantee line: above this the
     * kernel injects a nudge regardless of growth or cadence. Engine default
     * 0.70 (deliberately BELOW the kernel/billion-context-pi default 0.75 and
     * the host compaction-basic auto-compaction line 0.80, so the forced nudge
     * always fires first); an explicit value wins over this default — a
     * same-name key in `coreOverrides.nudge` wins over both (it merges last).
     */
    readonly nudgeMaxContextLimitPct?: number;
    /**
     * Emergency nudge threshold (bypasses the per-turn dedup, but is capped at
     * EMERGENCY_NUDGE_MAX_PER_TURN = 3 injections per user turn — issue #108).
     * Engine default 0.85 (down from the kernel/billion-context-pi default 0.95:
     * 95% leaves the model no room to act before the API rejects, and the host's
     * 80% compaction-basic line shadows it in standard/code/cordis modes).
     */
    readonly nudgeEmergencyThresholdPct?: number;
    /**
     * Named bundle for the three nudge thresholds — how eagerly the model is
     * asked to compress, in one word. One of 'preserve' | 'relaxed' | 'balanced'
     * | 'efficient' | 'aggressive' (see src/presets.ts). It fills ONLY the nudge
     * thresholds you did not set explicitly, so precedence is explicit value >
     * preset > engine default and a partial override on top of a preset still
     * wins. An unknown name fails engine construction (fail-fast). No effect on
     * any other knob (`modelContextLimit`, `autoNudge`, prompts, coreOverrides).
     * An unknown name fails construction, and so does a merged window that ends up
     * inverted (min > max, max > emergency or min > emergency — the kernel itself
     * only warns about that, see `assertNudgeThresholdOrder`).
     */
    readonly preset?: PresetName;
    /**
     * Any other acp-kernel Config override (billion-context-pi's `coreOverrides`
     * escape hatch). Merge order per section: kernel defaults → the engine pct
     * knobs above → these keys land LAST, so a same-name key here wins.
     */
    readonly coreOverrides?: Partial<import('acp-kernel').Config>;
    /**
     * Custom token-count function for the kernel's internal estimation.
     * Defaults to the kernel's `defaultCountTokens` (CJK: 1 char = 1 token,
     * other: 4 chars = 1 token — aligns with billion-context-pi).
     * Can be overridden for provider-specific tokenization, e.g. DeepSeek's
     * official coefficient: 1 CJK char ≈ 0.6 tokens, 1 other char ≈ 0.3 tokens.
     * Only affects the kernel's internal estimation (compressible range sizing,
     * nudge text, growth branch pending); the `projectedTokens` reading from
     * `sessionProjections` (used for nudge pressure decisions and acp_status)
     * is provider-anchored and unaffected by this function.
     */
    readonly countTokens?: (text: string) => number;
    /** Register the four model tools on `ctx.tools`. Default true. */
    readonly autoTools: boolean;
    /** Register the `/acp-prune` command on `ctx.commands`. Default true. */
    readonly autoCommand: boolean;
    /** Inject the nudge into `agent/pre-step` when the kernel recommends it. Default true. */
    readonly autoNudge: boolean;
    /**
     * Compression enforcement via PROMPT, not tool hiding (0.7.0). When the
     * kernel decides a nudge is needed, `'tools-only'` (legacy name) appends one
     * STABLE imperative instruction to the model's messages on every nudge after
     * the first in a turn — escalating pressure without ever hiding a tool. No
     * tool list change ⇒ no prompt-prefix cache invalidation, no "unknown tool"
     * deadlock when a compress fails, and no conflict with other plugins that
     * also strengthen their own prompts. A successful compress (landed
     * `compaction/summary`) or a new turn clears the escalation state. Default
     * `'off'` (nudge-only) preserves model agency.
     *
     * Composition-layer only (not a hot-editable settings key), like `prompts` /
     * `autoTools`, so the escalation copy is settled before the first request.
     */
    readonly forceCompress?: ForceCompressMode;
    /**
     * Operator whitelist: plugins whose injected frames are FORCED compressible,
     * overriding whatever the producer declared via `source.form`
     * (docs/form-spec.md). Empty by default — declare-nothing protects everything.
     *
     * The `form` contract asks producers to be honest about their own information
     * loss; a producer that never adopts it would otherwise keep its frames
     * uncompressible forever. Checking a plugin here is the operator saying:
     * I accept those frames are rebuilt or worthless (the settings page's
     * dsh-proactive-compaction tab offers the list).
     *
     * Cost is irreversible for the frames removed: a plugin whose frames carry
     * accumulated conclusions loses that knowledge permanently. Unlike
     * `forceCompress`, this IS a live settings key — a checked plugin takes
     * effect on the next classification, no restart.
     */
    readonly forceCompressPlugins?: readonly string[];
    /**
     * How many consecutive provider-confirmed context-overflow failures one
     * agent may answer with an emergency compaction + retry before the original
     * error is preserved (mirrors compaction-basic's `maxOverflowRetries`;
     * default 1, the host's own default). The budget resets when the agent
     * makes progress (an assistant message lands) or returns to idle, so a
     * request that cannot be repaired cannot retry forever.
     */
    readonly maxOverflowRetries?: number;
    /**
     * Escape hatch: disable the runtime-settings integration entirely
     * (composition-layer ONLY — deliberately not exposed through the settings
     * layer itself: a switch that turns off its own plumbing could not be
     * reached if the plumbing broke). Default: enabled.
     */
    readonly settingsEnabled?: boolean;
    /** Per-stage prompt template overrides (nudge / range table / system prompt / tool descriptions). See docs/configurable-prompts-design.md. */
    readonly prompts?: AcpPrompts;
    /**
     * Host-state frame (`[ACP-STATE]`) injection: a tail row rebuilt every turn
     * from live host state (today the background-job ledger). See src/ambient.ts.
     * Default: enabled, 600 chars.
     */
    readonly ambient?: AmbientConfig;
    /**
     * Produces the frame BODY for the current turn, or null to inject nothing this
     * turn. Composition-layer ONLY, for the same reason `countTokens` and
     * `prompts` are: it is a function, and the settings schema carries scalars.
     *
     * When omitted AND `ambient.enabled` is not false, the engine builds a default
     * provider from the host's `ctx.jobs` service (the ledger that actually knows
     * what is running). A composition without that service simply gets no frame —
     * an absent service is not an error, it is "nothing to report".
     */
    readonly ambientProvider?: (agent: Agent) => string | null | Promise<string | null>;
}
export declare function resolveAcpConfig(config?: Partial<AcpConfig>): AcpConfig;
/**
 * The ACP compaction backend. Subclasses the seam exactly like
 * `dsh-compaction-basic`; swaps summarization-driven compaction for
 * model-driven block compression without touching the agent loop.
 */
export declare class AcpCompactionEngine extends CompactionEngine {
    /**
     * Static plugin config schema — cordis reads `plugin.Config` off the raw
     * plugin value at fiber start and validates the composition row against it
     * (`resolveConfig`). Class-shaped mounts carry this (the bundle/composition
     * row path); function-shaped mounts skip validation and receive plain
     * values. On dsh-settings ≥ 0.1.7 hosts this SAME schema is what SettingsForms
     * builds its form from — the volatile fields are exactly what `/acp-prune
     * config` exposes (see AcpPluginConfigSchema for why fields are volatile and
     * default-free).
     */
    static readonly Config: import("@deepseek-ai/schemastery").default<Schemastery.ObjectS<NoInfer<{
        modelContextLimit: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoModelContextLimit: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        nudgeMinContextLimitPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeMaxContextLimitPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeEmergencyThresholdPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoNudge: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        forceCompressPlugins: import("@deepseek-ai/schemastery").default<string[], string[], "plain">;
        acpStatusProtectFlags: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        acpStatusCompressibleOnly: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
    }>>, Schemastery.ObjectT<NoInfer<{
        modelContextLimit: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoModelContextLimit: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        nudgeMinContextLimitPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeMaxContextLimitPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        nudgeEmergencyThresholdPct: import("@deepseek-ai/schemastery").default<number, number, "plain">;
        autoNudge: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        forceCompressPlugins: import("@deepseek-ai/schemastery").default<string[], string[], "plain">;
        acpStatusProtectFlags: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
        acpStatusCompressibleOnly: import("@deepseek-ai/schemastery").default<boolean, boolean, "plain">;
    }>>, "plain">;
    /** The framework-agnostic ACP compression core, reused verbatim. */
    readonly kernel: CompressionCore;
    /** Per-session kernel state. */
    readonly store: AcpStateStore;
    /** Resolved engine configuration. */
    readonly config: AcpConfig;
    /** Resolved prompt templates (validated at construction — fail-fast on template typos). */
    readonly prompts: ResolvedPrompts;
    /**
     * The environment wired into tools / command / nudge. Exposed so tests (and
     * introspection) can assert the forwarding actually happened: the config
     * chain user config → this.config → env → kernelConfigFor is all OPTIONAL
     * fields, so a dropped forwarding line fails typecheck silently and would
     * revive lost-config bugs with every unit test green.
     */
    readonly env: ToolEnvironment;
    private readonly lastNudgeTurn;
    /** Per-session emergency-nudge injection budget for the current user turn (issue #108). */
    private readonly emergencyNudges;
    /** Successful compress call ids awaiting their tool/result so the pair can be hidden. */
    private readonly compressCallIdsToHide;
    /**
     * Sessions currently under prompt-level compression escalation (0.7.0,
     * `forceCompress: 'tools-only'`). Value = the turn in which the first nudge
     * of this escalation was set. The state is scoped to ONE turn: the first
     * nudge sets it; each FURTHER nudge in the SAME turn appends one STABLE strong
     * instruction; a successful compress (landed compaction/summary) or a NEW
     * turn clears it — a user stop / hard kill does NOT emit `agent/status:'idle'`,
     * so turn identity (not idle) is the reliable boundary. Keyed by session id.
     * No tool is ever hidden: the value is only an escalation counter / turn tag.
     */
    private readonly forceCompressSessions;
    /**
     * Drop every piece of forceCompress state for one session. Wired by the
     * constructor; used by the turn-boundary cleanup so a stale pin can never
     * leak into a new turn. 0.7.0: this only clears an in-memory map entry —
     * there is no tool restriction to dispose any more.
     */
    private releaseForceCompress;
    /** Per provider/model route the resolved window (probe failures cached too). */
    private readonly windowCache;
    /** Live settings snapshot thunk (composition → user settings layer); swapped when the settings provider attaches (installSection on ≤0.1.6 lines, volatile-ref re-read on the ≥0.1.7 forms line). */
    private readSettingsSource;
    /** Hot-apply driver: re-reads the live source and runs the change diff; called once per agent step, a no-op unless something changed. */
    private resyncSettings;
    /** The settings service, captured lazily for /acp-prune config (undefined in provider-less processes). Structurally typed — both host lines' real services satisfy it. */
    private settingsService;
    /** /acp-prune config read/write surface. */
    readonly settingsCommand: SettingsCommandSurface;
    /**
     * Host-state frame provider. Resolved ONCE at construction: an explicit
     * `ambientProvider` wins; otherwise the `ctx.jobs` ledger is adapted when the
     * composition provides it; otherwise null (no frame — see `AcpConfig`).
     */
    private readonly ambientProvider;
    /** Hard cap on the frame body, in characters. */
    private readonly ambientMaxChars;
    /** Per route the adapter's per-request output cap (the output reservation); null = undisclosed. */
    private readonly outputReservationCache;
    /** Per-agent context-overflow recovery budget (mirrors the host's `overflowRetries`). */
    private readonly overflowRetries;
    /** Per-session overflow agents, so session progress can reset the recovery budget. */
    private readonly overflowSessions;
    constructor(ctx: Context, config?: Partial<AcpConfig>);
    /**
     * Resolve the effective context window for an agent. An explicitly
     * configured `modelContextLimit` always wins (no probe). Otherwise the live
     * session projection (`contextPressure.contextWindow`) is preferred when it
     * discloses one — it tracks the session's CURRENT route, so a mid-session
     * model switch repairs itself without a restart or config (see
     * projectedContextWindow). Falls back to probing the model's real window
     * via `agent.ctx.llm.resolveModelInfo` (cached per provider/model route,
     * probe failures cached too) and finally to DEFAULT_CONTEXT_WINDOW when
     * auto-detection is disabled or unavailable. On the auto-detected paths the
     * adapter's per-request output cap is then SUBTRACTED from the window
     * (applyReservation): every downstream usage computation must run against
     * the SUSTAINABLE input budget (window minus output reservation), not the
     * raw window — a 96K window with a 16K cap carries at most 80K of input,
     * so the raw denominator understates usage by cap/window (≈17% there, and
     * far worse on short-window models). An explicit limit keeps the operator's
     * exact value (they own the denominator); a failed probe keeps the raw
     * fallback.
     */
    /**
     * The default host-state provider: adapt the host's job ledger into a frame.
     *
     * `ctx.jobs` is an OPTIONAL service — a composition that never mounts a job
     * runner has no ledger, and that is not an error (there is simply nothing
     * running). It is read through `ctx.get` on EVERY call rather than captured
     * once, because unrelated composition rows start concurrently: the first step
     * can run before the jobs row is up, and a captured `undefined` would silently
     * disable the frame for the process lifetime.
     *
     * Returns null (no frame) when the service is absent, when it exposes no
     * `list`, or when the ledger has nothing to say — see renderAmbientBody.
     */
    private jobLedgerProvider;
    windowFor(agent: Agent): Promise<AcpWindow>;
    /**
     * Diff handler for runtime settings changes: drop the window cache when a
     * window-related key changed (probe FAILURES are cached too — clearing is
     * what lets the next pre-step re-probe after a fix), clear the per-turn
     * nudge dedup when nudges come back on, and warn on order anomalies
     * (accepted, never rejected — rejecting a write cannot fix an externally
     * edited settings.yaml, and an invalid stored section would fail the next
     * boot loud anyway).
     */
    private onSettingsChanged;
    /**
     * The adapter's per-request output cap for a route, from one
     * probeModelWindow call (a local catalog lookup — no request is sent),
     * cached per route like the window itself.
     */
    private outputCapFor;
    /**
     * Subtract the output reservation from a resolved window: `limit` becomes
     * the SUSTAINABLE input budget (`rawLimit - outputReserved`) that every
     * downstream usage computation (nudge tiers, truncate, growth) measures
     * against. No-op when the cap is unknown or not smaller than the window
     * (degenerate config) — the raw-window behavior is preserved.
     */
    private applyReservation;
    /**
     * Best-effort emergency compaction for one provider-confirmed context
     * overflow: pick the largest eligible (guarded, tool-pairing-balanced)
     * surface range and land the normal durable transaction with a fixed
     * engine-written marker summary. No LLM call — the provider just rejected
     * the request for being too large, so there is no model turn available to
     * write a summary; the originals stay in the append-only log, so
     * search_context still indexes them, decompress restores them, and the
     * model can re-run the compress tool over the marker later to write a real
     * summary. Returns null when nothing eligible exists (nothing to reclaim).
     */
    private compactForOverflow;
    /** ACP is model-driven: automatic pressure policy never summarizes by itself. */
    compactIfNeeded(_agent: CompactionAgentContext, _trigger: CompactionTrigger, signal: AbortSignal): Promise<CompactionResult | null>;
    /** Explicit idle-session compaction: ACP leaves the decision to the model. */
    compactNow(_agent: ManualCompactAgentContext, signal: AbortSignal): Promise<CompactionResult | null>;
    /**
     * The model-driven path lands through the `compress` tool, which runs the
     * full durable transaction directly. This seam method rejects with guidance:
     * automatic summarization is exactly what ACP replaces.
     */
    compactRegion(_start: number, _end: number, _agent: CompactionAgentContext, signal?: AbortSignal): Promise<CompactionResult>;
}
export default AcpCompactionEngine;
