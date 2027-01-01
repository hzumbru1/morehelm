/**
 * Shared workspace model governance matching (`allowedModels` + `blockedModels`).
 *
 * Rules:
 * - Each entry is either an exact model ID (e.g. `opencode/gpt-5-nano`,
 *   `anthropic/claude-sonnet-4`) or a provider wildcard (`opencode/*`,
 *   `ollama-cloud/*`, or `*`).
 * - `blockedModels` always takes precedence over `allowedModels`, so admins
 *   can either disable noisy/free providers (`opencode/*`) with everything else
 *   open, or allow a broad provider (`anthropic/*`) while blocking specific
 *   models.
 * - When `allowedModels` is non-empty, a model must match at least one
 *   allowlist rule and match no blocklist rule.
 */
import type { DeviceProvider } from './index.js'

export interface ModelPolicyLike {
  allowedModels?: readonly string[] | null
  blockedModels?: readonly string[] | null
}

/**
 * Match a concrete `<provider>/<model>` ID against an exact ID or a
 * `<provider>/*` (or `*`) wildcard pattern. Pure string prefix matching:
 * zero regex construction and zero ReDoS risk.
 */
export function matchesModelPattern(modelId: string, pattern: string): boolean {
  const id = modelId.trim()
  const rule = pattern.trim()
  if (!id || !rule) return false
  if (rule === '*') return true
  if (rule.endsWith('/*')) {
    const prefix = rule.slice(0, -1) // keeps trailing '/'
    return id.startsWith(prefix) && id.length > prefix.length
  }
  return id === rule
}

/** True when a rule is a wildcard pattern rather than a concrete model ID. */
export function isWildcardModelPattern(pattern: string): boolean {
  const rule = pattern.trim()
  return rule === '*' || rule.endsWith('/*')
}

/** True when the workspace has any active model allowlist or blocklist rules. */
export function hasModelPolicyRestrictions(policy: ModelPolicyLike | null | undefined): boolean {
  if (!policy) return false
  return Boolean(
    (policy.allowedModels && policy.allowedModels.length > 0) ||
      (policy.blockedModels && policy.blockedModels.length > 0),
  )
}

/** True when `modelId` is permitted by the workspace's allowlist and blocklist. */
export function isModelAllowedByPolicy(
  modelId: string,
  policy: ModelPolicyLike | null | undefined,
): boolean {
  if (!policy) return true
  const blocked = policy.blockedModels
  if (blocked && blocked.length > 0) {
    if (blocked.some((rule) => matchesModelPattern(modelId, rule))) return false
  }
  const allowed = policy.allowedModels
  if (allowed && allowed.length > 0) {
    return allowed.some((rule) => matchesModelPattern(modelId, rule))
  }
  return true
}

/**
 * First concrete (non-wildcard) model ID from `allowedModels` that is not also
 * blocked. Used when fail-closed fallback binding needs a literal model ID.
 */
export function firstConcreteAllowedModel(
  policy: ModelPolicyLike | null | undefined,
): string | null {
  if (!policy?.allowedModels || policy.allowedModels.length === 0) return null
  for (const rule of policy.allowedModels) {
    const trimmed = rule.trim()
    if (!trimmed || isWildcardModelPattern(trimmed)) continue
    if (isModelAllowedByPolicy(trimmed, policy)) return trimmed
  }
  return null
}

/**
 * Filter a discovered provider catalog to only models permitted by workspace
 * governance, dropping providers that have no permitted models left (while
 * preserving unavailable/erroring provider rows that had zero models to begin
 * with so setup diagnostics remain visible).
 */
export function filterDeviceProvidersByPolicy(
  providers: readonly DeviceProvider[],
  policy: ModelPolicyLike | null | undefined,
): DeviceProvider[] {
  if (!hasModelPolicyRestrictions(policy)) return [...providers]
  const out: DeviceProvider[] = []
  for (const provider of providers) {
    if (provider.models.length === 0) {
      // Drop providers whose entire namespace is explicitly blocked (e.g. `opencode/*`).
      if (
        policy?.blockedModels?.some(
          (rule) => rule.trim() === '*' || rule.trim() === `${provider.id}/*`,
        )
      ) {
        continue
      }
      out.push(provider)
      continue
    }
    const models = provider.models.filter((model) => isModelAllowedByPolicy(model.id, policy))
    if (models.length > 0) {
      out.push({ ...provider, models })
    }
  }
  return out
}
