/**
 * Admin-initiated account recovery (#35) — the replacement for an admin
 * setting a member's password or deleting their TOTP outright.
 *
 * The rule this module exists to keep: an org admin may disconnect another
 * user's device but must never be able to *become* that user. So an admin
 * reset never chooses, sees, or learns the member's eventual password, and a
 * bare recovery link in the admin's hands is never enough to redeem one.
 *
 * How a recovery is gated depends on which factor survives the reset:
 *
 * - Password reset, TOTP still enabled → redeeming requires a current TOTP
 *   or recovery code. The admin can hand over the link; only the member's
 *   authenticator completes it.
 * - TOTP reset, password still usable → redeeming requires the member's
 *   current password, and completion forces fresh TOTP enrollment. The old
 *   TOTP stays enabled until that moment, so the password alone still cannot
 *   sign in in the meantime.
 * - Nothing survives (password reset with TOTP also cleared, no TOTP at all,
 *   or an SSO-only account's TOTP) → there is no factor left to check, so the
 *   token goes only to the member's own email address and is never returned
 *   to the admin. With no email provider configured the reset is refused
 *   outright rather than handing the admin a redeemable credential.
 *
 * When a mailer *is* configured the link is always emailed and never shown
 * to the admin, whatever the proof. The copyable link exists only for the
 * no-mailer deployment, and only in the two factor-gated cases.
 *
 * Issuing a recovery (see routes/members.ts, which re-authenticates the admin
 * first) revokes the member's sessions and pending OIDC TOTP challenges,
 * supersedes any earlier recovery, and — for a password reset — replaces the
 * password hash with an unusable marker, so the old password dies at once.
 * While a recovery row exists the account is on hold: password login and
 * OIDC both refuse to mint an ordinary session, even after the token itself
 * expires. That hold is what makes re-enrollment forced rather than
 * advisory, and an expired token just needs the admin to issue a fresh one.
 *
 * The token is 32 random bytes; only its SHA-256 hash is stored, it is
 * single-use (the row is deleted on completion), it expires after
 * {@link RECOVERY_TTL_MS}, and redemption attempts are capped in the
 * database. It travels in the URL fragment (`/#recovery=…`), which browsers
 * don't send to the server, so it stays out of request logs. Tokens, hashes,
 * passwords, and TOTP secrets never reach the audit log.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { SessionUser } from '@morehelm/shared'
import type { Db } from './db.js'
import { newId, nowIso, withTransaction } from './db.js'
import {
  SSO_ONLY_PASSWORD_HASH,
  createSession,
  destroyUserSessions,
  hashPassword,
  primarySessionUser,
  ssoRequiredForUser,
  totpEpochCurrent,
  verifyPassword,
  type SessionAuthMethod,
  type TotpEpoch,
} from './auth.js'
import { BadRequestError, ConflictError, HttpError, UnauthorizedError } from './tenancy.js'
import {
  buildOtpAuthUri,
  clearTotpAttempts,
  deleteOidcTotpChallenges,
  generateRecoveryCodes,
  generateTotpSecret,
  matchTotpStep,
  openTotpSecret,
  sealTotpSecret,
  verifyAndConsumeUserTotp,
} from './totp.js'

/** How long a recovery link stays redeemable. */
export const RECOVERY_TTL_MS = 4 * 60 * 60 * 1000

/**
 * Redemption attempts (setup + completion together) one token tolerates.
 * Reserved atomically before any proof is checked, so parallel password or
 * code guessing against a handed-over link gets no extra tries.
 */
export const RECOVERY_MAX_ATTEMPTS = 10

/**
 * Marker stored in `users.password_hash` while a password recovery is
 * pending. Not a valid scrypt hash, so `verifyPassword` always rejects it,
 * and distinct from the SSO marker so a later TOTP reset can tell "password
 * already dead, combine the recoveries" from "SSO-only account".
 */
export const RECOVERY_PENDING_PASSWORD_HASH = 'recovery$pending'

/** The surviving factor redemption must prove, or `none` (email-only). */
export type RecoveryProof = 'totp' | 'password' | 'none'

export interface RecoveryPlan {
  resetPassword: boolean
  clearTotp: boolean
  proof: RecoveryProof
}

export interface AccountRecoveryRow {
  id: string
  token_hash: string
  user_id: string
  org_id: string
  created_by: string
  reset_password: number
  clear_totp: number
  proof: RecoveryProof
  attempts: number
  pending_totp_secret_ciphertext: string | null
  expires_at: string
  created_at: string
}

export function hashRecoveryToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function isSsoOnlyPasswordHash(hash: string): boolean {
  return hash === SSO_ONLY_PASSWORD_HASH || hash.startsWith('oidc$')
}

/**
 * Decide what an admin reset request means for the account as it stands.
 *
 * A TOTP reset on an account whose password is already dead (an earlier
 * password recovery) combines into one password+TOTP recovery — the exact
 * sequence #35 was filed for — and because nothing survives it, that plan
 * is email-only. A TOTP reset for an SSO-only account never invents a
 * password for it; it only forces re-enrollment.
 */
export function planRecovery(input: {
  request: 'password' | 'totp'
  clearTotpRequested: boolean
  totpEnabled: boolean
  passwordHash: string
}): RecoveryPlan {
  const ssoOnly = isSsoOnlyPasswordHash(input.passwordHash)
  const passwordDead = input.passwordHash === RECOVERY_PENDING_PASSWORD_HASH
  if (input.request === 'password') {
    const clearTotp = input.clearTotpRequested && input.totpEnabled
    return {
      resetPassword: true,
      clearTotp,
      proof: input.totpEnabled && !clearTotp ? 'totp' : 'none',
    }
  }
  if (ssoOnly) return { resetPassword: false, clearTotp: true, proof: 'none' }
  if (passwordDead) return { resetPassword: true, clearTotp: true, proof: 'none' }
  return { resetPassword: false, clearTotp: true, proof: 'password' }
}

/** True while an unused recovery exists — the account hold described above. */
export async function hasPendingRecovery(db: Db, userId: string): Promise<boolean> {
  const row = await db.get('SELECT 1 AS x FROM account_recoveries WHERE user_id = $1 LIMIT 1', [
    userId,
  ])
  return row !== undefined
}

/**
 * Insert a recovery inside the caller's transaction (the members route holds
 * the org and user row locks and has just re-checked its guards). Supersedes
 * earlier recoveries, revokes sessions and OIDC TOTP challenges, and kills
 * the old password when the plan resets it. Returns the raw token — the
 * caller either emails it or, in the factor-gated no-mailer case, returns
 * the link once; it is never stored or logged.
 */
export async function insertRecovery(
  tx: Db,
  input: { userId: string; orgId: string; createdBy: string; plan: RecoveryPlan },
): Promise<{
  id: string
  token: string
  expiresAt: string
  superseded: AccountRecoveryRow | null
}> {
  const token = randomBytes(32).toString('base64url')
  const id = newId()
  const createdAt = nowIso()
  const expiresAt = new Date(Date.now() + RECOVERY_TTL_MS).toISOString()
  // Capture any existing recovery hold before superseding it so an undelivered
  // email rollback can restore the prior hold rather than silently lifting it.
  const superseded =
    (await tx.get<AccountRecoveryRow>(
      `SELECT id, token_hash, user_id, org_id, created_by, reset_password, clear_totp,
              proof, attempts, pending_totp_secret_ciphertext, expires_at, created_at
         FROM account_recoveries
        WHERE user_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [input.userId],
    )) ?? null
  await tx.run('DELETE FROM account_recoveries WHERE user_id = $1', [input.userId])
  // A recovered account may have been taken over, so its keys stop joining computers.
  await tx.run('UPDATE enrollment_keys SET revoked_at = $1 WHERE created_by = $2 AND revoked_at IS NULL', [
    createdAt,
    input.userId,
  ])
  if (input.plan.resetPassword) {
    await tx.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
      RECOVERY_PENDING_PASSWORD_HASH,
      input.userId,
    ])
  }
  await tx.run(
    `INSERT INTO account_recoveries
       (id, token_hash, user_id, org_id, created_by, reset_password, clear_totp,
        proof, attempts, pending_totp_secret_ciphertext, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, NULL, $9, $10)`,
    [
      id,
      hashRecoveryToken(token),
      input.userId,
      input.orgId,
      input.createdBy,
      input.plan.resetPassword ? 1 : 0,
      input.plan.clearTotp ? 1 : 0,
      input.plan.proof,
      expiresAt,
      createdAt,
    ],
  )
  await destroyUserSessions(tx, input.userId)
  await deleteOidcTotpChallenges(tx, input.userId)
  return { id, token, expiresAt, superseded }
}

/**
 * Undo a just-issued recovery whose email could not be delivered, restoring
 * any superseded recovery hold and the prior password hash when the account is
 * still exactly as the insert left it. Sessions and challenges stay revoked —
 * the member simply signs in again with their old credentials (or completes
 * the prior recovery hold if one was already active).
 */
export async function rollbackUndeliveredRecovery(
  db: Db,
  input: {
    id: string
    userId: string
    priorPasswordHash: string
    supersededRecovery?: AccountRecoveryRow | null
  },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const lockedUser = await tx.get('SELECT id FROM users WHERE id = $1 FOR UPDATE', [input.userId])
    if (!lockedUser) return
    const removed = await tx.run(
      'DELETE FROM account_recoveries WHERE id = $1 AND user_id = $2',
      [input.id, input.userId],
    )
    if (removed !== 1) return
    if (input.supersededRecovery) {
      const prev = input.supersededRecovery
      await tx.run(
        `INSERT INTO account_recoveries
           (id, token_hash, user_id, org_id, created_by, reset_password, clear_totp,
            proof, attempts, pending_totp_secret_ciphertext, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (id) DO NOTHING`,
        [
          prev.id,
          prev.token_hash,
          prev.user_id,
          prev.org_id,
          prev.created_by,
          Number(prev.reset_password),
          Number(prev.clear_totp),
          prev.proof,
          Number(prev.attempts),
          prev.pending_totp_secret_ciphertext,
          prev.expires_at,
          prev.created_at,
        ],
      )
    }
    await tx.run('UPDATE users SET password_hash = $1 WHERE id = $2 AND password_hash = $3', [
      input.priorPasswordHash,
      input.userId,
      RECOVERY_PENDING_PASSWORD_HASH,
    ])
  })
}

/**
 * Mint an ordinary session only if no recovery is pending and the
 * authenticator still matches what the sign-in verified, under the same
 * user row lock recovery issuance
 * takes. A plain check-then-create would let a sign-in that was already in
 * flight resurrect a session the recovery had just revoked.
 */
export async function createSessionIfNoPendingRecovery(
  db: Db,
  userId: string,
  options: { totpEpoch?: TotpEpoch; authMethod?: SessionAuthMethod } = {},
): Promise<string | null> {
  return withTransaction(db, async (tx) => {
    const user = await tx.get('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
    if (!user) return null
    if (await hasPendingRecovery(tx, userId)) return null
    if (options.totpEpoch !== undefined && !(await totpEpochCurrent(tx, userId, options.totpEpoch))) {
      return null
    }
    return createSession(tx, userId, options.authMethod ?? 'password')
  })
}

/** What the recovery page may know about a token (never anything secret). */
export interface RecoveryInspection {
  email: string
  requiresNewPassword: boolean
  requiresTotpEnrollment: boolean
  proof: RecoveryProof
  expiresAt: string
}

const INVALID_RECOVERY = 'this recovery link is invalid or expired'

async function loadRecovery(
  db: Db,
  token: string,
): Promise<AccountRecoveryRow & { email: string; password_hash: string }> {
  if (!token) throw new BadRequestError('recovery token is required')
  const row = await db.get<AccountRecoveryRow & { email: string; password_hash: string }>(
    `SELECT r.*, u.email, u.password_hash
       FROM account_recoveries r
       JOIN users u ON u.id = r.user_id
      WHERE r.token_hash = $1`,
    [hashRecoveryToken(token)],
  )
  // Unknown, expired, used, and superseded tokens all read the same. The
  // expired row itself stays: it's the account hold, and only a fresh admin
  // recovery (or member removal) lifts it.
  if (!row || Date.parse(row.expires_at) <= Date.now()) throw new BadRequestError(INVALID_RECOVERY)
  return row
}

export async function inspectRecovery(db: Db, token: string): Promise<RecoveryInspection> {
  const row = await loadRecovery(db, token)
  return {
    email: row.email,
    requiresNewPassword: row.reset_password !== 0,
    requiresTotpEnrollment: row.clear_totp !== 0,
    proof: row.proof,
    expiresAt: row.expires_at,
  }
}

/**
 * Reserve one redemption attempt atomically; the token dies when the cap is
 * passed, so a guessing run ends with the member needing a fresh link rather
 * than with a found password.
 */
async function reserveRecoveryAttempt(db: Db, recoveryId: string): Promise<void> {
  const row = await db.get<{ attempts: number }>(
    'UPDATE account_recoveries SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts',
    [recoveryId],
  )
  if (!row) throw new BadRequestError(INVALID_RECOVERY)
  if (Number(row.attempts) > RECOVERY_MAX_ATTEMPTS) {
    // Keep the row (the hold) but make the token itself unusable.
    await db.run('UPDATE account_recoveries SET expires_at = $1 WHERE id = $2', [
      new Date(0).toISOString(),
      recoveryId,
    ])
    throw new HttpError(429, 'too many recovery attempts; ask an administrator for a new link')
  }
}

/** Check the surviving-factor proof. TOTP codes are consumed here. */
async function verifyProof(
  db: Db,
  row: AccountRecoveryRow & { password_hash: string },
  input: { currentPassword: string; proofTotpCode: string },
): Promise<void> {
  if (row.proof === 'password') {
    if (!input.currentPassword) throw new BadRequestError('your current password is required')
    if (!verifyPassword(input.currentPassword, row.password_hash)) {
      throw new UnauthorizedError('current password is incorrect')
    }
    return
  }
  if (row.proof === 'totp') {
    if (!input.proofTotpCode.trim()) {
      throw new BadRequestError('an authenticator or recovery code is required')
    }
    const check = await verifyAndConsumeUserTotp(db, row.user_id, input.proofTotpCode)
    // Fail closed if TOTP vanished underneath the recovery: the factor that
    // gated this link no longer exists, so the link must not complete.
    if (!check.required) throw new ConflictError('account security changed; ask an administrator for a new link')
    if (check.locked) {
      throw new HttpError(429, 'too many two-factor attempts; try again later')
    }
    if (!check.valid) throw new UnauthorizedError('invalid authenticator or recovery code')
  }
}

/**
 * Start forced TOTP re-enrollment: proof first, then a fresh secret sealed
 * onto the recovery row (not into `user_totp`, where it would displace the
 * still-enabled old secret before the member has proved anything). Calling
 * it again rotates the pending secret, so a secret someone else glimpsed
 * stops being the one completion will accept.
 */
export async function startRecoveryTotpSetup(
  db: Db,
  input: { token: string; currentPassword: string },
): Promise<{ secretBase32: string; otpauthUri: string }> {
  const row = await loadRecovery(db, input.token)
  if (row.clear_totp === 0) throw new BadRequestError('this recovery does not reset two-factor authentication')
  await reserveRecoveryAttempt(db, row.id)
  // Enrollment only ever accompanies a password proof or an emailed token,
  // never a TOTP proof, so setup cannot burn the code completion needs.
  await verifyProof(db, row, { currentPassword: input.currentPassword, proofTotpCode: '' })

  const secretBase32 = generateTotpSecret()
  const ciphertext = sealTotpSecret(secretBase32)
  const updated = await db.run(
    'UPDATE account_recoveries SET pending_totp_secret_ciphertext = $1 WHERE id = $2',
    [ciphertext, row.id],
  )
  if (updated !== 1) throw new BadRequestError(INVALID_RECOVERY)
  return {
    secretBase32,
    otpauthUri: buildOtpAuthUri({ accountEmail: row.email, secretBase32 }),
  }
}

export interface CompleteRecoveryInput {
  token: string
  newPassword: string
  currentPassword: string
  proofTotpCode: string
  enrollmentCode: string
}

/**
 * Complete a recovery in one transaction: new password (when reset), fresh
 * enabled TOTP (when cleared), token deleted, sessions and challenges swept,
 * and only then — with everything the plan demanded in place — a session.
 * An SSO-only account gets no session here; it signs in through its identity
 * provider with the new authenticator.
 */
export async function completeRecovery(
  db: Db,
  input: CompleteRecoveryInput,
): Promise<{
  session: SessionUser | null
  sessionToken: string | null
  recoveryCodes: string[] | null
  orgId: string
  userId: string
  email: string
  plan: RecoveryPlan
}> {
  const row = await loadRecovery(db, input.token)
  const plan: RecoveryPlan = {
    resetPassword: row.reset_password !== 0,
    clearTotp: row.clear_totp !== 0,
    proof: row.proof,
  }
  // Validate everything checkable before reserving an attempt or consuming
  // a TOTP code, so a form mistake costs the member nothing.
  if (plan.clearTotp && !row.pending_totp_secret_ciphertext) {
    throw new BadRequestError('set up your authenticator before finishing recovery')
  }
  if (plan.clearTotp && !input.enrollmentCode.trim()) {
    throw new BadRequestError('the 6-digit code from your new authenticator is required')
  }

  await reserveRecoveryAttempt(db, row.id)

  let enrollmentStep: number | null = null
  if (plan.clearTotp) {
    const secret = openTotpSecret(row.pending_totp_secret_ciphertext as string)
    enrollmentStep = matchTotpStep(secret, input.enrollmentCode.trim())
    if (enrollmentStep === null) {
      throw new BadRequestError('invalid 6-digit authenticator code')
    }
  }
  await verifyProof(db, row, input)

  const nextPasswordHash = plan.resetPassword ? hashPassword(input.newPassword) : null
  const recoveryCodes = plan.clearTotp ? generateRecoveryCodes() : null

  const result = await withTransaction(db, async (tx) => {
    // Re-read under lock: a concurrent completion, superseding reset, or
    // member removal must win cleanly instead of half-applying this one.
    const current = await tx.get<AccountRecoveryRow>(
      'SELECT * FROM account_recoveries WHERE id = $1 FOR UPDATE',
      [row.id],
    )
    if (
      !current ||
      current.token_hash !== row.token_hash ||
      Date.parse(current.expires_at) <= Date.now() ||
      current.pending_totp_secret_ciphertext !== row.pending_totp_secret_ciphertext
    ) {
      throw new BadRequestError(INVALID_RECOVERY)
    }
    const membership = await tx.get(
      'SELECT 1 AS x FROM memberships WHERE org_id = $1 AND user_id = $2',
      [current.org_id, current.user_id],
    )
    if (!membership) throw new BadRequestError(INVALID_RECOVERY)
    await tx.get('SELECT id FROM users WHERE id = $1 FOR UPDATE', [current.user_id])

    if (nextPasswordHash !== null) {
      await tx.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
        nextPasswordHash,
        current.user_id,
      ])
    }
    if (plan.clearTotp && recoveryCodes) {
      const now = nowIso()
      await tx.run(
        `INSERT INTO user_totp
           (user_id, secret_ciphertext, enabled, recovery_hashes_json, last_used_step, enabled_at, updated_at)
         VALUES ($1, $2, 1, $3, $4, $5, $5)
         ON CONFLICT (user_id) DO UPDATE
           SET secret_ciphertext = EXCLUDED.secret_ciphertext,
               enabled = 1,
               recovery_hashes_json = EXCLUDED.recovery_hashes_json,
               last_used_step = EXCLUDED.last_used_step,
               enabled_at = EXCLUDED.enabled_at,
               updated_at = EXCLUDED.updated_at`,
        [
          current.user_id,
          current.pending_totp_secret_ciphertext,
          JSON.stringify(recoveryCodes.hashes),
          enrollmentStep,
          now,
        ],
      )
    }
    await tx.run('DELETE FROM account_recoveries WHERE user_id = $1', [current.user_id])
    await destroyUserSessions(tx, current.user_id)
    await deleteOidcTotpChallenges(tx, current.user_id)
    await clearTotpAttempts(tx, current.user_id)

    const ssoOnly = isSsoOnlyPasswordHash(row.password_hash) && !plan.resetPassword
    if (ssoOnly) return { session: null, sessionToken: null }
    // A workspace that requires SSO doesn't accept a password session,
    // and this recovery just proved a local credential, not an identity
    // provider (#36). Minting one anyway would hand the member a cookie
    // the next request throws away, which reads as a broken hub. The
    // recovery is still finished — the new password and authenticator
    // stand — and they sign in through their provider, exactly like an
    // SSO-only account does above.
    if (await ssoRequiredForUser(tx, current.user_id)) {
      return { session: null, sessionToken: null }
    }
    const session = await primarySessionUser(tx, current.user_id)
    if (!session) throw new BadRequestError(INVALID_RECOVERY)
    const sessionToken = await createSession(tx, current.user_id)
    return { session, sessionToken }
  })

  return {
    ...result,
    recoveryCodes: recoveryCodes?.plaintext ?? null,
    orgId: row.org_id,
    userId: row.user_id,
    email: row.email,
    plan,
  }
}
