/**
 * The model a new chat starts with when nobody picked one: the person's own
 * default, then the organization's, then whatever the computer's agent is set
 * to. A default is a wish, not a rule: it is skipped where the computer does
 * not offer it or the workspace rules do not allow it.
 * See docs/providers-models.md ("Default models").
 */
import type { ChatDefault, DefaultModels, DeviceProviders } from '@morehelm/shared'
import { firstConcreteAllowedModel, isModelAllowedByPolicy } from '@morehelm/shared'
import type { Db } from './db.js'
import { getOrgGovernancePolicy } from './org-governance.js'
import { parseSharedModelRef } from './shared-models.js'

export async function getDefaultModels(
  db: Db,
  orgId: string,
  userId: string,
): Promise<DefaultModels> {
  const row = await db.get<{ org_model: string | null; user_model: string | null }>(
    `SELECT o.default_model AS org_model, m.default_model AS user_model
       FROM orgs o
       LEFT JOIN memberships m ON m.org_id = o.id AND m.user_id = $2
      WHERE o.id = $1`,
    [orgId, userId],
  )
  return { org: row?.org_model ?? null, user: row?.user_model ?? null }
}

/**
 * What a chat on the computer that gave this listing starts with. `model` is
 * null when the choice is left to the computer; `missing` names the defaults
 * that were skipped. When the computer or its agent did not answer, nothing is
 * known about its own models, so a default is kept rather than swapped for
 * another; the run checks it.
 */
export async function chooseChatDefault(
  db: Db,
  orgId: string,
  userId: string,
  listed: Pick<DeviceProviders, 'providers' | 'error'>,
): Promise<ChatDefault> {
  const defaults = await getDefaultModels(db, orgId, userId)
  const missing: ChatDefault['missing'] = []
  const governance = await getOrgGovernancePolicy(db, orgId)
  const unknown =
    Boolean(listed.error) ||
    listed.providers.some((provider) => provider.id === 'opencode' && !provider.available)
  const offered = new Set(
    listed.providers
      .filter((provider) => provider.available)
      .flatMap((provider) => provider.models.map((model) => model.id)),
  )
  for (const source of ['user', 'org'] as const) {
    const model = defaults[source]
    if (!model) continue
    if (!isModelAllowedByPolicy(model, governance)) {
      missing.push({ model, source, reason: 'not-allowed' })
    } else if (offered.has(model) || (unknown && !parseSharedModelRef(model))) {
      return { model, source, missing }
    } else {
      missing.push({ model, source, reason: 'unavailable' })
    }
  }
  // Creation does the same for a chat that names no model.
  const firstAllowed = firstConcreteAllowedModel(governance)
  if (firstAllowed) return { model: firstAllowed, source: 'rules', missing }
  return { model: null, source: 'computer', missing }
}
