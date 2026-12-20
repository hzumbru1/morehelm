/**
 * The terms-acceptance check every surface shares (#5, #66).
 *
 * This lives outside routes/legal.ts because the gate is no longer
 * just an HTTP hook: the chat run starter, the computer-use MCP
 * endpoint, and the pairing-code claim all ask the same question, and
 * none of them should have to import a routes module (chat importing
 * routes/legal would also cycle back through tenancy's session
 * helpers in a way nobody needs). routes/legal.ts re-exports these
 * names, so existing callers and tests keep their import path.
 */
import type { Db } from './db.js'

export const CURRENT_TERMS_VERSION = '2026-12-16'

/** True when `userId` has an audited acceptance row for {@link CURRENT_TERMS_VERSION}. */
export async function hasAcceptedCurrentTerms(db: Db, userId: string): Promise<boolean> {
  const row = await db.get<{ x: number }>(
    `SELECT 1 AS x
       FROM legal_acceptances
      WHERE user_id = $1 AND terms_version = $2`,
    [userId, CURRENT_TERMS_VERSION],
  )
  return row !== undefined
}

/**
 * Whether the terms gate is on when nobody said otherwise: on in
 * production and dev, off in Vitest, so a suite that isn't about the
 * legal gate doesn't have to accept terms before every run. `buildApp`
 * resolves its `enforceLegalAcceptance` option through this and then
 * passes the resolved value down explicitly, which is what makes
 * `enforceLegalAcceptance: true` in a test reach the run starter and
 * the machine endpoints too, not just the HTTP hook.
 */
export function legalAcceptanceEnforcedByDefault(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !(env.NODE_ENV === 'test' || Boolean(env.VITEST))
}
