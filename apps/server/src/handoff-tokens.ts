/**
 * Signed one-time hand-off tokens for `GET /api/workspaces/:id/open`.
 *
 * The open route performs an OpenChamber login as a side effect of a GET,
 * which made it the app's one state-changing GET: a cross-site top-level
 * navigation (which `SameSite=Lax` allows) could force a signed-in victim's
 * browser through the hand-off. See docs/tls-and-csrf.md for the measured
 * analysis. The fix is this token:
 *
 * - The SPA first calls `POST /api/workspaces/:id/open-token` — a normal
 *   unsafe request, so the CSRF token and same-origin guard apply — and
 *   receives a token bound to the workspace, the user and the session
 *   (the SHA-256 of the session token, the same value `sessions` stores).
 * - The token is HMAC-SHA256-signed with a key derived from
 *   `INSTANCE_SECRET_KEY` (domain-separated), carries a random `jti` and
 *   expires after {@link HANDOFF_TOKEN_TTL_MS} (60 s).
 * - `GET …/open?hand-off=<token>` verifies the signature, the expiry and
 *   the binding, then *consumes* the `jti` (an insert into
 *   `workspace_handoff_tokens`; a primary-key conflict is a replay) before
 *   anything else happens. A request without a valid token never reaches
 *   the login.
 *
 * When `INSTANCE_SECRET_KEY` is not configured the signing key falls back
 * to a per-process random key: tokens then die on restart, which is
 * harmless for 60-second tokens, and the hand-off itself is unusable in
 * that configuration anyway (the workspace password cannot be decrypted).
 * The token and its signature are never logged or audited.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Db } from './db.js'
import { resolveInstanceSecretKey } from './settings.js'

/** Query parameter that carries the token on the hand-off navigation. */
export const HANDOFF_TOKEN_QUERY_PARAM = 'hand-off'

/** Token lifetime: long enough for one click + navigation, nothing more. */
export const HANDOFF_TOKEN_TTL_MS = 60_000

/** Version prefix of the token format (`h1.<payload>.<signature>`). */
const HANDOFF_TOKEN_VERSION = 'h1'

/** Domain-separation label for deriving the signing key. */
const HANDOFF_SIGNING_DOMAIN = 'overseeker workspace hand-off token v1'

/** Claims carried by a hand-off token (all inside the signed payload). */
export interface HandoffTokenClaims {
  /** Random token id; consumed on first use (single-use). */
  jti: string
  /** Workspace the token opens. */
  workspaceId: string
  /** User the token was minted for. */
  userId: string
  /** SHA-256 hex of the session token the token was minted for. */
  sessionHash: string
  /** Issue time, epoch milliseconds. */
  issuedAt: number
  /** Expiry, epoch milliseconds. */
  expiresAt: number
}

/** Why a token did not verify (never distinguished in the API response). */
export type HandoffTokenFailure = 'malformed' | 'bad_signature' | 'expired' | 'binding_mismatch'

/** Outcome of {@link verifyHandoffToken}. */
export type HandoffVerification =
  | { ok: true; claims: HandoffTokenClaims }
  | { ok: false; reason: HandoffTokenFailure }

/** Per-process fallback signing key, used only without `INSTANCE_SECRET_KEY`. */
let fallbackSigningKey: Buffer | null = null

/**
 * The HMAC key for hand-off tokens: derived from `INSTANCE_SECRET_KEY`
 * when configured (domain-separated, so the sealing key itself is never
 * used directly), otherwise a random per-process key.
 */
export function resolveHandoffSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const instanceKey = resolveInstanceSecretKey(env)
  if (instanceKey !== null) {
    return createHmac('sha256', instanceKey).update(HANDOFF_SIGNING_DOMAIN).digest()
  }
  if (fallbackSigningKey === null) fallbackSigningKey = randomBytes(32)
  return fallbackSigningKey
}

/** Mint a token bound to one workspace, user and session. */
export function mintHandoffToken(
  input: { workspaceId: string; userId: string; sessionHash: string },
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
  ttlMs: number = HANDOFF_TOKEN_TTL_MS,
): { token: string; expiresAt: string } {
  const claims: HandoffTokenClaims = {
    jti: randomBytes(16).toString('base64url'),
    workspaceId: input.workspaceId,
    userId: input.userId,
    sessionHash: input.sessionHash,
    issuedAt: now,
    expiresAt: now + ttlMs,
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signature = sign(payload, env)
  return {
    token: `${HANDOFF_TOKEN_VERSION}.${payload}.${signature}`,
    expiresAt: new Date(claims.expiresAt).toISOString(),
  }
}

/**
 * Verify a token's signature, expiry and binding to the workspace, user
 * and session presenting it. Does NOT consume the token — call
 * {@link consumeHandoffToken} once verification passes.
 */
export function verifyHandoffToken(
  token: string,
  expected: { workspaceId: string; userId: string; sessionHash: string },
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): HandoffVerification {
  const parts = typeof token === 'string' ? token.split('.') : []
  if (parts.length !== 3 || parts[0] !== HANDOFF_TOKEN_VERSION) {
    return { ok: false, reason: 'malformed' }
  }
  const payload = parts[1] ?? ''
  const signature = parts[2] ?? ''
  const expectedSignature = sign(payload, env)
  if (!signaturesEqual(signature, expectedSignature)) {
    return { ok: false, reason: 'bad_signature' }
  }
  let claims: HandoffTokenClaims
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as HandoffTokenClaims
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (
    typeof claims.jti !== 'string' ||
    typeof claims.workspaceId !== 'string' ||
    typeof claims.userId !== 'string' ||
    typeof claims.sessionHash !== 'string' ||
    typeof claims.expiresAt !== 'number'
  ) {
    return { ok: false, reason: 'malformed' }
  }
  if (now >= claims.expiresAt) return { ok: false, reason: 'expired' }
  if (
    claims.workspaceId !== expected.workspaceId ||
    claims.userId !== expected.userId ||
    claims.sessionHash !== expected.sessionHash
  ) {
    return { ok: false, reason: 'binding_mismatch' }
  }
  return { ok: true, claims }
}

/**
 * Consume a verified token: record its `jti` as used. Returns `true` when
 * this call consumed it (first use) and `false` on a replay. The insert is
 * the atomicity point — the `jti` primary key decides concurrent races.
 * Expired rows are pruned opportunistically; a consumed token only needs
 * to be remembered until it would have expired anyway.
 */
export async function consumeHandoffToken(
  db: Db,
  claims: HandoffTokenClaims,
  now: number = Date.now(),
): Promise<boolean> {
  // `RETURNING` decides it: a row comes back only when this call inserted
  // (the backends disagree on affected-row counts for a no-op
  // `ON CONFLICT` insert, but never on returned rows).
  const inserted = await db.get<{ jti: string }>(
    `INSERT INTO workspace_handoff_tokens (jti, workspace_id, user_id, expires_at, used_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (jti) DO NOTHING
     RETURNING jti`,
    [
      claims.jti,
      claims.workspaceId,
      claims.userId,
      new Date(claims.expiresAt).toISOString(),
      new Date(now).toISOString(),
    ],
  )
  // Prune with the caller's clock, not the wall clock: rows only need to
  // outlive their token's expiry.
  await db.run('DELETE FROM workspace_handoff_tokens WHERE expires_at <= $1', [
    new Date(now).toISOString(),
  ])
  return inserted !== undefined
}

/** base64url HMAC-SHA256 of the payload part. */
function sign(payload: string, env: NodeJS.ProcessEnv): string {
  return createHmac('sha256', resolveHandoffSigningKey(env)).update(payload).digest('base64url')
}

/** Constant-time signature comparison (false on length mismatch). */
function signaturesEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8')
  const bBuf = Buffer.from(b, 'utf8')
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf)
}
