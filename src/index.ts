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

import type { Context } from '@deepseek-ai/cordis'
import {
  CompactionEngine,
  ManualCompactionError,
  type CompactionAgentContext,
  type CompactionResult,
  type CompactionTrigger,
  type ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import { createCore, setDocCacheCap, type CompressionCore } from 'acp-kernel'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage } from '@deepseek-ai/dsh-llm'
import { DEFAULT_SESSION_CACHE_LIMIT, LruMap } from './lru.ts'
import { AcpStateStore } from './state.ts'
import { makeTools, type ToolEnvironment } from './tools.ts'
import { acpCommand } from './commands.ts'
import { buildNudge, EMERGENCY_NUDGE_MAX_PER_TURN, meterMediaPriceResolver, resolveTokenCount } from './nudge.ts'
import { ACP_SYSTEM_PROMPT_ORDER } from './system-prompt.ts'
import { renderSystemPrompt, resolvePrompts, type AcpPrompts, type ResolvedPrompts } from './prompts.ts'
import { DEFAULT_CONTEXT_WINDOW, probeModelWindow, projectedContextWindow, routeFor, type AcpWindow } from './window.ts'
import {
  buildCompressibleSeqRanges,
  deferCompressPairHide,
  findOpenTurn,
  liveRefOf,
  runCompactionTransaction,
  shadowedSeqsOf,
  stripOrphanedSurfaceToolMessages,
  type KernelRangeView,
} from './region.ts'
import { allLogMessages, extractEventText, isAmbientRow, overflowMarkerSummary, setForcedCompressPlugins, surfaceCoreMessages, surfaceEventsOf, toolCallIdOfResultEvent, traceSessionEvents } from './messages.ts'
import { eventAtOf, sessionEventsOf } from './session-events.ts'
import { ambientIdentityOf, composeAmbientFrame, renderAmbientBody, type AmbientJobRegistry } from './ambient.ts'
import { shadowedTokensViaMeter } from './host-tokens.ts'
import { DEFAULT_AMBIENT_MAX_CHARS, kernelConfigFor, type AmbientConfig } from './config.ts'
import { isPluginWrittenCompaction } from './block-ledger.ts'
import {
  ACP_SETTINGS_NAMESPACE,
  AcpPluginConfigSchema,
  AcpSettingsSchema,
  describeSettingsChange,
  filterSettingsEntry,
  liveSettingsFromRefs,
  makeSettingsCommandSurface,
  resolveAcpSettings,
  type AcpSettings,
  type AcpSettingsInput,
  type AcpSettingsService,
  type LegacySettingsService,
  type SettingsCommandSurface,
} from './settings.ts'
import { PRESETS, PRESET_NAMES, isPresetName, resolvePreset, type NudgePreset, type PresetName } from './presets.ts'

export { AcpStateStore } from './state.ts'
export { DEFAULT_AMBIENT_MAX_CHARS, kernelConfigFor, type AmbientConfig, type KernelConfigInput } from './config.ts'
export { ambientIdentityOf, composeAmbientFrame, renderAmbientBody, type AmbientJobRegistry, type AmbientJobView } from './ambient.ts'
export { AMBIENT_FRAME_PREFIX, ambientTurnOfText, isAmbientRow } from './messages.ts'
export { ambientGuardSeqOf } from './region.ts'
export {
  PRESETS,
  PRESET_NAMES,
  isPresetName,
  resolvePreset,
  type NudgePreset,
  type PresetName,
} from './presets.ts'
export { ACP_SYSTEM_PROMPT, ACP_SYSTEM_PROMPT_ORDER } from './system-prompt.ts'
export {
  DEFAULT_PROMPTS,
  DEFAULT_RESOLVED,
  renderSystemPrompt,
  renderTemplate,
  resolvePrompts,
  type AcpPrompts,
  type NudgePrompts,
  type PromptInput,
  type PromptOverride,
  type RangeTablePrompts,
  type ResolvedPrompts,
  type ToolPrompts,
} from './prompts.ts'
export { makeTools, type ToolEnvironment } from './tools.ts'
export { acpCommand } from './commands.ts'
export { buildNudge, resolveTokenCount, EMERGENCY_NUDGE_MAX_PER_TURN, type NudgeEnvironment, type NudgeOutcome } from './nudge.ts'
export {
  DEFAULT_CONTEXT_WINDOW,
  detectContextWindow,
  projectedContextWindow,
  windowSourceLabel,
  type AcpWindow,
} from './window.ts'
export {
  AlreadyCompressedRangeError,
  rebuildBlockLedger,
  resolveSurfaceRange,
  runCompactionTransaction,
  shadowedSeqsOf,
  findOpenTurn,
  assertNoActiveCompaction,
  blockRegistry,
  blockRefForSummarySeq,
  compactionIdsOfKernelBlocks,
  summarySeqOfKernelBlock,
  expandShadowedSeqs,
  hideCompressToolPair,
  stripOrphanedSurfaceToolMessages,
  type AcpBlockLedgerEntry,
  type CompactionTransactionInput,
  type ResolvedSurfaceRange,
} from './region.ts'
export {
  dedupeSupersededSnapshots,
  eventsToCoreMessages,
  projectEvent,
  surfaceCoreMessages,
  surfaceEventsOf,
  extractEventText,
} from './messages.ts'
export {
  ACP_SETTINGS_NAMESPACE,
  AcpPluginConfigSchema,
  AcpSettingsSchema,
  describeSettingsChange,
  filterSettingsEntry,
  isVolatileRef,
  liveSettingsFromRefs,
  makeSettingsCommandSurface,
  parseSettingValue,
  resolveAcpSettings,
  SETTINGS_KEYS,
  SETTING_DEFAULTS,
  unwrapVolatile,
  VOLATILE_WRITE,
  type AcpSettings,
  type AcpSettingsDescriptor,
  type AcpSettingsInput,
  type AcpSettingsService,
  type LegacySettingsService,
  type SettingsChangeEffect,
  type SettingsCommandSurface,
  type SettingsKey,
} from './settings.ts'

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
export type ForceCompressMode = 'off' | 'tools-only'

export interface AcpConfig {
  /**
   * The context window used for pressure decisions, in tokens. When omitted,
   * `autoModelContextLimit` (default true) resolves it automatically: the live
   * host session projection (`contextPressure.contextWindow`) is preferred,
   * then the model's real window is probed via
   * `agent.ctx.llm.resolveModelInfo(provider, model)`; an explicit value
   * always wins and disables both.
   */
  readonly modelContextLimit?: number
  /** Auto-resolve the real context window: host session projection first, then the LLM runtime probe. Default true. */
  readonly autoModelContextLimit: boolean
  /** Nudge window lower bound (usage fraction; validation only — the growth-driven trigger has no percentage floor). Kernel default 0.45 — same as billion-context-pi. */
  readonly nudgeMinContextLimitPct?: number
  /**
   * Nudge window upper bound — over-limit guarantee line: above this the
   * kernel injects a nudge regardless of growth or cadence. Engine default
   * 0.70 (deliberately BELOW the kernel/billion-context-pi default 0.75 and
   * the host compaction-basic auto-compaction line 0.80, so the forced nudge
   * always fires first); an explicit value wins over this default — a
   * same-name key in `coreOverrides.nudge` wins over both (it merges last).
   */
  readonly nudgeMaxContextLimitPct?: number
  /**
   * Emergency nudge threshold (bypasses the per-turn dedup, but is capped at
   * EMERGENCY_NUDGE_MAX_PER_TURN = 3 injections per user turn — issue #108).
   * Engine default 0.85 (down from the kernel/billion-context-pi default 0.95:
   * 95% leaves the model no room to act before the API rejects, and the host's
   * 80% compaction-basic line shadows it in standard/code/cordis modes).
   */
  readonly nudgeEmergencyThresholdPct?: number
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
  readonly preset?: PresetName
  /**
   * Any other acp-kernel Config override (billion-context-pi's `coreOverrides`
   * escape hatch). Merge order per section: kernel defaults → the engine pct
   * knobs above → these keys land LAST, so a same-name key here wins.
   */
  readonly coreOverrides?: Partial<import('acp-kernel').Config>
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
  readonly countTokens?: (text: string) => number
  /** Register the four model tools on `ctx.tools`. Default true. */
  readonly autoTools: boolean
  /** Register the `/acp-prune` command on `ctx.commands`. Default true. */
  readonly autoCommand: boolean
  /** Inject the nudge into `agent/pre-step` when the kernel recommends it. Default true. */
  readonly autoNudge: boolean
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
  readonly forceCompress?: ForceCompressMode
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
  readonly forceCompressPlugins?: readonly string[]
  /**
   * How many consecutive provider-confirmed context-overflow failures one
   * agent may answer with an emergency compaction + retry before the original
   * error is preserved (mirrors compaction-basic's `maxOverflowRetries`;
   * default 1, the host's own default). The budget resets when the agent
   * makes progress (an assistant message lands) or returns to idle, so a
   * request that cannot be repaired cannot retry forever.
   */
  readonly maxOverflowRetries?: number
  /**
   * Escape hatch: disable the runtime-settings integration entirely
   * (composition-layer ONLY — deliberately not exposed through the settings
   * layer itself: a switch that turns off its own plumbing could not be
   * reached if the plumbing broke). Default: enabled.
   */
  readonly settingsEnabled?: boolean
  /** Per-stage prompt template overrides (nudge / range table / system prompt / tool descriptions). See docs/configurable-prompts-design.md. */
  readonly prompts?: AcpPrompts
  /**
   * Host-state frame (`[ACP-STATE]`) injection: a tail row rebuilt every turn
   * from live host state (today the background-job ledger). See src/ambient.ts.
   * Default: enabled, 600 chars.
   */
  readonly ambient?: AmbientConfig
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
  readonly ambientProvider?: (agent: Agent) => string | null | Promise<string | null>
}

/**
 * Name of the compression tool this plugin registers (`src/tools.ts`).
 * `forceCompress: 'tools-only'` narrows an agent to exactly this tool.
 */
const COMPRESS_TOOL_NAME = 'compress'

const DEFAULT_CONFIG: AcpConfig = {
  autoModelContextLimit: true,
  autoTools: true,
  autoCommand: true,
  autoNudge: true,
  forceCompress: 'off',
  // Same default as the host's compaction-basic policy: one owned retry per
  // unrelieved overflow, then the original error is preserved.
  maxOverflowRetries: 1,
  // Nudge thresholds: engine defaults 0.70/0.85 — deliberately below the
  // kernel/billion-context-pi 0.75/0.95. 0.95 leaves no room to act before
  // the API rejects, and the host's compaction-basic line (thresholdRatio
  // 0.80) shadows it in standard/code/cordis modes; 0.70 keeps the forced
  // over-limit nudge ahead of that 80% line. Explicit values always win
  // against these defaults — `coreOverrides` merges last and beats them on
  // same-name keys.
  nudgeMaxContextLimitPct: 0.7,
  nudgeEmergencyThresholdPct: 0.85,
}

/**
 * The full text of the newest `[ACP-STATE]` row still visible on the surface, or
 * null.
 *
 * Scans the surface (not the log) on purpose: a row that compression already
 * shadowed is no longer something the model can see, so comparing against it
 * would suppress a frame whose content the model actually lost. Only the newest
 * match matters — older frames are superseded by construction.
 *
 * Returns the WHOLE row (marker line included) because dedup must distinguish
 * "same frame, later step of the same turn" from "same jobs, new turn": the
 * marker's `turn=` is the only field that differs, and it is load-bearing for the
 * guard set (see `ambientGuardSeqOf`).
 */
function latestAmbientTextOf(session: Session): string | null {
  const nodes = session.surface.nodes
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = eventAtOf(session, nodes[index]!)
    if (event === undefined || !isAmbientRow(event)) continue
    return extractEventText(event)
  }
  return null
}

export function resolveAcpConfig(config: Partial<AcpConfig> = {}): AcpConfig {
  const resolved = resolvePresetThresholds({ ...DEFAULT_CONFIG, ...config }, config)
  assertNudgeThresholdOrder(resolved)
  if (resolved.forceCompress !== 'off' && resolved.forceCompress !== 'tools-only') {
    throw new Error(`forceCompress must be 'off' or 'tools-only' (got ${JSON.stringify(resolved.forceCompress)})`)
  }
  const maxOverflowRetries = resolved.maxOverflowRetries ?? 1
  if (!Number.isInteger(maxOverflowRetries) || maxOverflowRetries < 0) {
    throw new Error(`maxOverflowRetries must be a non-negative integer (got ${maxOverflowRetries})`)
  }
  // Write the validated value BACK: an explicit `maxOverflowRetries: undefined`
  // in a Partial config survives the `{ ...DEFAULT_CONFIG, ...config }` spread
  // as `undefined`, and the request-error listener must never read that as
  // "budget 0" (recovery silently disabled while the config says default).
  return { ...resolved, maxOverflowRetries }
}

/**
 * Apply `config.preset`, if one was given: an unknown name throws here at
 * construction, and the preset fills ONLY the thresholds the caller left unset.
 */
function resolvePresetThresholds(base: AcpConfig, config: Partial<AcpConfig>): AcpConfig {
  if (base.preset === undefined) return base
  // Fail fast on an unknown preset name (same contract as prompt-template
  // validation): a typo must break construction, never silently fall back to
  // the engine defaults.
  const preset = resolvePreset(base.preset)
  // Precedence: explicit value > preset > engine default. Read the caller's
  // EXPLICIT choices from `config`, not from `base` — base already merged
  // DEFAULT_CONFIG, so `base.X ?? preset.X` would let the engine default (e.g.
  // max 0.70) mask the preset. `config.X ?? preset.X` keeps an explicit value
  // while letting the preset fill anything the caller left unset.
  return {
    ...base,
    nudgeMinContextLimitPct: config.nudgeMinContextLimitPct ?? preset.nudgeMinContextLimitPct,
    nudgeMaxContextLimitPct: config.nudgeMaxContextLimitPct ?? preset.nudgeMaxContextLimitPct,
    nudgeEmergencyThresholdPct: config.nudgeEmergencyThresholdPct ?? preset.nudgeEmergencyThresholdPct,
  }
}

/**
 * The settings-layer view of the RAW composition row: its six scalar knobs,
 * plus — when the row names a preset — the preset values for the thresholds
 * the row leaves unset.
 *
 * Every kernel consumer reads those six knobs through `readSettingsSource()`,
 * never from `this.config` (where `resolveAcpConfig` already applied the
 * preset). Seeding the live snapshot and the seam's base layer from the raw
 * row alone would therefore drop the preset entirely: a preset-only row
 * (`{ preset: 'aggressive' }`) resolves to `{}` there, and the schema
 * defaults (0.70 / 0.85) silently win — issue #176. Filling the absent
 * thresholds with the preset's values keeps explicit > preset > default on
 * the live read path exactly as on `this.config` (only ABSENT keys are
 * filled, so an explicit value on the row still outranks its preset).
 */
function presetFilledSettingsEntry(config: Partial<AcpConfig>): AcpSettingsInput {
  const entry = filterSettingsEntry(config)
  if (config.preset === undefined) return entry
  // Safe to re-resolve: an unknown name already threw in resolveAcpConfig,
  // which runs earlier in the same constructor.
  const preset = resolvePreset(config.preset)
  return {
    ...entry,
    nudgeMinContextLimitPct: config.nudgeMinContextLimitPct ?? preset.nudgeMinContextLimitPct,
    nudgeMaxContextLimitPct: config.nudgeMaxContextLimitPct ?? preset.nudgeMaxContextLimitPct,
    nudgeEmergencyThresholdPct: config.nudgeEmergencyThresholdPct ?? preset.nudgeEmergencyThresholdPct,
  }
}

/**
 * Construction-time guard on the resolved nudge thresholds.
 *
 * The kernel tolerates an inverted window: `validateConfig` only *warns* when a
 * turn runs ("Thresholds may not fire correctly"), it never rejects the config.
 * That leaves a silent trap on this feature — combining a preset with a single
 * explicit override is the whole point of the precedence rule, and it can
 * produce e.g. `preset: 'preserve'` (min 0.55) + `nudgeMaxContextLimitPct:
 * 0.5`, where the over-limit line sits below… and an emergency line above it
 * fires first, inverting what the user asked for. We own this merge, so we
 * reject the merged result loudly instead of shipping a window that quietly
 * does something else.
 *
 * Only values that are actually set are compared: an omitted `min` falls back
 * to the kernel default (0.45) inside the kernel, and mirroring that constant
 * here would duplicate kernel state we deliberately do not track.
 */
function assertNudgeThresholdOrder(config: AcpConfig): void {
  const { nudgeMinContextLimitPct: min, nudgeMaxContextLimitPct: max, nudgeEmergencyThresholdPct: emergency } = config
  const describe = `min ${min ?? 'kernel default'} / max ${max ?? 'kernel default'} / emergency ${emergency ?? 'kernel default'}`
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error(`nudge thresholds are inverted (${describe}) — nudgeMinContextLimitPct must be <= nudgeMaxContextLimitPct`)
  }
  if (max !== undefined && emergency !== undefined && max > emergency) {
    throw new Error(`nudge thresholds are inverted (${describe}) — nudgeMaxContextLimitPct must be <= nudgeEmergencyThresholdPct`)
  }
  if (min !== undefined && emergency !== undefined && min > emergency) {
    throw new Error(`nudge thresholds are inverted (${describe}) — nudgeMinContextLimitPct must be <= nudgeEmergencyThresholdPct`)
  }
}

/** One emergency context-overflow compaction, for the recovery log line. */
interface OverflowRecoveryResult {
  readonly start: number
  readonly end: number
  readonly shadowedSeqs: readonly number[]
  readonly shadowedTokenCount: number
}

/**
 * The ACP compaction backend. Subclasses the seam exactly like
 * `dsh-compaction-basic`; swaps summarization-driven compaction for
 * model-driven block compression without touching the agent loop.
 */
export class AcpCompactionEngine extends CompactionEngine {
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
  static readonly Config = AcpPluginConfigSchema
  /** The framework-agnostic ACP compression core, reused verbatim. */
  readonly kernel: CompressionCore
  /** Per-session kernel state. */
  readonly store: AcpStateStore
  /** Resolved engine configuration. */
  readonly config: AcpConfig
  /** Resolved prompt templates (validated at construction — fail-fast on template typos). */
  readonly prompts: ResolvedPrompts
  /**
   * The environment wired into tools / command / nudge. Exposed so tests (and
   * introspection) can assert the forwarding actually happened: the config
   * chain user config → this.config → env → kernelConfigFor is all OPTIONAL
   * fields, so a dropped forwarding line fails typecheck silently and would
   * revive lost-config bugs with every unit test green.
   */
  readonly env: ToolEnvironment

  private readonly lastNudgeTurn = new LruMap<string, number>(DEFAULT_SESSION_CACHE_LIMIT)
  /** Per-session emergency-nudge injection budget for the current user turn (issue #108). */
  private readonly emergencyNudges = new Map<string, { turn: number; count: number }>()
  /** Successful compress call ids awaiting their tool/result so the pair can be hidden. */
  private readonly compressCallIdsToHide = new Set<string>()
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
  private readonly forceCompressSessions = new Map<string, number>()
  /**
   * Drop every piece of forceCompress state for one session. Wired by the
   * constructor; used by the turn-boundary cleanup so a stale pin can never
   * leak into a new turn. 0.7.0: this only clears an in-memory map entry —
   * there is no tool restriction to dispose any more.
   */
  private releaseForceCompress: (sessionId: string) => void = () => {}
  /** Per provider/model route the resolved window (probe failures cached too). */
  private readonly windowCache = new Map<string, AcpWindow>()
  /** Live settings snapshot thunk (composition → user settings layer); swapped when the settings provider attaches (installSection on ≤0.1.6 lines, volatile-ref re-read on the ≥0.1.7 forms line). */
  private readSettingsSource: () => AcpSettings = () => resolveAcpSettings({})
  /** Hot-apply driver: re-reads the live source and runs the change diff; called once per agent step, a no-op unless something changed. */
  private resyncSettings: () => void = () => {}
  /** The settings service, captured lazily for /acp-prune config (undefined in provider-less processes). Structurally typed — both host lines' real services satisfy it. */
  private settingsService: AcpSettingsService | undefined
  /** /acp-prune config read/write surface. */
  readonly settingsCommand: SettingsCommandSurface
  /**
   * Host-state frame provider. Resolved ONCE at construction: an explicit
   * `ambientProvider` wins; otherwise the `ctx.jobs` ledger is adapted when the
   * composition provides it; otherwise null (no frame — see `AcpConfig`).
   */
  private readonly ambientProvider: ((agent: Agent) => string | null | Promise<string | null>) | null
  /** Hard cap on the frame body, in characters. */
  private readonly ambientMaxChars: number
  /** Per route the adapter's per-request output cap (the output reservation); null = undisclosed. */
  private readonly outputReservationCache = new Map<string, number | null>()
  /** Per-agent context-overflow recovery budget (mirrors the host's `overflowRetries`). */
  private readonly overflowRetries = new Map<Agent, number>()
  /** Per-session overflow agents, so session progress can reset the recovery budget. */
  private readonly overflowSessions = new Map<Session, Agent>()
  constructor(ctx: Context, config: Partial<AcpConfig> = {}) {
    super(ctx)
    // Class-mounted compositions arrive with the six knobs wrapped in volatile
    // refs (the loader resolves our static Config schema before construction);
    // unwrap them so preset resolution, the threshold-order assertion and the
    // config snapshot see plain values, not opaque objects.
    this.config = resolveAcpConfig({ ...config, ...liveSettingsFromRefs(filterSettingsEntry(config)) })
    // Install the operator's forced-compress whitelist into the classifier.
    // The classifier is a pure function with no config handle (it is called
    // from the protected-tail scan, the range scanner and the trace collector),
    // so the whitelist lives as module state there and the engine is its single
    // writer — at construction and on every settings application (the per-step
    // resync included). Reading it from `this.config` (rather than the raw
    // `config`) keeps a composition row and a live settings value resolving
    // identically.
    setForcedCompressPlugins(this.config.forceCompressPlugins)
    // Resolve + validate prompt templates BEFORE building env: a template typo
    // must fail engine construction, never silently leak into model context.
    this.prompts = resolvePrompts(config.prompts)
    const ports = this.config.countTokens !== undefined ? { countTokens: this.config.countTokens } : {}
    this.kernel = createCore(ports)
    // The kernel's docFeatures cache (per-doc search features) defaults to an
    // 8MB SOURCE-CHAR cap — sized for multi-session server processes. A DSH
    // profile is single-user and its search corpus (ALL shadowed originals)
    // routinely exceeds 8MB, so the default re-tokenizes the corpus on every
    // search_context call (issue #133: ~18s/call on a 40MB corpus, cold and
    // warm identical). The cap cannot be tuned DOWN instead — it evicts FIFO
    // and bills source chars only, so a cap below the corpus caches nothing
    // (measured: half the corpus → 1.1× on a repeat scan). 128MB covers the
    // largest reported session (17.6M shadowed tokens ≈ 70MB text). Retained
    // feature heap is 2.1×–51× the billed chars (content-dependent, measured)
    // — accepted, since the host already holds a log of that scale; the
    // arithmetic and the upstream root cause are in AGENTS.md rule 14.
    setDocCacheCap(128 * 1024 * 1024)
    this.store = new AcpStateStore()
    // Host-state frame wiring. The provider is resolved HERE, once: reading
    // `ctx.jobs` lazily per turn would re-resolve a service that can be absent
    // at construction but present later (cold-start races, see the tools block
    // above), while resolving it per turn also costs a lookup on a path that
    // runs on EVERY step. The job-ledger adapter below reads through a thunk so
    // a late-appearing service is still picked up.
    this.ambientMaxChars = Math.max(0, Math.trunc(this.config.ambient?.maxChars ?? DEFAULT_AMBIENT_MAX_CHARS))
    this.ambientProvider = this.config.ambient?.enabled === false
      ? null
      : this.config.ambientProvider ?? this.jobLedgerProvider(ctx)

    // ── Runtime settings seam (M6) ──────────────────────────────────────
    // The six settings-exposed knobs resolve as: schema default → composition
    // row subset (FILTERED — a raw row also carries prompts/coreOverrides/
    // countTokens, values that must never enter the settings layer) → the
    // host's user layer (~/.dsh/settings.yaml section on the legacy line,
    // profile entry config on the forms line). `current` is the live snapshot
    // every consumer reads; `applySettings` lands an incoming change (initial
    // call included) and runs the diff handler. The integration is an
    // OPTIONAL-service consumer: with no settings provider (plain npm-install
    // compositions) nothing registers and the engine behaves exactly as
    // composed — the same values, read through the same thunk.
    // The BASE layer the seam registers is the composition row's own scalar
    // subset, taken from the RAW row — not from `this.config`, which already has
    // engine defaults merged in; using it would turn every uncomposed key into a
    // `base` override that shadows the schema default (so /acp-prune config list would
    // report `base` for keys nobody composed, and a reset would keep the value).
    // One deliberate exception (issue #176): when the row names a preset, the
    // preset values for the thresholds the row leaves unset ARE added — every
    // kernel consumer reads the six knobs through `readSettingsSource()`, never
    // `this.config`, so without them a preset-only row resolves to `{}` here
    // and the schema defaults (0.70 / 0.85) silently win. Consequence: for a
    // composed preset, /acp-prune config list attributes those threshold keys to
    // `base` and a runtime reset falls back to the preset value, not the
    // engine default. `current` is the resolved snapshot reads start from; the
    // two differ only in which keys are PRESENT, never in the values they
    // resolve to.
    // On hosts whose loader validates our static Config schema (class-mounted
    // compositions), row values arrive wrapped in volatile refs — unwrap them
    // for one-shot reads, and keep the RAW filtered entry so the forms path can
    // re-read through those refs live (form writes commit into them in place).
    const compositionEntry = presetFilledSettingsEntry(config)
    // Construction-time snapshot — what "behaves exactly as composed" means.
    // Detach falls back to THIS, never to the mutable `current`: on the
    // legacy line the provider's own dispose hook resets the source to the
    // registered entry (which resolves to exactly these values), and on the
    // forms line the service dies while the last-applied values may no longer
    // be editable through any live surface — stranding them would be worse
    // than reverting to the composition.
    const initialCurrent: AcpSettings = resolveAcpSettings(liveSettingsFromRefs(compositionEntry))
    let current: AcpSettings = initialCurrent
    this.readSettingsSource = () => current
    const engine = this
    const applySettings = (): void => {
      const next = this.readSettingsSource()
      const prev = current
      current = next
      try {
        engine.onSettingsChanged(prev, next)
      } catch (error) {
        // The watcher callback runs inside the settings commit loop; a sync
        // throw must not escape into it (the loop logs and continues, but our
        // diff handler owns its failures — warn and keep the last good).
        this.ctx.logger.warn(`dsh-proactive-compaction: applying settings change failed: ${String(error)}`)
      }
    }
    this.resyncSettings = applySettings
    this.settingsCommand = makeSettingsCommandSurface(() => this.settingsService, () => current)
    // Detach cleanup shared by both supported paths: cordis disposes the value
    // an inject callback returns when the provider fiber unloads. Without it
    // the engine keeps a dead provider handle (/acp-prune config would still
    // report available and write into a disposed service). Reads fall back to
    // the CONSTRUCTION-TIME snapshot, not the mutable `current`: on the legacy
    // line the provider's own dispose hook resets the source to the registered
    // entry (which resolves to exactly these values), and on the forms line
    // freezing at whatever was last applied could strand values the operator
    // can no longer edit through any live surface. Order-independent either way.
    const detachSettings = (): void => {
      this.settingsService = undefined
      this.readSettingsSource = () => initialCurrent
    }
    if (this.config.settingsEnabled !== false) {
      // Two supported host shapes, detected at runtime (issue #193): the
      // ≤0.1.6 lines expose the legacy `installSection` section seam (the
      // standalone `installSettingsSection` helper this was written against
      // is gone — it is now a method on the provider); the ≥0.1.7 lines
      // expose SettingsForms, which builds its form from our static Config
      // schema and has no registration step at all. A settings-shaped
      // service speaking neither degrades with one warn (issue #173).
      ctx.inject(['settings'], (settingsCtx) => {
        // The service handle is read structurally: the seam's Context
        // augmentation differs per host line (and is absent whenever this
        // package's types stop importing dsh-settings) — feature detection
        // below only needs the runtime shape.
        const face = (settingsCtx as unknown as { settings?: unknown }).settings
        if (face === undefined || typeof face !== 'object') return undefined
        const service = face as Record<string, unknown>
        if (typeof service.installSection === 'function') {
          // LEGACY LINE (dsh-settings ≤ 0.1.6): register the composition-row
          // subset as the section's base layer; the provider pushes changes via
          // onChange and swaps the source thunk. UNWRAPPED values go across the
          // seam — volatile refs must never reach the provider's persistence
          // (they stringify to {}).
          const legacy = service as unknown as LegacySettingsService
          legacy.installSection(ctx, ACP_SETTINGS_NAMESPACE, AcpSettingsSchema, liveSettingsFromRefs(compositionEntry), {
            // The seam's source type follows the entry it registered, so `source`
            // is a partial view of the settings; re-resolve it into a
            // fully-defaulted snapshot so every reader sees the same shape the
            // composition path produced.
            setSource: (source) => {
              this.readSettingsSource = () => resolveAcpSettings(source())
            },
            onChange: applySettings,
          })
          this.settingsService = legacy
          return detachSettings
        }
        if (typeof service.describe === 'function' && typeof service.update === 'function' && typeof service.replace === 'function') {
          // FORMS LINE (dsh-settings ≥ 0.1.7): there is no registration step —
          // the profile entry IS the carrier (its id equals the bundle row's id),
          // and the volatile fields of our static Config schema are exactly what
          // its form exposes. Form writes commit into our fiber config's volatile
          // refs IN PLACE between steps and emit no event we receive, so swap the
          // thunk to re-read through the refs; agent/pre-step drives the diff.
          // The host's methods read instance state through `this` — keep the
          // original receiver (a cordis-injected face may be a proxy, and a
          // bare reference would rebind `this` to this wrapper object).
          this.settingsService = {
            describe: (service.describe as AcpSettingsService['describe']).bind(service),
            update: (service.update as AcpSettingsService['update']).bind(service),
            replace: (service.replace as AcpSettingsService['replace']).bind(service),
          }
          this.readSettingsSource = () => resolveAcpSettings(liveSettingsFromRefs(compositionEntry))
          // One-shot diagnostic: the forms line addresses settings by PROFILE
          // ENTRY ID, and we address the bundle row's id (`compaction-acp`).
          // If the operator renamed their own composition row, no descriptor
          // exists for us — without this warn, /acp-prune config would report
          // available while every write fails with an opaque entry error.
          try {
            const rows = (service.describe as AcpSettingsService['describe']).call(service)
            if (!rows.some((row) => String(row.ns) === ACP_SETTINGS_NAMESPACE)) {
              this.ctx.logger.warn(
                'dsh-proactive-compaction: SettingsForms is present but no profile entry named "compaction-acp" is visible — '
                + 'the six knobs keep their composition values; /acp-prune config needs a composition row with that id '
                + '(the bundle install provides it)',
              )
            }
          } catch {
            // A throwing describe() is a host defect, not ours to repair — the
            // command surface surfaces it loudly on first use instead.
          }
          return detachSettings
        }
        // DEGRADE: a settings-shaped service speaking neither API (a future
        // renamed line or a foreign implementation) — one warn, no capture:
        // capturing a half-matching handle would make /acp-prune config report
        // available and fail every write with opaque errors. Values keep
        // flowing from the composition row through the untouched thunk.
        this.ctx.logger.warn(
          'dsh-proactive-compaction: host settings service speaks neither installSection (dsh-settings <= 0.1.6) '
          + 'nor SettingsForms describe/update/replace (>= 0.1.7) — the compaction-acp settings section is '
          + 'unavailable; the six knobs keep their composition values',
        )
        return undefined
      })
    }

    const env: ToolEnvironment = {
      kernel: this.kernel,
      store: this.store,
      // The settings-exposed knobs read LIVE from the settings source, so a
      // settings.yaml edit (or /acp-prune config set) hot-applies to every
      // subsequent call — consumers never see stale numbers. (ToolEnvironment
      // fields are readonly properties; getters satisfy them.)
      get modelContextLimit() { return engine.readSettingsSource().modelContextLimit ?? DEFAULT_CONTEXT_WINDOW },
      get nudgeMinContextLimitPct() { return engine.readSettingsSource().nudgeMinContextLimitPct },
      get nudgeMaxContextLimitPct() { return engine.readSettingsSource().nudgeMaxContextLimitPct },
      get nudgeEmergencyThresholdPct() { return engine.readSettingsSource().nudgeEmergencyThresholdPct },
      coreOverrides: this.config.coreOverrides,
      // Display-only: which named preset produced the thresholds above (if any),
      // so /acp-prune status can name it. The resolved pct values above are what the
      // kernel actually reads — this field never feeds kernelConfigFor.
      preset: this.config.preset,
      windowFor: (agent) => this.windowFor(agent),
      prompts: this.prompts,
      compressCallIdsToHide: this.compressCallIdsToHide,
      settingsCommand: this.settingsCommand,
      get acpStatusProtectFlags() { return engine.readSettingsSource().acpStatusProtectFlags },
      get acpStatusCompressibleOnly() { return engine.readSettingsSource().acpStatusCompressibleOnly },
    }
    this.env = env

    // Tools and commands may not be registered yet on cold start: cordis
    // starts unrelated composition rows concurrently, so the first
    // `ctx.get('tools')` can legitimately be undefined even though the row
    // ships later in the file. HMR-style reloads always see them (already
    // present), but a fresh process races — the tools silently vanished on
    // restart. Register eagerly, then re-attempt when the service appears
    // (`internal/service`) or the app finishes booting (`ready`); guard so a
    // late callback never double-registers.
    const tools = ctx.get('tools')
    if (tools !== undefined) {
      for (const tool of makeTools(env)) tools.register(tool)
    } else {
      let done = false
      const registerTools = (): void => {
        if (done) return
        const registry = ctx.get('tools')
        if (registry === undefined) return
        done = true
        for (const tool of makeTools(env)) registry.register(tool)
      }
      ctx.on('internal/service', (name: unknown) => {
        if (name === 'tools') registerTools()
      })
    }
    const commands = ctx.get('commands')
    if (commands !== undefined) {
      commands.register(acpCommand(env))
    } else {
      let done = false
      const registerCommand = (): void => {
        if (done) return
        const registry = ctx.get('commands')
        if (registry === undefined) return
        done = true
        registry.register(acpCommand(env))
      }
      ctx.on('internal/service', (name: unknown) => {
        if (name === 'commands') registerCommand()
      })
    }
    // After a successful compress tool result is appended, hide its
    // call/result pair. The durable summary node was inserted mid-turn (before
    // the result), so leaving the pair visible would put a user message between
    // an assistant tool_calls block and its tool response — strict providers
    // reject that request with HTTP 400 (issue #18).
    // ── Prompt-level compression enforcement (0.7.0, forceCompress) ──────
    // 0.5.2–0.6.1 hidden every tool but `compress` via `tools.restrict()`.
    // Real-session measurement (2026-12-11) showed three bugs from that choice:
    //   (1) a failed compress never emits `compaction/summary`, the ONLY release
    //       gate, so the tool list stayed 75→4 for the whole turn and `read` /
    //       `job_kill` / `memory_log` became "unknown tool";
    //   (2) the 75→4 tool-list flip invalidated the prompt-prefix cache for two
    //       steps (~199K tokens re-sent uncached);
    //   (3) two plugins both calling restrict() intersect to a deadlock.
    // 0.7.0 enforces through PROMPT instead: the nudge copy is already
    // imperative; on a REPEAT nudge within the same turn we append one STABLE
    // strong instruction (constant text, no dynamic numbers → tail-KV reusable).
    // No tool is ever hidden, so none of the three bugs can occur.
    const FORCE_COMPRESS_INSTRUCTION =
      'COMPRESSION STILL REQUIRED — the previous nudge was not acted on. ' +
      'Call the compress tool NOW in this step and consume the ranges from the range table. ' +
      'Do not answer in prose and do not call any other tool until compress has succeeded.'
    this.releaseForceCompress = (sessionId: string): void => {
      this.forceCompressSessions.delete(sessionId)
    }
    ctx.on('session/event', (session, event) => {
      // Clear prompt escalation ONLY on a successful compress. The
      // compaction/summary event is the durable, authoritative "a block landed"
      // signal — a compress that returned `compress failed: …` never emits one,
      // so a failed/invalid compress keeps the escalation active (the next nudge
      // will append the strong instruction). Unlike tools.restrict, staying
      // escalated is harmless: it only affects prompt text, not tool access.
      if (event.type === 'compaction/summary' && this.forceCompressSessions.has(session.id)) {
        this.releaseForceCompress(session.id)
        ctx.logger.info(`dsh-proactive-compaction: forceCompress escalation cleared for session ${session.id} — compress succeeded`)
      }
      // 宿主原生 compaction 不经过 applyCompression，却同样会把上下文改写到
      // 一个新的更短视图；此前的 T1 回收窗口、post-fold 长度对和 drained
      // 锚点都描述旧负载，不能继续参与新视图的健康判断。当前插件写出的
      // summary 始终带 block-ledger 标记（旧格式带顶层 tier），只清理其他
      // summary，避免把刚记录的真实 fold 证据清掉。cadence 基线保留，交给
      // 下一次 processTurn 按实际较低的 tokenCount 校准。
      if (event.type === 'compaction/summary') {
        const data = event.data as {
          rawOutput?: unknown
          tier?: unknown
          kernelBlockId?: unknown
        }
        const pluginWritten = isPluginWrittenCompaction(data)
        if (!pluginWritten) {
          const state = this.store.stateFor(session)
          this.store.set(session, {
            ...state,
            nudge: {
              ...state.nudge,
              t1HarvestStall: false,
              t1HarvestWindow: [],
              lastT1FirePending: undefined,
              foldPending: false,
              prevFoldTokens: undefined,
              lastFoldTokens: undefined,
              drainedTokens: undefined,
            },
          })
        }
      }
      // An assistant message on a session that just overflowed means the retry
      // (or a later request) made progress: reset that agent's overflow budget
      // so a FUTURE overflow gets a fresh recovery chance (host parity).
      if (event.type === 'assistant/message') {
        const overflowAgent = this.overflowSessions.get(session)
        if (overflowAgent !== undefined) {
          this.overflowRetries.delete(overflowAgent)
          // Drop the reverse lookup as well: it exists ONLY to find the agent
          // whose budget must be reset, and both terminal paths (progress, or
          // idle after an unrelieved overflow) walk through here — keeping it
          // would retain the session and its state for the engine's lifetime.
          this.overflowSessions.delete(session)
        }
      }
      if (event.type !== 'tool/result') return
      // One shared extractor (rule 10): message-level field first, then the
      // nested tool-result block, then source.callId — one implementation for
      // call/result pairing everywhere, never a per-listener copy.
      const callId = toolCallIdOfResultEvent(event)
      if (typeof callId !== 'string' || !this.compressCallIdsToHide.has(callId)) return
      this.compressCallIdsToHide.delete(callId)
      // session.append is NOT reentrant: calling it synchronously inside this
      // session/event dispatch (the outer append still holds the reentry lock)
      // throws "session append cannot reenter while another append is being
      // published" on live, store-attached sessions, and the dispatcher
      // silently swallows the error — the hide would be a no-op. Defer it to a
      // microtask: microtasks drain after the append fully publishes and
      // before the agent loop resumes, so the pair is hidden before the next
      // request is built.
      deferCompressPairHide(session, callId, event.seq, (error) => {
        ctx.logger.warn(`dsh-proactive-compaction: hide compress call/result pair failed: ${String(error)}`)
      })
    })
    ctx.on('agent/pre-step', async (payload, next) => {
      // forceCompress turn boundary: clear any pin left over from a PREVIOUS
      // turn before anything else runs. A user stop / hard kill never emits
      // `agent/status:'idle'`, so the pin would otherwise survive into the next
      // turn and silently narrow its very first request to compress-only even
      // when no nudge fires. The open turn comes from the FULL log (turn/start
      // is not a surface event — same source the ambient frame uses). Early —
      // before the autoNudge early-return — so a nudge-disabled session is
      // cleaned too. Only a pin recorded in a DIFFERENT turn is stale: within
      // one turn the same pin must survive every subsequent step/llm call.
      if (this.config.forceCompress === 'tools-only') {
        const session = payload.agent.session
        const pinnedTurn = this.forceCompressSessions.get(session.id)
        if (pinnedTurn !== undefined) {
          const openTurn = findOpenTurn(sessionEventsOf(session))
          if (openTurn !== null && openTurn !== pinnedTurn) {
            this.releaseForceCompress(session.id)
          }
        }
      }
      // A crash-interrupted tool leaves an orphan call/result on the surface:
      // it corrupts the pairing balance cache AND can 400 the next request
      // (strict providers reject tool messages without their call/response).
      // Clean them before EVERY step — not only when a nudge fires — so a
      // low-pressure session never hits the orphan 400 (issue #18). No call is
      // in flight at pre-step (the previous step's tools all landed), so the
      // default empty in-flight set is safe.
      stripOrphanedSurfaceToolMessages(payload.agent.session)
      // TASK-3 插桩补口：把会话的全量消息主动扫一遍。原先只等分类器被调用，
      // 于是 `assistant/message` 与 `tool/result` 两个通道要等到会话真的发生
      // 压缩才被采到，`agent/inbox/spliced` 通道则永远采不到（它不是 surface
      // 事件）。放在这里是因为它是宿主每步必过的钩子，且在 `autoNudge` 早退
      // 之前 —— 关掉自动 nudge 也不会漏采。插桩默认关闭，开关未置位时零成本。
      traceSessionEvents(payload.agent.session)
      // Hot-apply settings BEFORE any knob is read this step (issue #193): on
      // the forms line, writes committed between steps land in our volatile
      // refs with no event we receive — this re-read is what applies them.
      engine.resyncSettings()
      if (!engine.readSettingsSource().autoNudge) return next()
      const decision = await next()
      if (decision.kind === 'reject') return decision
      const window = await this.windowFor(payload.agent)
      const outcome = buildNudge(
        payload.agent,
        { ...env, modelContextLimit: window.limit },
        this.lastNudgeTurn,
        this.emergencyNudges,
        () => {
          // The kernel still wants an emergency nudge but the per-turn budget
          // is spent: log WHY the model stops receiving nudges instead of
          // letting the silence look like a bug (issue #108 review).
          ctx.logger.warn(
            `dsh-proactive-compaction: emergency nudge suppressed — per-turn budget of ${EMERGENCY_NUDGE_MAX_PER_TURN} spent (session ${payload.agent.session.id}); pressure is still above the emergency threshold`,
          )
        },
      )
      if (outcome === null) return decision
      // forceCompress: a kernel nudge fired → escalate prompt pressure for THIS
      // turn, until a compress succeeds or the turn ends.
      //
      // Prompt-level escalation (0.7.0): a kernel nudge sets the pin for this
      // turn. The pin does NOT hide tools; it only arms a separate pre-step
      // listener (registered below) that appends a STABLE strong instruction on
      // EVERY subsequent step until a compress succeeds or the turn ends. This
      // mirrors the old tools.restrict timing exactly — nudge first, enforce
      // from the next step — without any of its three cache/tool-deadlock bugs.
      if (this.config.forceCompress === 'tools-only') {
        const session = payload.agent.session
        this.forceCompressSessions.set(
          session.id,
          findOpenTurn(sessionEventsOf(session)) ?? 0,
        )
      }
      return { kind: 'enter', messages: [...decision.messages, outcome.message] }
    })
    // ── Prompt-level enforcement (0.7.0) ───────────────────────────────────
    // Registered AFTER the nudge listener, so it runs INNERMOST: cordis waterfall
    // calls handlers in registration order and each awaits next() first. That
    // means this listener sees the pin from the PREVIOUS step (the nudge listener
    // sets it only in its after-next phase), giving the exact "nudge now, enforce
    // from the next step" timing of the old tools.restrict mechanism — but via a
    // stable prompt message instead of a tool-list mutation.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      if (this.config.forceCompress !== 'tools-only') return decision
      const session = payload.agent.session
      const pinnedTurn = this.forceCompressSessions.get(session.id)
      if (pinnedTurn === undefined) return decision
      const openTurn = findOpenTurn(sessionEventsOf(session))
      if (openTurn !== null && openTurn !== pinnedTurn) return decision
      // The model is still in a pinned, un-relieved turn: append one STABLE
      // strong instruction. Text is constant (no pct / step number), so the tail
      // KV cache is reusable across every enforced step of this turn.
      return {
        ...decision,
        messages: [...decision.messages, createUserMessage({
          content: [{ type: 'text', text: FORCE_COMPRESS_INSTRUCTION }],
          // `form: 'all'` (docs/form-spec.md): this row is re-appended on every
          // enforced step while the pin holds, so every individual copy is
          // disposable — the next step rebuilds it. Declaring `all` keeps our
          // own producer inside the three-tag contract instead of inventing a
          // private vocabulary the classifier would have to treat as protected.
          source: { kind: 'plugin:dsh-proactive-compaction', plugin: 'dsh-proactive-compaction', form: 'all' },
        })],
      }
    })
    // ── Host-state frame (ambient) ──────────────────────────────────────
    // A SEPARATE listener from the nudge above, deliberately. Both must append a
    // message to the same waterfall step, and a waterfall handler may call
    // `next()` exactly once — folding the frame into the nudge listener would
    // tie it to `autoNudge` (a user who turns nudges off would silently lose the
    // job ledger) and would make its position depend on the nudge early-return.
    // Two listeners nest instead: the FIRST registered handler is the outermost
    // (cordis `waterfall` shifts callbacks in registration order), so the nudge
    // listener — registered above — wraps this one and appends its message LAST.
    // Both land at the tail, with the frame immediately before the nudge: the
    // imperative nudge stays the final thing the model reads.
    //
    // The `decision.messages.length === 0` rules in dsh-agent-loop are the hard
    // constraint here: a step-0 decision with no messages ENDS the turn, and a
    // turn-end decision with no messages breaks the loop. So a null/empty body
    // must return the decision UNCHANGED — never a freshly built empty array.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      // A rejected step has no request to carry a frame; and there is no point
      // composing one.
      if (decision.kind === 'reject') return decision
      if (this.ambientProvider === null) return decision
      let body: string | null
      try {
        body = await this.ambientProvider(payload.agent)
      } catch (error) {
        // The frame is an optimisation, never a correctness requirement: a host
        // ledger that throws (or a user provider with a bug) must not fail the
        // step. Log once per occurrence and continue with the untouched
        // decision — the model still runs, it just does not see the frame.
        ctx.logger.warn(`dsh-proactive-compaction: host-state frame skipped — provider failed: ${String(error)}`)
        return decision
      }
      if (body === null || body.trim() === '') return decision
      const session = payload.agent.session
      // The FULL log, never the surface: `turn/start` / `turn/end` are not
      // message events, so the host's SURFACE_EVENT_TYPES excludes them and
      // `findOpenTurn(surfaceEventsOf(…))` can only ever return null — the
      // `?? 0` fallback then stamped EVERY frame `turn=0`. That was a silent
      // correctness bug, not a cosmetic one: `ambientGuardSeqOf` reads the open
      // turn from the full log too, so a mismatch (`0` vs the real `2`) made it
      // return null and drop the frame from the guard set — the row the model
      // needs most could be folded into a summary and stay frozen there as
      // "no jobs running". Same source as nudge.ts / region.ts.
      const turn = findOpenTurn(sessionEventsOf(session)) ?? 0
      const text = composeAmbientFrame(turn, body)
      // Dedup compares the frame's IDENTITY — the full row minus the elapsed-time
      // fields — turn stamp included. Two deliberate halves:
      //
      //  · elapsed fields OUT: `elapsedOf` is a wall clock reading, so a frame
      //    describing a live job differs from its own previous copy on every
      //    step even when nothing actionable changed. Comparing raw text made
      //    this check never fire for a running job and re-injected the frame once
      //    per step — each row invalidating the prompt-prefix cache for zero new
      //    information (measured: 8 frames in one 16-step turn, all describing
      //    the same already-exited job). See `ambientIdentityOf`.
      //  · turn stamp IN: within one turn an identical body is an identical row
      //    (skip). Across turns the stamp MUST differ — reusing the previous
      //    turn's row would leave the frame stamped with a turn that is no longer
      //    open, and `ambientGuardSeqOf` would then guard nothing (it matches the
      //    embedded ordinal against the open turn), trading one message for
      //    losing the protection entirely.
      const previous = latestAmbientTextOf(session)
      if (previous !== null && ambientIdentityOf(previous) === ambientIdentityOf(text)) return decision
      return {
        kind: 'enter',
        messages: [...decision.messages, createUserMessage({
          content: [{ type: 'text', text }],
          // 环境帧是状态快照：最新一条必须留在当前回合，旧回合的已被新快照覆盖，
          // 声明 latest 才能让投影层与内核原文保护都把它当可折叠内容。
          source: { kind: 'plugin:dsh-proactive-compaction', plugin: 'dsh-proactive-compaction', form: 'latest' },
        })],
      }
    })
    // ── Context-overflow recovery (M5) ─────────────────────────────────
    // The seam rethrows a failed request unless a listener answers
    // `agent/request-error` with `{ kind: 'retry' }` (dsh-agent-loop), and
    // docs/dsh-porting-verification.md (architecture fact 2) says the ACP
    // engine should copy compaction-basic's two automatic listeners. The
    // pressure half is deliberately NOT copied — ACP stays model-driven, the
    // pre-step listener above only nudges — but the overflow half is the ONE
    // automatic action: on a provider-confirmed CONTEXT_WINDOW_EXCEEDED the
    // engine emergency-compacts the largest eligible block (a durable,
    // model-free marker summary; originals stay in the log for
    // search_context/decompress) and asks the loop to retry. Without this
    // listener the error was rethrown unretried.
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      this.overflowRetries.delete(agent)
      this.overflowSessions.delete(agent.session)
      // forceCompress is NOT released here. `agent/status:'idle'` is not emitted
      // on a user stop or a hard kill, so it is not a reliable boundary. The pin
      // is instead scoped to the turn and cleared at the next pre-step when the
      // open turn changes (see the forceCompress block at the top of the pre-step
      // listener), or early on a successful compress via session/event.
    })
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowSessions.set(agent.session, agent)
      const retries = this.overflowRetries.get(agent) ?? 0
      // `resolveAcpConfig` normalizes the value, so this fallback only guards a
      // future config shape; it MUST stay 1 (the host's own default) — reading 0
      // here would disable overflow recovery for a key that was never set to 0.
      const max = this.config.maxOverflowRetries ?? 1
      if (retries >= max) {
        this.ctx.logger.warn(
          `dsh-proactive-compaction: context-overflow recovery budget spent (${max} retries) for session ${agent.session.id}; preserving the original request error`,
        )
        return next()
      }
      const generation = agent.session.surface.replaceGeneration
      let result: OverflowRecoveryResult | null
      try {
        result = await this.compactForOverflow(agent, signal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          // The durable transaction landed but the follow-through threw: the
          // surface shrank, so retrying from the replacement surface is the
          // best move even though the bookkeeping failed.
          this.ctx.logger.warn(
            `dsh-proactive-compaction: context-overflow compaction failed after durable surface progress: ${message}; retrying from the replacement surface`,
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        this.ctx.logger.warn(
          `dsh-proactive-compaction: context-overflow compaction failed: ${message}; ${signal.aborted ? 'cancellation prevents retry' : 'preserving the original request error'}`,
        )
        return next()
      }
      if (signal.aborted || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) {
        this.ctx.logger.info(
          `compaction (context overflow recovery): shadowed ${result.shadowedSeqs.length} surface nodes (seqs ${result.start}-${result.end}, ~${result.shadowedTokenCount} tokens)`,
        )
      }
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
    // The load-bearing ACP guidance lives in the system prompt ONCE; nudges
    // stay short and advisory (model-driven: the model decides). The
    // systemPrompt service may not be registered yet on cold start (cordis
    // starts unrelated composition rows concurrently), so apply the same
    // retry pattern as tools and commands: eager registration, then
    // re-attempt when the service appears via `internal/service`; guard so a
    // late callback never double-registers.
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt !== undefined) {
      systemPrompt.section({
        name: 'dsh-proactive-compaction',
        order: ACP_SYSTEM_PROMPT_ORDER,
        text: renderSystemPrompt(this.prompts),
      })
    } else {
      let done = false
      const registerSystemPrompt = (): void => {
        if (done) return
        const registry = ctx.get('systemPrompt')
        if (registry === undefined) return
        done = true
        registry.section({
          name: 'dsh-proactive-compaction',
          order: ACP_SYSTEM_PROMPT_ORDER,
          text: renderSystemPrompt(this.prompts),
        })
      }
      ctx.on('internal/service', (name: unknown) => {
        if (name === 'systemPrompt') registerSystemPrompt()
      })
    }
  }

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
  private jobLedgerProvider(ctx: Context): (agent: Agent) => string | null {
    return (agent: Agent) => {
      const registry = ctx.get('jobs') as AmbientJobRegistry | undefined
      if (registry === undefined || typeof registry.list !== 'function') return null
      // Owner-scoped list: the host returns jobs owned by this session PLUS
      // unowned ones — exactly the set this agent could collide with. A ledger
      // that throws propagates to the listener, which logs and skips the turn
      // rather than failing the step.
      const jobs = registry.list(agent.session.id)
      return renderAmbientBody(jobs, { maxChars: this.ambientMaxChars })
    }
  }

  async windowFor(agent: Agent): Promise<AcpWindow> {
    const live = this.readSettingsSource()
    if (live.modelContextLimit !== undefined) {
      return { limit: live.modelContextLimit, source: 'explicit' }
    }
    // The per-route output cap must be looked up against the session's LIVE
    // route or it lags one switch behind (a stale agent.options snapshot names
    // the PREVIOUS route) — routeFor owns that fallback chain for every caller.
    const { provider, model } = routeFor(agent)
    const key = `${provider}\0${model}`
    // Projection source first: it reflects the live route (agent.options is a
    // stale snapshot after a model switch), and it is not cached here because
    // the projection itself refreshes on every request — caching would freeze
    // the old model's window for the whole process (the false-EMERGENCY trap).
    // Only consulted when auto detection is enabled (same gate as the probe).
    if (live.autoModelContextLimit) {
      const projected = projectedContextWindow(agent)
      if (projected !== null) {
        // The window comes from the live projection; the output cap comes from
        // the (cached) model probe for the LIVE route — the projection schema
        // carries no cap, so the cap follows the live provider/model resolved
        // above (agent.options only as the pre-first-request fallback).
        const cap = await this.outputCapFor(agent, provider, model)
        return this.applyReservation({ limit: projected, source: 'projection', provider, model }, cap)
      }
    }
    const cached = this.windowCache.get(key)
    if (cached !== undefined) return cached
    let window: AcpWindow
    let cap: number | null = null
    if (!live.autoModelContextLimit) {      window = { limit: DEFAULT_CONTEXT_WINDOW, source: 'default', provider, model }
    } else {
      const probe = await probeModelWindow(agent, provider, model)
      cap = probe.outputReservation
      if (probe.contextWindow === null) {
        // Probe failures are cached below too, so the 128K fallback sticks for
        // the whole process lifetime — a gateway operator who fixes the model
        // API must restart (or set modelContextLimit) before the probe retries.
        // Warn loudly instead of failing silently: pressure numbers computed
        // against the fallback are what issue #63's false emergency nudges
        // came from (a gateway that disclosed no window read as ~55% of 128K
        // when the real window was 1M).
        this.ctx.logger.warn(
          `dsh-proactive-compaction: context-window auto-detection failed for ${provider}/${model} — using the ${DEFAULT_CONTEXT_WINDOW} fallback (change modelContextLimit or autoModelContextLimit via /acp-prune config — or restart — to re-probe)`,
        )
        window = { limit: DEFAULT_CONTEXT_WINDOW, source: 'default', provider, model, probeFailed: true }
        cap = null // the probe failed or disclosed nothing — no cap either
      } else {
        window = { limit: probe.contextWindow, source: 'auto', provider, model }
      }
    }
    window = this.applyReservation(window, cap)
    this.windowCache.set(key, window)
    return window
  }

  /**
   * Diff handler for runtime settings changes: drop the window cache when a
   * window-related key changed (probe FAILURES are cached too — clearing is
   * what lets the next pre-step re-probe after a fix), clear the per-turn
   * nudge dedup when nudges come back on, and warn on order anomalies
   * (accepted, never rejected — rejecting a write cannot fix an externally
   * edited settings.yaml, and an invalid stored section would fail the next
   * boot loud anyway).
   */
  private onSettingsChanged(prev: AcpSettings, next: AcpSettings): void {
    const effect = describeSettingsChange(prev, next)
    for (const warning of effect.warnings) {
      this.ctx.logger.warn(`dsh-proactive-compaction: ${warning}`)
    }
    if (effect.clearWindowCache) this.windowCache.clear()
    if (effect.clearNudgeDedup) this.lastNudgeTurn.clear()
    // The whitelist is read by the classifier on every range/barrier decision,
    // so it must track the live settings value immediately — a checked plugin
    // that only took effect after a restart would look broken.
    setForcedCompressPlugins(next.forceCompressPlugins)
  }

  /**
   * The adapter's per-request output cap for a route, from one
   * probeModelWindow call (a local catalog lookup — no request is sent),
   * cached per route like the window itself.
   */
  private async outputCapFor(agent: Agent, provider: string, model: string): Promise<number | null> {
    if (provider === '' || model === '') return null
    const key = `${provider}\0${model}`
    const known = this.outputReservationCache.get(key)
    if (known !== undefined) return known
    const cap = (await probeModelWindow(agent, provider, model)).outputReservation
    this.outputReservationCache.set(key, cap)
    return cap
  }

  /**
   * Subtract the output reservation from a resolved window: `limit` becomes
   * the SUSTAINABLE input budget (`rawLimit - outputReserved`) that every
   * downstream usage computation (nudge tiers, truncate, growth) measures
   * against. No-op when the cap is unknown or not smaller than the window
   * (degenerate config) — the raw-window behavior is preserved.
   */
  private applyReservation(window: AcpWindow, cap: number | null): AcpWindow {
    if (cap === null || cap >= window.limit) return window
    return { ...window, rawLimit: window.limit, outputReserved: cap, limit: window.limit - cap }  }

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
  private async compactForOverflow(agent: Agent, signal: AbortSignal): Promise<OverflowRecoveryResult | null> {
    signal.throwIfAborted()
    const session = agent.session
    const state = this.store.stateFor(session)
    const coreMessages = allLogMessages(session)
    const surfaceMessages = surfaceCoreMessages(surfaceEventsOf(session))
    const tokenCount = resolveTokenCount(agent, surfaceMessages)
    const window = await this.windowFor(agent)
    const config = kernelConfigFor({ ...this.env, modelContextLimit: window.limit })
    // processTurn assigns the mNNNNN ref map the kernel transaction needs
    // (the same contract handleCompress relies on); renderTags 'none' keeps
    // message text untouched — we read the ref map directly.
    const turn = this.kernel.processTurn({ messages: coreMessages, state, config, tokenCount, renderTags: 'none' })
    this.store.set(session, turn.state)
    const byRaw = turn.state.messageRefs.byRaw
    // One kernel range spanning the whole surface: buildCompressibleSeqRanges
    // applies the host guards (protected tail, last real user turn, CURRENT
    // instruction rows, checkpoints, the system node) and splits it into
    // balanced segments — the same geometry the nudge range table offers the
    // model, so the emergency path can only shadow what the model itself
    // could have compressed.
    let firstSeq: number | undefined
    let lastSeq: number | undefined
    for (const seq of session.surface.nodes) {
      // BLOCKED 视同无 ref：受保护 user 消息不占 mNNNNN，既不是首边界也不是末边界。
      if (liveRefOf(byRaw, String(seq)) === undefined) continue
      firstSeq ??= seq
      lastSeq = seq
    }
    if (firstSeq === undefined || lastSeq === undefined) return null
    const view: KernelRangeView = {
      ranges: [{ startRef: liveRefOf(byRaw, String(firstSeq))!, endRef: liveRefOf(byRaw, String(lastSeq))! }],
      refs: { byRef: turn.state.messageRefs.byRef },
    }
    // `preserveRecent: 5` is region.ts's own default (the nudge range table's
    // recent-tail protection), pinned EXPLICITLY here: this path acts without
    // asking the model, so its safety margin must not silently drift with a
    // tuning change made for the advisory table.
    const ranges = buildCompressibleSeqRanges(session, view, {
      preserveRecent: 5,
      mediaPriceOf: meterMediaPriceResolver(agent, session),
    })
    if (ranges.length === 0) return null
    // Host parity: one useful balanced reduction — the largest eligible
    // range, priced in the same vocabulary as the nudge range table.
    const best = ranges.reduce((largest, range) => (range.tokens > largest.tokens ? range : largest))
    const startRef = liveRefOf(byRaw, String(best.start))
    const endRef = liveRefOf(byRaw, String(best.end))
    if (startRef === undefined || endRef === undefined) return null
    // Engine-written marker: the shared constructor in src/messages.ts is what
    // makes the projection net exempt it from the model-written frame, so the
    // model-visible text and the durable/decompress text stay identical.
    const summary = overflowMarkerSummary(best.count)
    const applied = this.kernel.applyCompression({
      ranges: [{ startRef, endRef, summary, topic: 'context-overflow recovery' }],
      messages: coreMessages,
      state: turn.state,
      config,
    })
    if (applied.result.blocksCreated === 0) return null
    this.store.set(session, applied.state)
    const previousIds = new Set(turn.state.blocks.map((block) => block.blockId))
    const created = applied.state.blocks.find((block) => !previousIds.has(block.blockId))
    if (created === undefined) return null
    const shadowed = shadowedSeqsOf(session, best.start, best.end)
    if (shadowed.length === 0) return null
    const shadowedTokenCount = shadowedTokensViaMeter(session, shadowed, agent.ctx)
    const { provider, model } = routeFor(agent)
    runCompactionTransaction(session, {
      start: best.start,
      end: best.end,
      shadowedSeqs: shadowed,
      summary: [{ type: 'text', text: summary }],
      shadowedTokenCount,
      provider,
      model,
      topic: 'context-overflow recovery',
      kernelBlockId: created.blockId,
      directMessageIds: created.directMessageIds,
      effectiveMessageIds: created.effectiveMessageIds,
    })
    return { start: best.start, end: best.end, shadowedSeqs: shadowed, shadowedTokenCount }
  }

  /** ACP is model-driven: automatic pressure policy never summarizes by itself. */
  override async compactIfNeeded(
    _agent: CompactionAgentContext,
    _trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    return null
  }

  /** Explicit idle-session compaction: ACP leaves the decision to the model. */
  override async compactNow(
    _agent: ManualCompactAgentContext,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    return null
  }

  /**
   * The model-driven path lands through the `compress` tool, which runs the
   * full durable transaction directly. This seam method rejects with guidance:
   * automatic summarization is exactly what ACP replaces.
   */
  override async compactRegion(
    _start: number,
    _end: number,
    _agent: CompactionAgentContext,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    signal?.throwIfAborted()
    throw new ManualCompactionError(
      'summary',
      'dsh-proactive-compaction is model-driven: use the compress tool instead of automatic summarization',
    )
  }
}

export default AcpCompactionEngine
