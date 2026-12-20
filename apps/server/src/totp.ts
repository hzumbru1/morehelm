/**
 * RFC 6238 TOTP Two-Factor Authentication helpers (schema v38).
 *
 * Pure Node `node:crypto` implementation (zero external dependencies):
 *   - RFC 4648 Base32 encode/decode
 *   - HMAC-SHA1 6-digit 30-second TOTP with ±1 step clock-skew tolerance
 *   - AES-256-GCM sealing of TOTP secrets under `INSTANCE_SECRET_KEY`
 *   - Single-use SHA-256 hashed recovery codes
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import {
  InstanceSecretKeyMissingError,
  decryptInstanceSecret,
  encryptInstanceSecret,
  resolveInstanceSecretKey,
} from './settings.js'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const TOTP_PERIOD_SECONDS = 30
const TOTP_DIGITS = 6
export const RECOVERY_CODE_COUNT = 8

/**
 * Durable per-account TOTP attempt budget (#39): at most this many submitted
 * codes (6-digit or recovery code, on any surface — password login, OIDC
 * TOTP, account changes, admin re-authentication, recovery proof) per
 * {@link TOTP_ATTEMPT_WINDOW_MS}, counted in the database so rotating source
 * IPs, restarting the process, or switching endpoints buys no extra guesses.
 * The window is bounded and self-expiring — there is no permanent lockout an
 * attacker could hold a member in, and a successful code clears the budget.
 * Five tries per 15 minutes still leaves room for clock-skew typos while
 * capping guessing at 480 codes a day against 3 valid codes in a million.
 */
export const TOTP_MAX_ATTEMPTS = 5
export const TOTP_ATTEMPT_WINDOW_MS = 15 * 60 * 1000

/** Wrong codes one OIDC TOTP challenge tolerates before it is deleted (#39). */
export const OIDC_TOTP_CHALLENGE_MAX_ATTEMPTS = 3

export interface UserTotpRow {
  user_id: string
  secret_ciphertext: string
  enabled: number
  recovery_hashes_json: string
  last_used_step: number | string | null
  enabled_at: string | null
  updated_at: string
}

export function encodeBase32(buf: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return out
}

export function decodeBase32(raw: string): Buffer {
  const clean = raw.toUpperCase().replace(/[\s=-]+/g, '')
  let bits = 0
  let value = 0
  const bytes: number[] = []
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx === -1) throw new Error('invalid base32 character')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(bytes)
}

export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20))
}

export function buildOtpAuthUri(input: {
  issuer?: string
  accountEmail: string
  secretBase32: string
}): string {
  const issuer = input.issuer ?? 'Overseeker'
  const label = encodeURIComponent(`${issuer}:${input.accountEmail}`)
  const params = new URLSearchParams({
    secret: input.secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  })
  return `otpauth://totp/${label}?${params.toString()}`
}

export function generateTotpCode(secretBase32: string, timestampMs = Date.now()): string {
  const key = decodeBase32(secretBase32)
  const counter = Math.floor(timestampMs / 1000 / TOTP_PERIOD_SECONDS)
  const msg = Buffer.alloc(8)
  const high = Math.floor(counter / 0x100000000)
  const low = counter >>> 0
  msg.writeUInt32BE(high, 0)
  msg.writeUInt32BE(low, 4)

  const digest = createHmac('sha1', key).update(msg).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const codeInt =
    (((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff)) %
    10 ** TOTP_DIGITS
  return String(codeInt).padStart(TOTP_DIGITS, '0')
}

/** Return the matched TOTP time-step counter, or `null` if invalid. */
export function matchTotpStep(
  secretBase32: string,
  submittedCode: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): number | null {
  const clean = submittedCode.replace(/[\s-]+/g, '')
  if (!/^\d{6}$/.test(clean)) return null
  const candidate = Buffer.from(clean, 'utf8')
  const baseStep = Math.floor(timestampMs / 1000 / TOTP_PERIOD_SECONDS)
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = baseStep + delta
    const expected = Buffer.from(
      generateTotpCode(secretBase32, step * TOTP_PERIOD_SECONDS * 1000),
      'utf8',
    )
    if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
      return step
    }
  }
  return null
}

export function verifyTotpCode(
  secretBase32: string,
  submittedCode: string,
  timestampMs = Date.now(),
  windowSteps = 1,
): boolean {
  return matchTotpStep(secretBase32, submittedCode, timestampMs, windowSteps) !== null
}

export function sealTotpSecret(secretBase32: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = resolveInstanceSecretKey(env)
  if (!key) {
    throw new InstanceSecretKeyMissingError(
      'INSTANCE_SECRET_KEY is required to enable two-factor authentication (TOTP)',
    )
  }
  return encryptInstanceSecret(secretBase32, key)
}

export function openTotpSecret(ciphertext: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = resolveInstanceSecretKey(env)
  if (!key) {
    throw new InstanceSecretKeyMissingError(
      'INSTANCE_SECRET_KEY is required to verify two-factor authentication (TOTP)',
    )
  }
  return decryptInstanceSecret(ciphertext, key)
}

export function hashRecoveryCode(code: string): string {
  const normalized = code.trim().toUpperCase().replace(/[\s-]+/g, '')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

export function generateRecoveryCodes(): { plaintext: string[]; hashes: string[] } {
  const plaintext: string[] = []
  const hashes: string[] = []
  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    // 80 bits of entropy (20 hex chars) so offline SHA-256 brute-force is infeasible
    const raw = randomBytes(10).toString('hex').toUpperCase()
    const formatted = `${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10, 15)}-${raw.slice(15, 20)}`
    plaintext.push(formatted)
    hashes.push(hashRecoveryCode(formatted))
  }
  return { plaintext, hashes }
}

export function parseRecoveryHashes(json: string | null | undefined): string[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export async function getUserTotpRow(db: Db, userId: string): Promise<UserTotpRow | undefined> {
  return db.get<UserTotpRow>(
    `SELECT user_id, secret_ciphertext, enabled, recovery_hashes_json, last_used_step, enabled_at, updated_at
       FROM user_totp
      WHERE user_id = $1`,
    [userId],
  )
}

/**
 * Atomically reserve one TOTP attempt against the account budget (#39).
 *
 * Reserving *before* verification, in one upsert, is what makes the cap hold
 * under concurrency: a hundred parallel guesses each increment the same row,
 * so only the first {@link TOTP_MAX_ATTEMPTS} of a window are ever checked —
 * a check-then-count-failures design would let the whole burst through. An
 * expired window restarts at one in the same statement, so the lockout is
 * always bounded by {@link TOTP_ATTEMPT_WINDOW_MS} and never needs an admin.
 */
async function reserveTotpAttempt(
  db: Db,
  userId: string,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = Date.now()
  const nowIsoText = new Date(now).toISOString()
  const cutoff = new Date(now - TOTP_ATTEMPT_WINDOW_MS).toISOString()
  const row = await db.get<{ attempt_count: number; window_started_at: string }>(
    `INSERT INTO user_totp_attempts (user_id, attempt_count, window_started_at, updated_at)
     VALUES ($1, 1, $2, $2)
     ON CONFLICT (user_id) DO UPDATE
       SET attempt_count = CASE
             WHEN user_totp_attempts.window_started_at <= $3 THEN 1
             ELSE user_totp_attempts.attempt_count + 1
           END,
           window_started_at = CASE
             WHEN user_totp_attempts.window_started_at <= $3 THEN $2
             ELSE user_totp_attempts.window_started_at
           END,
           updated_at = $2
     RETURNING attempt_count, window_started_at`,
    [userId, nowIsoText, cutoff],
  )
  const count = Number(row?.attempt_count ?? 1)
  if (count <= TOTP_MAX_ATTEMPTS) return { allowed: true, retryAfterSeconds: 0 }
  const resetAt = Date.parse(row?.window_started_at ?? nowIsoText) + TOTP_ATTEMPT_WINDOW_MS
  return {
    allowed: false,
    retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000)),
  }
}

/** Drop the account's TOTP attempt budget (success, disable, or replacement). */
export async function clearTotpAttempts(db: Db, userId: string): Promise<void> {
  await db.run('DELETE FROM user_totp_attempts WHERE user_id = $1', [userId])
}

/**
 * Delete a user's pending OIDC TOTP challenges (#37). Every credential change
 * that revokes sessions — TOTP reset/disable/enable, password change or
 * admin recovery, member removal — must call this in the same transaction, so
 * a challenge minted under the old credentials cannot mint a session after
 * them. Pass `orgId` to scope the sweep to one org (member removal, where a
 * challenge for another org the user still belongs to stays valid).
 */
export async function deleteOidcTotpChallenges(
  db: Db,
  userId: string,
  orgId?: string,
): Promise<void> {
  if (orgId !== undefined) {
    await db.run('DELETE FROM oidc_totp_challenges WHERE user_id = $1 AND org_id = $2', [
      userId,
      orgId,
    ])
    return
  }
  await db.run('DELETE FROM oidc_totp_challenges WHERE user_id = $1', [userId])
}

/**
 * Check whether TOTP is enabled for a user and verify the supplied code (either
 * a 6-digit TOTP code with replay-window protection via `last_used_step`, or a
 * single-use recovery code consumed atomically via CAS on `recovery_hashes_json`).
 *
 * Monotonic replay protection (#24, RFC 6238 §5.2): `last_used_step < matchedStep`
 * is intentionally monotonic — accepting a `+1` (future) step advances the
 * high-water mark past the current step so earlier codes in the ±1 window cannot
 * be replayed, trading at most one ≤30s skew step on dual-clock logins for
 * strict non-replay guarantees.
 *
 * Recovery-code resilience (NEW-34): `secret_ciphertext` is only decrypted when
 * the submitted code is a 6-digit numeric TOTP candidate, and decryption errors
 * fall through so SHA-256 recovery codes still work even if `INSTANCE_SECRET_KEY`
 * was rotated or lost.
 */
export async function verifyAndConsumeUserTotp(
  db: Db,
  userId: string,
  submittedCode: string,
): Promise<
  | { required: false }
  | {
      required: true
      valid: boolean
      usedRecoveryCode?: boolean
      /** The durable per-account budget (#39) is exhausted; the code was not checked. */
      locked?: boolean
      retryAfterSeconds?: number
    }
> {
  const row = await getUserTotpRow(db, userId)
  if (!row || row.enabled === 0) return { required: false }

  const trimmed = submittedCode.trim()
  // An empty code is the "TOTP required" probe, not a guess: never counted.
  if (!trimmed) return { required: true, valid: false }

  const budget = await reserveTotpAttempt(db, userId)
  if (!budget.allowed) {
    return { required: true, valid: false, locked: true, retryAfterSeconds: budget.retryAfterSeconds }
  }

  const compact = trimmed.replace(/[\s-]+/g, '')
  if (/^\d{6}$/.test(compact)) {
    let matchedStep: number | null = null
    try {
      const secret = openTotpSecret(row.secret_ciphertext)
      matchedStep = matchTotpStep(secret, compact)
    } catch {
      matchedStep = null
    }
    if (matchedStep !== null) {
      // Bound to the secret the code was checked against, and to the
      // factor still being enabled: a code verified against a secret that
      // a concurrent reset or re-enrollment just replaced must not count
      // as proof of the new one, and the step guard alone wouldn't notice
      // (a fresh secret starts with no last step, so any step passes it).
      const updated = await db.run(
        `UPDATE user_totp
            SET last_used_step = $1, updated_at = $2
          WHERE user_id = $3
            AND secret_ciphertext = $4
            AND enabled <> 0
            AND (last_used_step IS NULL OR last_used_step < $1)`,
        [matchedStep, nowIso(), userId, row.secret_ciphertext],
      )
      // A replayed step (updated === 0) stays counted against the budget.
      if (updated === 1) await clearTotpAttempts(db, userId)
      return { required: true, valid: updated === 1, usedRecoveryCode: false }
    }
  }

  // Fallback: single-use recovery code consumed atomically via CAS
  const hashes = parseRecoveryHashes(row.recovery_hashes_json)
  const candidateHash = hashRecoveryCode(trimmed)
  const matchIdx = hashes.findIndex((h) => {
    const a = Buffer.from(h, 'utf8')
    const b = Buffer.from(candidateHash, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  })
  if (matchIdx === -1) {
    return { required: true, valid: false }
  }

  const remaining = hashes.filter((_, idx) => idx !== matchIdx)
  const updated = await db.run(
    `UPDATE user_totp
        SET recovery_hashes_json = $1, updated_at = $2
      WHERE user_id = $3 AND recovery_hashes_json = $4
        AND secret_ciphertext = $5 AND enabled <> 0`,
    [JSON.stringify(remaining), nowIso(), userId, row.recovery_hashes_json, row.secret_ciphertext],
  )
  if (updated === 1) await clearTotpAttempts(db, userId)
  return { required: true, valid: updated === 1, usedRecoveryCode: true }
}
