/**
 * Kernel configuration assembly — the DSH counterpart of billion-context-pi's
 * `resolveConfig`: build acp-kernel's `Config` from adapter-level knobs.
 *
 * Defaults are deliberately the acp-kernel `defaultConfig` values (the same
 * defaults billion-context-pi ships: nudge window 45%–75%, emergency 95%,
 * growth ratio 5%, protected last messages 5). Every knob is optional — an
 * omitted value keeps the kernel default, so the behavior matches the Pi
 * adapter exactly unless a deployment opts out.
 *
 * NOTE: `AcpCompactionEngine` (src/index.ts) ships its own engine-level
 * defaults 0.70/0.85 for the two nudge thresholds on top of this layer, so an
 * engine with no explicit config lands on 0.70/0.85, not 0.75/0.95.
 * @module dsh-proactive-compaction/config
 */

import { defaultConfig, type Config } from 'acp-kernel'

/**
 * Host-state frame (`[ACP-STATE]`) knobs. Deliberately separate from
 * `KernelConfigInput`: nothing here reaches acp-kernel — the kernel never sees
 * these rows, which is the whole point (a frame is re-projected every turn, so
 * it must never be distilled into a summary the kernel owns).
 *
 * `provider` is a FUNCTION and therefore deliberately absent: the settings layer
 * is a schemastery schema of scalars (src/settings.ts excludes every
 * object/function knob — coreOverrides, countTokens, prompts), so a provider can
 * only arrive from the composition layer or be built by the engine from a live
 * host service. Putting it here would make it silently unreachable through the
 * documented config path.
 */
export interface AmbientConfig {
  /** Inject the host-state frame each turn. Default true. */
  readonly enabled?: boolean
  /**
   * Hard cap on the frame body, in characters. A frame is a tail injection that
   * invalidates the cached prefix every turn, so its cost is paid per turn —
   * a cap keeps that cost bounded instead of letting a long job list grow it
   * without limit. Truncation is marked, never silent.
   */
  readonly maxChars?: number
}

/** Default cap: ~150 tokens at the host's 4-chars-per-token estimate. */
export const DEFAULT_AMBIENT_MAX_CHARS = 600

/** The kernel-facing knobs shared by the nudge path and the compress tool. */
export interface KernelConfigInput {
  readonly modelContextLimit: number
  /** Nudge window lower bound (usage fraction; validation only — the growth-driven trigger has no percentage floor). Kernel default: 0.45. */
  readonly nudgeMinContextLimitPct?: number
  /** Nudge window upper bound — over-limit guarantee line. Kernel default: 0.75. */
  readonly nudgeMaxContextLimitPct?: number
  /** Emergency nudge threshold (bypasses per-turn dedup; capped at 3 injections per user turn — issue #108). Kernel default: 0.95. */
  readonly nudgeEmergencyThresholdPct?: number
  /** Any other acp-kernel Config override (the billion-context-pi escape hatch). */
  readonly coreOverrides?: Partial<Config>
}

/**
 * Assemble the kernel config: `defaultConfig(limit)` merged with the optional
 * nudge thresholds (merged into the defaults, never replacing them wholesale)
 * and any additional `coreOverrides`.
 */
export function kernelConfigFor(input: KernelConfigInput): Config {
  const nudgePatch: Partial<Config['nudge']> = {}
  if (input.nudgeMinContextLimitPct !== undefined) nudgePatch.minContextLimitPct = input.nudgeMinContextLimitPct
  if (input.nudgeMaxContextLimitPct !== undefined) nudgePatch.maxContextLimitPct = input.nudgeMaxContextLimitPct
  if (input.nudgeEmergencyThresholdPct !== undefined) nudgePatch.emergencyThresholdPct = input.nudgeEmergencyThresholdPct

  // coreOverrides 合并在后（同既有「用户覆盖最后落地」的口径）。
  const overrides: Partial<Config> = {
    ...input.coreOverrides,
  }
  if (Object.keys(nudgePatch).length > 0 || input.coreOverrides?.nudge) {
    // The engine always ships explicit pct defaults (0.70/0.85, see
    // DEFAULT_CONFIG), so nudgePatch is never empty and the plain replace
    // below used to discard coreOverrides.nudge entirely — the documented
    // escape hatch was unreachable whenever the pct knobs were set. User
    // overrides must land LAST so they win over both kernel defaults and
    // the engine pct values.
    overrides.nudge = {
      ...defaultConfig(input.modelContextLimit).nudge,
      ...nudgePatch,
      ...input.coreOverrides?.nudge,
    }
  }
  return defaultConfig(input.modelContextLimit, overrides)
}
