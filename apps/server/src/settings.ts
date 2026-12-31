/**
 * Instance-wide settings and instance administration.
 *
 * Settings → Instance is the deployment-level counterpart of the org-scoped
 * Settings → Members panel: one row set (`instance_settings`, see db.ts) for the
 * whole server, editable only by the **instance admin**. The first account that
 * ever registers on a deployment becomes that admin (the `migrate()` schema
 * promotes the earliest existing user; `registerUser` request handling claims
 * the seat while `instance_admins` is empty — see {@link ensureFirstInstanceAdmin}).
 *
 * Stored keys (one `instance_settings` row per key, JSON in `value_json`):
 *
 * | key                  | value                              | fallback when absent |
 * | -------------------- | ---------------------------------- | -------------------- |
 * | `oidc`               | `{ issuer, clientId, redirectUri, scopes, defaultOrgSlug, autoProvision, role }` (sparse: only explicitly configured fields) | `OIDC_*` env, then defaults |
 * | `oidc.clientSecret`  | AES-256-GCM ciphertext **only**    | `OIDC_CLIENT_SECRET` env |
 * | `email`              | `{ preset, host, port, username, tls, from }` (sparse: only explicitly configured fields; the password is never stored here) | `SMTP_URL`/`SMTP_FROM` env, then no provider |
 * | `email.password`     | AES-256-GCM ciphertext **only**    | password from `SMTP_URL` env |
 * | `auditRetentionDays` | integer 0..3650                    | `AUDIT_RETENTION_DAYS` env (default 0 = keep everything) |
 * | `openchamberImage`   | container image reference          | `OPENCHAMBER_IMAGE` env, then {@link OPENCHAMBER_IMAGE} |
 * | `openTerminalImage`  | container image reference          | `OPEN_TERMINAL_IMAGE` env, then {@link OPEN_TERMINAL_IMAGE} |
 * | `vapid`              | `{ publicKey }` for Web Push (see src/notifications.ts) | `VAPID_PUBLIC_KEY` env, then generated on first use |
 * | `vapid.privateKey`   | AES-256-GCM ciphertext **only**    | `VAPID_PRIVATE_KEY` env |
 *
 * The API view also carries two derived fields: `ssoEnabled` (both `oidc.issuer`
 * and `oidc.clientId` present) and `updatedAt` (the newest stored row timestamp,
 * null when nothing has been saved). A PUT with an omitted or empty
 * `oidc.clientSecret` keeps the stored secret; `null` clears it.
 *
 * The resolved settings are always a *merge*: the DB value when a row exists,
 * otherwise the environment/default. With no settings rows at all the view is
 * byte-for-byte the pre-existing env-only configuration, so upgrading an
 * env-configured deployment changes nothing until an admin saves a setting.
 *
 * The two non-OIDC settings are wired into their consumers, not just stored:
 * `resolveEffectiveAuditRetentionDays` is what the boot-time prune in
 * `src/index.ts` applies (stored override, then `AUDIT_RETENTION_DAYS`), and
 * `resolveOpenChamberImageSettings` is what the provisioning route resolves
 * before every `POST /api/workspaces/provision` (stored image, then
 * `OPENCHAMBER_IMAGE`, then {@link OPENCHAMBER_IMAGE}). `GET /api/admin/system`
 * reports the same effective image plus where it came from. An env-only
 * deployment therefore still behaves exactly as before, and a saved value wins.
 *
 * ## OIDC client secret encryption (`INSTANCE_SECRET_KEY`)
 *
 * A secret can only be persisted when `INSTANCE_SECRET_KEY` is configured. The
 * variable must be a 32-byte key written as 64 hex characters or as base64
 * (standard or URL-safe, padding optional); anything else is treated as an
 * invalid key. Generate one with, for example:
 *
 * ```sh
 * node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
 * ```
 *
 * Without a valid `INSTANCE_SECRET_KEY`, a PUT that supplies `oidc.clientSecret`
 * is rejected with **503** and nothing is written (the deployment keeps using
 * `OIDC_CLIENT_SECRET` from the environment, which is never stored in the DB).
 * When a key is present the plaintext is sealed with AES-256-GCM (a fresh
 * 12-byte IV per write, authenticated with a 16-byte tag) and only the
 * `v1.<iv>.<tag>.<ciphertext>` ciphertext is stored. Neither the settings API
 * nor the audit log ever returns or records the plaintext secret.
 *
 * Rotating `INSTANCE_SECRET_KEY` makes a stored ciphertext undecryptable: the
 * resolver then falls back to `OIDC_CLIENT_SECRET` (if set) and logs a warning;
 * an admin re-enters the secret in Settings → Instance to seal it with the new
 * key. This is deliberate — silently serving a login with a stale secret would
 * be worse than failing the token exchange.
 *
 * ## Workspace secrets (`workspaces.secret_ciphertext`)
 *
 * The same key/sealing helpers are reused for the one-click OpenChamber
 * hand-off: when an owner/admin provisions an instance, the generated UI
 * password is sealed with {@link encryptWorkspaceSecret} and stored in
 * `workspaces.secret_ciphertext`, so `GET /api/workspaces/:id/open` can log the
 * signed-in member in without ever showing the password again (see
 * routes/workspaces.ts). Provisioning therefore fails with **503** before any
 * container is created when no valid `INSTANCE_SECRET_KEY` is configured, and
 * {@link decryptWorkspaceSecret} returns `null` (never throws) when the key is
 * missing/rotated or the ciphertext is malformed — the open route answers a
 * conflict instead. The plaintext never leaves the process: no route, audit
 * event or log line returns it.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import type { FastifyRequest } from 'fastify'
import type { Role, SessionUser } from '@morehelm/shared'
import type { Db } from './db.js'
import { SCHEMA_VERSION, nowIso, withTransaction } from './db.js'
import { resolveAuditRetentionDays } from './audit.js'
import { OPENCHAMBER_IMAGE, OPENCHAMBER_IMAGE_ENV } from './openchamber-provisioner.js'
import { OPEN_TERMINAL_IMAGE, OPEN_TERMINAL_IMAGE_ENV } from './open-terminal-provisioner.js'
import { getEffectivePublicUrl, validateHttpsPublicOrigin } from './public-url.js'
import { HttpError, requireSession } from './tenancy.js'

/** Env var holding the AES-256-GCM key for the stored OIDC client secret. */
export const INSTANCE_SECRET_KEY_ENV = 'INSTANCE_SECRET_KEY'

/** Required key size for AES-256 (bytes). */
export const INSTANCE_SECRET_KEY_BYTES = 32

/** Env var read for the default OIDC callback path when none is configured. */
export const PUBLIC_URL_ENV = 'PUBLIC_URL'
export const PORT_ENV = 'PORT'

/** Default OIDC callback path (`${PUBLIC_URL}${OIDC_CALLBACK_PATH}`). */
export const DEFAULT_OIDC_CALLBACK_PATH = '/api/auth/oidc/callback'

/** Default requested OIDC scopes (env `OIDC_SCOPES` overrides it). */
export const DEFAULT_OIDC_SCOPES = 'openid email profile'

/** Default role granted to a new SSO user joining an existing org. */
export const DEFAULT_OIDC_ROLE: Role = 'member'

/** Default port used to derive the callback URL when `PUBLIC_URL` is unset. */
export const DEFAULT_PORT = '8787'

/** Keys of the `instance_settings` table (one row each). */
export const SETTING_KEYS = {
  oidc: 'oidc',
  oidcClientSecret: 'oidc.clientSecret',
  email: 'email',
  emailPassword: 'email.password',
  auditRetentionDays: 'auditRetentionDays',
  openchamberImage: 'openchamberImage',
  openTerminalImage: 'openTerminalImage',
  vapid: 'vapid',
  vapidPrivateKey: 'vapid.privateKey',
  remoteAccess: 'remoteAccess',
  remoteAccessCloudflareToken: 'remoteAccess.cloudflareToken',
} as const

/** Prefix of the sealed-secret ciphertext format (`v1.iv.tag.ciphertext`). */
export const SECRET_CIPHERTEXT_VERSION = 'v1'

/**
 * Format version for values sealed with GCM additional authenticated data
 * (AAD): same layout as `v1`, but the tag also covers the caller-supplied
 * AAD, so the value opens only for the identity it was sealed for.
 */
export const SECRET_CIPHERTEXT_VERSION_AAD = 'v2'

/** The format version of a sealed value (`v1` / `v2`), or null when it is not one. */
export function sealedSecretVersion(ciphertext: string): string | null {
  const dot = ciphertext.indexOf('.')
  if (dot <= 0) return null
  const version = ciphertext.slice(0, dot)
  return version === SECRET_CIPHERTEXT_VERSION || version === SECRET_CIPHERTEXT_VERSION_AAD
    ? version
    : null
}

/** Upper bounds for stored strings (a typo cannot bloat the audit/DB rows). */
export const MAX_ISSUER_LENGTH = 512
export const MAX_CLIENT_ID_LENGTH = 256
export const MAX_REDIRECT_URI_LENGTH = 512
export const MAX_SCOPES_LENGTH = 512
export const MAX_ORG_SLUG_LENGTH = 64
export const MAX_OPENCHAMBER_IMAGE_LENGTH = 200
export const MAX_OPEN_TERMINAL_IMAGE_LENGTH = 200
/** Upper bound for `auditRetentionDays` (10 years; `0` = keep everything). */
export const MAX_AUDIT_RETENTION_DAYS = 3650
/** Upper bound for an email (SMTP) host name. */
export const MAX_EMAIL_HOST_LENGTH = 253
/** Upper bound for an email (SMTP) username / from address. */
export const MAX_EMAIL_ADDRESS_LENGTH = 254
/** Upper bound for a stored email (SMTP) password. */
export const MAX_EMAIL_PASSWORD_LENGTH = 4096

/** Message returned (as a 503) when a secret would need to be persisted. */
export const INSTANCE_SECRET_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the OIDC client secret cannot be stored; set it and retry, or configure OIDC_CLIENT_SECRET in the environment'

/**
 * Message returned (as a 503) when provisioning would need to seal the
 * generated OpenChamber UI password but `INSTANCE_SECRET_KEY` is missing or
 * invalid. Provisioning stops before any container is created.
 */
export const WORKSPACE_SECRET_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the OpenChamber UI password cannot be sealed for one-click sign-in; set it and retry'

/** Message returned (as a 503) when an email password would need to be sealed. */
export const EMAIL_PASSWORD_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the email password cannot be stored; set it and retry, or configure SMTP_URL in the environment'

/** Message returned (as a 503) when a Cloudflare tunnel token would need to be sealed. */
export const REMOTE_ACCESS_TOKEN_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the Cloudflare tunnel token cannot be stored; set it and retry'

/** GCM v2 AAD binding sealed Cloudflare tunnel tokens to their exact setting key. */
export const REMOTE_ACCESS_TOKEN_AAD = 'instance_settings:remoteAccess.cloudflareToken'

export const MAX_REMOTE_ACCESS_TOKEN_LENGTH = 4096

export type RemoteAccessMode =
  | 'none'
  | 'cloudflare_named'
  | 'cloudflare_quick'
  | 'tailscale_funnel'

export interface StoredRemoteAccessConfig {
  mode: RemoteAccessMode
  publicUrl?: string
  enabled: boolean
  allowWithoutMfa?: boolean
}

export interface RemoteAccessConfigPatch {
  mode?: RemoteAccessMode
  publicUrl?: string | null
  enabled?: boolean
  allowWithoutMfa?: boolean
  /** Write-only: non-empty string seals a new token, omitted/empty keeps stored, null clears. */
  cloudflareToken?: string | null
}

/** 503: the request needs `INSTANCE_SECRET_KEY` but it is missing/invalid. */
export class InstanceSecretKeyMissingError extends HttpError {
  constructor(message = INSTANCE_SECRET_KEY_MISSING_MESSAGE) {
    super(503, message)
    this.name = 'InstanceSecretKeyMissingError'
  }
}

/** 400: a settings payload failed validation. */
export class SettingsValidationError extends HttpError {
  constructor(message: string) {
    super(400, message)
    this.name = 'SettingsValidationError'
  }
}

/* ------------------------------------------------------------------------- */
/* OIDC settings (env + DB merge)                                            */
/* ------------------------------------------------------------------------- */

/** Env-only OIDC values, including derived defaults (SSO may still be off). */
export interface EnvOidcSettings {
  issuer: string
  clientId: string
  clientSecret: string | null
  redirectUri: string
  scopes: string
  defaultOrgSlug: string | null
  autoProvision: boolean
  role: Role
}

/** Sparse DB overrides for OIDC. `clientSecret` is plaintext, in memory only. */
export interface OidcSettingsOverride {
  issuer?: string
  clientId?: string
  clientSecret?: string
  redirectUri?: string
  scopes?: string
  defaultOrgSlug?: string | null
  autoProvision?: boolean
  role?: Role
}

/** OIDC settings as returned by GET /api/admin/settings (never the secret). */
export interface OidcSettingsView {
  issuer: string
  clientId: string
  /** True when a client secret is effective (stored ciphertext or env). */
  clientSecretSet: boolean
  redirectUri: string
  scopes: string
  defaultOrgSlug: string | null
  autoProvision: boolean
  role: Role
}

/** Instance settings as returned by GET/PUT /api/admin/settings. */
export interface InstanceSettingsView {
  oidc: OidcSettingsView
  /**
   * Convenience mirror of `oidc.issuer && oidc.clientId`: what the login page
   * uses to decide whether "Sign in with SSO" appears.
   */
  ssoEnabled: boolean
  /** Effective email provider (see {@link EmailSettingsView}). */
  email: EmailSettingsView
  auditRetentionDays: number
  openchamberImage: string
  openTerminalImage: string
  /** Latest `instance_settings.updated_at` (ISO-8601), or null when unset. */
  updatedAt: string | null
}

/**
 * Partial OIDC update. `null`/`''` clears a stored override (env fallback) —
 * except `clientSecret`, where an omitted or empty value keeps the stored
 * secret and `null` explicitly clears it.
 */
export interface OidcSettingsPatch {
  issuer?: string | null
  clientId?: string | null
  /**
   * Write-only: a non-empty value seals a new secret, omitted/empty keeps the
   * stored one, and `null` clears it (env fallback).
   */
  clientSecret?: string | null
  redirectUri?: string | null
  scopes?: string | null
  defaultOrgSlug?: string | null
  autoProvision?: boolean | null
  role?: Role | null
}

/** Partial instance-settings update (`PUT /api/admin/settings`). */
export interface InstanceSettingsPatch {
  oidc?: OidcSettingsPatch
  /**
   * Partial email-provider update. `null` clears the stored provider (both
   * rows) so the env fallback applies again; an object merges into the stored
   * record (see {@link EmailSettingsPatch}).
   */
  email?: EmailSettingsPatch | null
  auditRetentionDays?: number | null
  openchamberImage?: string | null
  openTerminalImage?: string | null
}

/** Callback URL used when neither `OIDC_REDIRECT_URI` nor a DB value exists. */
export function defaultOidcRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  const publicUrl =
    getEffectivePublicUrl(env) || `http://127.0.0.1:${envString(env, PORT_ENV) || DEFAULT_PORT}`
  return `${publicUrl.replace(/\/+$/, '')}${DEFAULT_OIDC_CALLBACK_PATH}`
}

/** Read the env-only OIDC configuration (with defaults; never null). */
export function readEnvOidcSettings(env: NodeJS.ProcessEnv = process.env): EnvOidcSettings {
  return {
    issuer: envString(env, 'OIDC_ISSUER'),
    clientId: envString(env, 'OIDC_CLIENT_ID'),
    clientSecret: envString(env, 'OIDC_CLIENT_SECRET') || null,
    redirectUri: envString(env, 'OIDC_REDIRECT_URI') || defaultOidcRedirectUri(env),
    scopes: envString(env, 'OIDC_SCOPES') || DEFAULT_OIDC_SCOPES,
    defaultOrgSlug: envString(env, 'OIDC_DEFAULT_ORG_SLUG') || null,
    autoProvision: parseBoolean(envString(env, 'OIDC_AUTO_PROVISION'), true),
    role: parseRoleOr(envString(env, 'OIDC_ROLE'), DEFAULT_OIDC_ROLE),
  }
}

/**
 * Read the sparse DB overrides (decrypting the stored client secret).
 *
 * Defensive by design: the table can be edited by hand, so malformed JSON or a
 * wrong-typed field is ignored instead of breaking every login. A secret that
 * cannot be decrypted (missing/rotated `INSTANCE_SECRET_KEY`) is dropped with a
 * console warning and the env `OIDC_CLIENT_SECRET` fallback applies.
 */
export async function loadOidcSettingsOverride(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OidcSettingsOverride> {
  const override: OidcSettingsOverride = {}

  const raw = await readSettingJson(db, SETTING_KEYS.oidc)
  const record = asRecord(raw)
  const issuer = optionalString(record.issuer, MAX_ISSUER_LENGTH)
  if (issuer !== undefined) override.issuer = issuer
  const clientId = optionalString(record.clientId, MAX_CLIENT_ID_LENGTH)
  if (clientId !== undefined) override.clientId = clientId
  const redirectUri = optionalString(record.redirectUri, MAX_REDIRECT_URI_LENGTH)
  if (redirectUri !== undefined) override.redirectUri = redirectUri
  const scopes = optionalString(record.scopes, MAX_SCOPES_LENGTH)
  if (scopes !== undefined) override.scopes = scopes
  if ('defaultOrgSlug' in record) {
    const slug = optionalString(record.defaultOrgSlug, MAX_ORG_SLUG_LENGTH)
    override.defaultOrgSlug = slug ?? null
  }
  if (typeof record.autoProvision === 'boolean') override.autoProvision = record.autoProvision
  if (isRole(record.role)) override.role = record.role

  const ciphertext = await readSettingJson(db, SETTING_KEYS.oidcClientSecret)
  if (typeof ciphertext === 'string' && ciphertext.length > 0) {
    const key = resolveInstanceSecretKey(env)
    if (!key) {
      console.warn(
        '[settings] the stored OIDC client secret cannot be decrypted because INSTANCE_SECRET_KEY is missing or invalid; falling back to OIDC_CLIENT_SECRET',
      )
    } else {
      try {
        override.clientSecret = decryptInstanceSecret(ciphertext, key)
      } catch (err) {
        console.warn(
          '[settings] the stored OIDC client secret cannot be decrypted (rotated INSTANCE_SECRET_KEY?); falling back to OIDC_CLIENT_SECRET',
          err,
        )
      }
    }
  }

  return override
}

/** Resolve the effective instance settings: DB values over env over defaults. */
export async function loadInstanceSettings(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstanceSettingsView> {
  const envOidc = readEnvOidcSettings(env)
  const override = await loadOidcSettingsOverride(db, env)

  const clientSecret = override.clientSecret ?? envOidc.clientSecret
  const auditRetentionDays = await resolveEffectiveAuditRetentionDays(db, env)
  const openchamberImage = await resolveOpenChamberImageSettings(db, env)
  const openTerminalImage = await resolveOpenTerminalImageSettings(db, env)
  const email = await resolveEmailConfig(db, env)
  const issuer = override.issuer ?? envOidc.issuer
  const clientId = override.clientId ?? envOidc.clientId

  return {
    oidc: {
      issuer,
      clientId,
      clientSecretSet: clientSecret !== null,
      redirectUri: override.redirectUri ?? envOidc.redirectUri,
      scopes: override.scopes ?? envOidc.scopes,
      defaultOrgSlug:
        override.defaultOrgSlug !== undefined ? override.defaultOrgSlug : envOidc.defaultOrgSlug,
      autoProvision: override.autoProvision ?? envOidc.autoProvision,
      role: override.role ?? envOidc.role,
    },
    ssoEnabled: Boolean(issuer && clientId),
    email: emailView(email),
    auditRetentionDays,
    openchamberImage: openchamberImage.image,
    openTerminalImage: openTerminalImage.image,
    updatedAt: await readLatestUpdatedAt(db),
  }
}

/**
 * Where the effective OpenChamber image came from:
 * `settings` (stored row), `env` (`OPENCHAMBER_IMAGE`) or `default`
 * ({@link OPENCHAMBER_IMAGE}).
 */
export type OpenChamberImageSource = 'settings' | 'env' | 'default'

/** Effective OpenChamber image plus the source it was resolved from. */
export interface ResolvedOpenChamberImage {
  image: string
  source: OpenChamberImageSource
}

/**
 * True for a string that may be handed to `docker run`/`docker pull` as an
 * image reference. Deliberately strict (a container image name plus optional
 * tag/digest/registry) and length-limited, so a mistyped value cannot reach the
 * provisioner's argv in a novel shape.
 */
export function isOpenChamberImageReference(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_OPENCHAMBER_IMAGE_LENGTH &&
    /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(value)
  )
}

/**
 * Resolve the image one-click OpenChamber provisioning uses: the stored
 * Settings → Instance `openchamberImage`, then `OPENCHAMBER_IMAGE`, then
 * {@link OPENCHAMBER_IMAGE}.
 *
 * A hand-edited row or env value that is not a plausible image reference is
 * ignored (and the next fallback applies) rather than passed to docker.
 */
export async function resolveOpenChamberImageSettings(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedOpenChamberImage> {
  const stored = await readSettingJson(db, SETTING_KEYS.openchamberImage)
  if (typeof stored === 'string' && isOpenChamberImageReference(stored.trim())) {
    return { image: stored.trim(), source: 'settings' }
  }
  const fromEnv = envString(env, OPENCHAMBER_IMAGE_ENV)
  if (isOpenChamberImageReference(fromEnv)) {
    return { image: fromEnv, source: 'env' }
  }
  return { image: OPENCHAMBER_IMAGE, source: 'default' }
}

/**
 * Where the effective Open Terminal image came from:
 * `settings` (stored row), `env` (`OPEN_TERMINAL_IMAGE`) or `default`
 * ({@link OPEN_TERMINAL_IMAGE}).
 */
export type OpenTerminalImageSource = 'settings' | 'env' | 'default'

/** Effective Open Terminal image plus the source it was resolved from. */
export interface ResolvedOpenTerminalImage {
  image: string
  source: OpenTerminalImageSource
}

/**
 * Resolve the image one-click Open Terminal provisioning uses: the stored
 * Settings → Instance `openTerminalImage`, then `OPEN_TERMINAL_IMAGE`, then
 * {@link OPEN_TERMINAL_IMAGE}.
 *
 * A hand-edited row or env value that is not a plausible image reference is
 * ignored (and the next fallback applies) rather than passed to docker.
 */
export async function resolveOpenTerminalImageSettings(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedOpenTerminalImage> {
  const stored = await readSettingJson(db, SETTING_KEYS.openTerminalImage)
  if (typeof stored === 'string' && isOpenChamberImageReference(stored.trim())) {
    return { image: stored.trim(), source: 'settings' }
  }
  const fromEnv = envString(env, OPEN_TERMINAL_IMAGE_ENV)
  if (isOpenChamberImageReference(fromEnv)) {
    return { image: fromEnv, source: 'env' }
  }
  return { image: OPEN_TERMINAL_IMAGE, source: 'default' }
}

/* ------------------------------------------------------------------------- */
/* Email provider settings (SMTP, env + DB merge)                            */
/* ------------------------------------------------------------------------- */

/**
 * How the SMTP connection is secured:
 * - `none` — plain SMTP, never upgrades (loopback/capture servers, or a host
 *   that terminates TLS in front of the mail server);
 * - `starttls` — plain connect, then upgrade with STARTTLS when the server
 *   offers it (opportunistic; this is what `smtp://` and port 587 mean);
 * - `implicit` — TLS from the first byte (SMTPS, usually port 465).
 */
export type EmailTlsMode = 'none' | 'starttls' | 'implicit'

/**
 * A preset fills in the SMTP host/port/TLS for a common service. `custom`
 * means the admin typed the host by hand. Presets are a UI convenience only:
 * the server stores the resolved host/port/TLS, so a preset is never needed
 * to send mail.
 */
export type EmailPresetId = 'custom' | 'gmail' | 'outlook' | 'sendgrid' | 'mailgun'

/** SMTP defaults for the presets (host, port, TLS mode). */
export const EMAIL_PRESETS: Readonly<
  Record<Exclude<EmailPresetId, 'custom'>, { host: string; port: number; tls: EmailTlsMode }>
> = {
  gmail: { host: 'smtp.gmail.com', port: 587, tls: 'starttls' },
  outlook: { host: 'smtp.office365.com', port: 587, tls: 'starttls' },
  sendgrid: { host: 'smtp.sendgrid.net', port: 587, tls: 'starttls' },
  mailgun: { host: 'smtp.mailgun.org', port: 587, tls: 'starttls' },
} as const

/** Every preset id, including `custom`. */
export const EMAIL_PRESET_IDS: readonly EmailPresetId[] = [
  'custom',
  'gmail',
  'outlook',
  'sendgrid',
  'mailgun',
] as const

/** Where the effective email provider came from: settings, env, or none. */
export type EmailConfigSource = 'settings' | 'env' | 'none'

/** Sparse DB overrides for the email provider. `password` is plaintext, in memory only. */
export interface EmailSettingsOverride {
  preset?: EmailPresetId
  host?: string
  port?: number
  username?: string
  password?: string
  tls?: EmailTlsMode
  from?: string
}

/** Email provider settings as returned by GET /api/admin/settings (never the password). */
export interface EmailSettingsView {
  /** Preset the effective host/port/TLS match, or `custom`. */
  preset: EmailPresetId
  host: string
  port: number
  username: string
  /** True when a password is effective (stored ciphertext or `SMTP_URL`). */
  passwordSet: boolean
  tls: EmailTlsMode
  from: string
  /** Where the effective provider came from. */
  source: EmailConfigSource
  /** True when a provider is configured and invites are actually emailed. */
  configured: boolean
}

/**
 * Partial email-provider update. `null` on a field clears that stored field
 * (env fallback); `password` is write-only like `oidc.clientSecret` — a
 * non-empty value seals a new password, omitted/empty keeps the stored one,
 * and `null` clears it. A whole-patch `null` clears the stored provider.
 */
export interface EmailSettingsPatch {
  preset?: EmailPresetId | null
  host?: string | null
  port?: number | null
  username?: string | null
  password?: string | null
  tls?: EmailTlsMode | null
  from?: string | null
}

/** A resolved, sendable email configuration (or null when no provider). */
export interface ResolvedEmailConfig {
  source: EmailConfigSource
  host: string
  port: number
  username: string | null
  password: string | null
  tls: EmailTlsMode
  from: string
}

/** True for a known preset id. */
export function isEmailPresetId(value: unknown): value is EmailPresetId {
  return (
    typeof value === 'string' &&
    (EMAIL_PRESET_IDS as readonly string[]).includes(value)
  )
}

/** True for a known TLS mode. */
export function isEmailTlsMode(value: unknown): value is EmailTlsMode {
  return value === 'none' || value === 'starttls' || value === 'implicit'
}

/** Default SMTP port for a TLS mode (587, or 465 for implicit TLS). */
export function defaultEmailPort(tls: EmailTlsMode): number {
  return tls === 'implicit' ? 465 : 587
}

/** True for a plausible SMTP host name or IP literal. */
export function isEmailHost(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_HOST_LENGTH) return false
  if (isIP(value) !== 0) return true
  return /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
    value,
  )
}

/** True for a plausible email address (sender or recipient). */
export function isEmailAddress(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_EMAIL_ADDRESS_LENGTH &&
    /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)
  )
}

/** Which preset the effective host/port/TLS match, or `custom`. */
export function deriveEmailPreset(
  host: string,
  port: number,
  tls: EmailTlsMode,
): EmailPresetId {
  for (const id of Object.keys(EMAIL_PRESETS) as EmailPresetId[]) {
    const preset = EMAIL_PRESETS[id as Exclude<EmailPresetId, 'custom'>]
    if (preset.host === host && preset.port === port && preset.tls === tls) return id
  }
  return 'custom'
}

/** A parsed `SMTP_URL` (`smtp://` or `smtps://`, userinfo optional). */
export interface ParsedSmtpUrl {
  host: string
  port: number
  username: string | null
  password: string | null
  tls: EmailTlsMode
}

/**
 * Parse `SMTP_URL` (`smtp://user:pass@smtp.example.com:587`,
 * `smtps://user:pass@smtp.example.com:465`). `smtp://` means STARTTLS on the
 * default port 587, `smtps://` means implicit TLS on 465. Returns null for
 * anything unparseable (wrong scheme, no host, bad port, undecodable
 * userinfo) so the caller can fall back to "no provider" instead of failing
 * the boot.
 */
export function parseSmtpUrl(value: string): ParsedSmtpUrl | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') return null
  const host = url.hostname
  if (!isEmailHost(host)) return null
  const tls: EmailTlsMode = url.protocol === 'smtps:' ? 'implicit' : 'starttls'
  const port = url.port === '' ? defaultEmailPort(tls) : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  let username: string | null = null
  let password: string | null = null
  try {
    username = url.username === '' ? null : decodeURIComponent(url.username)
    password = url.password === '' ? null : decodeURIComponent(url.password)
  } catch {
    return null
  }
  return { host, port, username, password, tls }
}

/**
 * Resolve the env-only email provider: `SMTP_URL` for the server/credentials
 * and `SMTP_FROM` for the sender address. The sender falls back to the SMTP
 * username when that looks like an email address (Gmail-style logins); with
 * neither, the env provider is unusable and this returns null with a warning
 * — a mailer that cannot set a From would fail every send.
 */
export function resolveEmailConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedEmailConfig | null {
  const raw = envString(env, 'SMTP_URL')
  if (!raw) return null
  const parsed = parseSmtpUrl(raw)
  if (!parsed) {
    console.warn('[settings] ignoring malformed SMTP_URL; email stays unconfigured')
    return null
  }
  const from =
    envString(env, 'SMTP_FROM') ||
    (parsed.username !== null && isEmailAddress(parsed.username) ? parsed.username : '')
  if (!from) {
    console.warn(
      '[settings] SMTP_URL is set but no sender address is available (set SMTP_FROM, or use an email address as the SMTP username); email stays unconfigured',
    )
    return null
  }
  return {
    source: 'env',
    host: parsed.host,
    port: parsed.port,
    username: parsed.username,
    password: parsed.password,
    tls: parsed.tls,
    from,
  }
}

/**
 * Read the sparse DB overrides (decrypting the stored password).
 *
 * Defensive by design, like the OIDC loader: a hand-edited row with a
 * malformed value is ignored instead of breaking every send, and a password
 * that cannot be decrypted (missing/rotated `INSTANCE_SECRET_KEY`) is dropped
 * with a console warning and the env `SMTP_URL` fallback applies.
 */
export async function loadEmailSettingsOverride(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EmailSettingsOverride> {
  const override: EmailSettingsOverride = {}

  const raw = await readSettingJson(db, SETTING_KEYS.email)
  const record = asRecord(raw)
  if (isEmailPresetId(record.preset)) override.preset = record.preset
  const host = optionalString(record.host, MAX_EMAIL_HOST_LENGTH)
  if (host !== undefined && isEmailHost(host)) override.host = host
  if (
    typeof record.port === 'number' &&
    Number.isInteger(record.port) &&
    record.port >= 1 &&
    record.port <= 65535
  ) {
    override.port = record.port
  }
  const username = optionalString(record.username, MAX_EMAIL_ADDRESS_LENGTH)
  if (username !== undefined) override.username = username
  if (isEmailTlsMode(record.tls)) override.tls = record.tls
  const from = optionalString(record.from, MAX_EMAIL_ADDRESS_LENGTH)
  if (from !== undefined && isEmailAddress(from)) override.from = from

  const ciphertext = await readSettingJson(db, SETTING_KEYS.emailPassword)
  if (typeof ciphertext === 'string' && ciphertext.length > 0) {
    const key = resolveInstanceSecretKey(env)
    if (!key) {
      console.warn(
        '[settings] the stored email password cannot be decrypted because INSTANCE_SECRET_KEY is missing or invalid; falling back to SMTP_URL',
      )
    } else {
      try {
        override.password = decryptInstanceSecret(ciphertext, key)
      } catch (err) {
        console.warn(
          '[settings] the stored email password cannot be decrypted (rotated INSTANCE_SECRET_KEY?); falling back to SMTP_URL',
          err,
        )
      }
    }
  }

  return override
}

/**
 * Resolve the effective email provider: the stored Settings → Instance
 * provider when it has a host (and a sender address — an incomplete stored
 * row falls back to env, like a malformed OIDC row), otherwise `SMTP_URL` /
 * `SMTP_FROM`, otherwise null (no provider; invites keep working via
 * copy/share links).
 */
export async function resolveEmailConfig(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedEmailConfig | null> {
  const override = await loadEmailSettingsOverride(db, env)
  if (override.host) {
    const tls = override.tls ?? 'starttls'
    const port =
      override.port ??
      (override.preset !== undefined && override.preset !== 'custom'
        ? EMAIL_PRESETS[override.preset].port
        : defaultEmailPort(tls))
    const from = override.from ?? ''
    if (!isEmailAddress(from)) return resolveEmailConfigFromEnv(env)
    return {
      source: 'settings',
      host: override.host,
      port,
      username: override.username ?? null,
      password: override.password ?? null,
      tls,
      from,
    }
  }
  return resolveEmailConfigFromEnv(env)
}

/** Map a resolved config (or null) onto the API view (never the password). */
function emailView(config: ResolvedEmailConfig | null): EmailSettingsView {
  if (!config) {
    return {
      preset: 'custom',
      host: '',
      port: 587,
      username: '',
      passwordSet: false,
      tls: 'starttls',
      from: '',
      source: 'none',
      configured: false,
    }
  }
  return {
    preset:
      config.source === 'settings'
        ? deriveEmailPreset(config.host, config.port, config.tls)
        : 'custom',
    host: config.host,
    port: config.port,
    username: config.username ?? '',
    passwordSet: config.password !== null,
    tls: config.tls,
    from: config.from,
    source: config.source,
    configured: true,
  }
}

/**
 * Resolve the audit-retention window the boot prune applies: the stored
 * `auditRetentionDays` (validated to 0..{@link MAX_AUDIT_RETENTION_DAYS}),
 * otherwise `AUDIT_RETENTION_DAYS`, otherwise `0` (keep everything).
 *
 * An out-of-range or hand-edited non-integer row is ignored (env fallback), so
 * one bad value can never start deleting the whole log.
 */
export async function resolveEffectiveAuditRetentionDays(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const stored = await readSettingJson(db, SETTING_KEYS.auditRetentionDays)
  if (
    typeof stored === 'number' &&
    Number.isInteger(stored) &&
    stored >= 0 &&
    stored <= MAX_AUDIT_RETENTION_DAYS
  ) {
    return stored
  }
  return resolveAuditRetentionDays(env)
}

/**
 * Validate and persist a partial settings update, returning the merged view.
 *
 * All-or-nothing: validation happens before any write, and the writes for one
 * PUT share a transaction, so a rejected payload never leaves a half-saved
 * configuration. Supplying `oidc.clientSecret` without a valid
 * `INSTANCE_SECRET_KEY` throws {@link InstanceSecretKeyMissingError} (503)
 * before anything is written.
 */
export async function saveInstanceSettings(
  db: Db,
  patch: InstanceSettingsPatch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstanceSettingsView> {
  const oidcPatch = patch.oidc === undefined ? undefined : parseOidcPatch(patch.oidc)
  const auditRetentionDays =
    patch.auditRetentionDays === undefined
      ? undefined
      : parseAuditRetentionDays(patch.auditRetentionDays)
  const openchamberImage =
    patch.openchamberImage === undefined ? undefined : parseOpenchamberImage(patch.openchamberImage)
  const openTerminalImage =
    patch.openTerminalImage === undefined
      ? undefined
      : parseOpenTerminalImage(patch.openTerminalImage)
  const emailPatch = patch.email === undefined ? undefined : parseEmailPatch(patch.email)

  // Resolve the key before writing anything: without it a client secret cannot
  // be sealed, and the request must fail as a whole (503, no partial update).
  let secretCiphertext: string | undefined
  if (oidcPatch?.clientSecret !== undefined && oidcPatch.clientSecret !== null) {
    const key = resolveInstanceSecretKey(env)
    if (!key) throw new InstanceSecretKeyMissingError()
    secretCiphertext = encryptInstanceSecret(oidcPatch.clientSecret, key)
  }

  // Same rule for the email password: it is sealed with the same key, and the
  // whole PUT fails (503, nothing written) when the key is missing.
  let emailPasswordCiphertext: string | undefined
  if (emailPatch && emailPatch.password !== undefined && emailPatch.password !== null) {
    const key = resolveInstanceSecretKey(env)
    if (!key) throw new InstanceSecretKeyMissingError(EMAIL_PASSWORD_KEY_MISSING_MESSAGE)
    emailPasswordCiphertext = encryptInstanceSecret(emailPatch.password, key)
  }

  await withTransaction(db, async (tx) => {
    if (oidcPatch) {
      const oidc = await readSettingJson(tx, SETTING_KEYS.oidc)
      const record = asRecord(oidc)
      applyOidcField(record, 'issuer', oidcPatch.issuer)
      applyOidcField(record, 'clientId', oidcPatch.clientId)
      applyOidcField(record, 'redirectUri', oidcPatch.redirectUri)
      applyOidcField(record, 'scopes', oidcPatch.scopes)
      applyOidcField(record, 'defaultOrgSlug', oidcPatch.defaultOrgSlug)
      if (oidcPatch.autoProvision !== undefined) {
        if (oidcPatch.autoProvision === null) delete record.autoProvision
        else record.autoProvision = oidcPatch.autoProvision
      }
      if (oidcPatch.role !== undefined) {
        if (oidcPatch.role === null) delete record.role
        else record.role = oidcPatch.role
      }
      // An all-cleared row is deleted so the view falls back to env/defaults
      // instead of keeping an empty JSON object around.
      if (Object.keys(record).length === 0) {
        await deleteSetting(tx, SETTING_KEYS.oidc)
      } else {
        await writeSettingJson(tx, SETTING_KEYS.oidc, record)
      }
    }

    if (secretCiphertext !== undefined) {
      await writeSettingJson(tx, SETTING_KEYS.oidcClientSecret, secretCiphertext)
    } else if (oidcPatch?.clientSecret === null) {
      await deleteSetting(tx, SETTING_KEYS.oidcClientSecret)
    }

    if (auditRetentionDays !== undefined) {
      if (auditRetentionDays === null) {
        await deleteSetting(tx, SETTING_KEYS.auditRetentionDays)
      } else {
        await writeSettingJson(tx, SETTING_KEYS.auditRetentionDays, auditRetentionDays)
      }
    }

    if (openchamberImage !== undefined) {
      if (openchamberImage === null) {
        await deleteSetting(tx, SETTING_KEYS.openchamberImage)
      } else {
        await writeSettingJson(tx, SETTING_KEYS.openchamberImage, openchamberImage)
      }
    }

    if (openTerminalImage !== undefined) {
      if (openTerminalImage === null) {
        await deleteSetting(tx, SETTING_KEYS.openTerminalImage)
      } else {
        await writeSettingJson(tx, SETTING_KEYS.openTerminalImage, openTerminalImage)
      }
    }

    if (emailPatch !== undefined) {
      if (emailPatch === null) {
        // Clear the whole stored provider (both rows); the env fallback
        // applies again, or no provider at all.
        await deleteSetting(tx, SETTING_KEYS.email)
        await deleteSetting(tx, SETTING_KEYS.emailPassword)
      } else {
        const stored = await readSettingJson(tx, SETTING_KEYS.email)
        const record = asRecord(stored)
        applyEmailField(record, 'preset', emailPatch.preset)
        applyEmailField(record, 'host', emailPatch.host)
        applyEmailField(record, 'port', emailPatch.port)
        applyEmailField(record, 'username', emailPatch.username)
        applyEmailField(record, 'tls', emailPatch.tls)
        applyEmailField(record, 'from', emailPatch.from)
        // A preset fills in fields the admin has not set explicitly; it
        // never overwrites a stored value (the UI always sends explicit
        // host/port/TLS when a preset is picked).
        if (
          typeof record.preset === 'string' &&
          isEmailPresetId(record.preset) &&
          record.preset !== 'custom'
        ) {
          const preset = EMAIL_PRESETS[record.preset]
          if (record.host === undefined) record.host = preset.host
          if (record.port === undefined) record.port = preset.port
          if (record.tls === undefined) record.tls = preset.tls
        }
        // A non-empty record must be a usable provider: a host without a
        // sender (or vice versa) is a 400, not a half-saved config.
        validateEmailRecord(record)
        if (Object.keys(record).length === 0) {
          // A password without a provider is not a provider: refuse it
          // instead of leaving an orphaned sealed row behind.
          if (emailPasswordCiphertext !== undefined) {
            throw new SettingsValidationError('email.host is required and must be a host name')
          }
          await deleteSetting(tx, SETTING_KEYS.email)
          await deleteSetting(tx, SETTING_KEYS.emailPassword)
        } else {
          // Resolve the port now so the stored row is self-contained.
          if (record.port === undefined) {
            const tls =
              typeof record.tls === 'string' && isEmailTlsMode(record.tls)
                ? record.tls
                : 'starttls'
            record.port = defaultEmailPort(tls)
          }
          await writeSettingJson(tx, SETTING_KEYS.email, record)
        }
      }
    }

    if (emailPasswordCiphertext !== undefined) {
      await writeSettingJson(tx, SETTING_KEYS.emailPassword, emailPasswordCiphertext)
    } else if (emailPatch && emailPatch.password === null) {
      await deleteSetting(tx, SETTING_KEYS.emailPassword)
    }
  })

  return loadInstanceSettings(db, env)
}

/**
 * The field names a patch would change, for the `settings.update` audit event.
 * Never contains values, so no secret can leak through this list.
 */
export function changedSettingsFields(patch: InstanceSettingsPatch): string[] {
  const changed: string[] = []
  if (patch.oidc) {
    for (const field of [
      'issuer',
      'clientId',
      'clientSecret',
      'redirectUri',
      'scopes',
      'defaultOrgSlug',
      'autoProvision',
      'role',
    ] as const) {
      if (patch.oidc[field] !== undefined) {
        changed.push(field === 'clientSecret' ? 'oidc.clientSecret' : `oidc.${field}`)
      }
    }
  }
  if (patch.auditRetentionDays !== undefined) changed.push('auditRetentionDays')
  if (patch.openchamberImage !== undefined) changed.push('openchamberImage')
  if (patch.openTerminalImage !== undefined) changed.push('openTerminalImage')
  if (patch.email === null) {
    changed.push('email')
  } else if (patch.email) {
    for (const field of [
      'preset',
      'host',
      'port',
      'username',
      'password',
      'tls',
      'from',
    ] as const) {
      if (patch.email[field] !== undefined) changed.push(`email.${field}`)
    }
  }
  return changed
}

/* ------------------------------------------------------------------------- */
/* Instance admins                                                           */
/* ------------------------------------------------------------------------- */

/** True when `userId` holds the instance-admin seat. */
export async function isInstanceAdmin(db: Db, userId: string): Promise<boolean> {
  const row = await db.get('SELECT 1 AS x FROM instance_admins WHERE user_id = $1', [userId])
  return Boolean(row)
}

/** Every instance-admin user id, oldest row first (creation order is not stored). */
export async function listInstanceAdminIds(db: Db): Promise<string[]> {
  const rows = await db.all<{ user_id: string }>('SELECT user_id FROM instance_admins ORDER BY user_id ASC')
  return rows.map((row) => row.user_id)
}

/** One instance admin as listed by `GET /api/admin/admins`. */
export interface InstanceAdmin {
  userId: string
  email: string
  name: string
  createdAt: string
}

/** Every instance admin with their account details, earliest account first. */
export async function listInstanceAdmins(db: Db): Promise<InstanceAdmin[]> {
  const rows = await db.all<{
    user_id: string
    email: string
    name: string
    created_at: string
  }>(
    `SELECT u.id AS user_id, u.email, u.name, u.created_at
       FROM instance_admins ia
       JOIN users u ON u.id = ia.user_id
      ORDER BY u.created_at ASC, u.id ASC`,
  )
  return rows.map((row) => ({
    userId: row.user_id,
    email: row.email,
    name: row.name,
    createdAt: row.created_at,
  }))
}

/**
 * Grant the instance-admin seat to an existing user. Returns false when the
 * user already holds the seat (the route answers `409`); throws a `404`
 * `HttpError` when the user id is unknown.
 */
export async function grantInstanceAdmin(db: Db, userId: string): Promise<boolean> {
  const user = await db.get('SELECT 1 AS x FROM users WHERE id = $1', [userId])
  if (!user) throw new HttpError(404, 'user not found')
  const inserted = await db.run(
    'INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
    [userId],
  )
  return inserted > 0
}

/**
 * Revoke the instance-admin seat. The last instance admin can never be
 * revoked (`409`): a deployment must always have someone who can administer
 * it. Returns false when the user does not hold the seat.
 */
export async function revokeInstanceAdmin(db: Db, userId: string): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const lock = await tx.get('SELECT version FROM schema_migrations WHERE version = $1 FOR UPDATE', [
      SCHEMA_VERSION,
    ])
    if (!lock) throw new Error('schema migration sentinel is missing; run migrate() first')

    const holds = await tx.get('SELECT 1 AS x FROM instance_admins WHERE user_id = $1', [userId])
    if (!holds) return false
    const count = await tx.get<{ admin_count: number | string }>(
      'SELECT COUNT(*) AS admin_count FROM instance_admins',
    )
    if (Number(count?.admin_count ?? 0) <= 1) {
      throw new HttpError(409, 'the deployment must keep at least one instance admin')
    }
    await tx.run('DELETE FROM instance_admins WHERE user_id = $1', [userId])
    return true
  })
}

/**
 * Transfer the instance-admin seat from one admin to another user, atomically:
 * the target gains the seat and the source loses it in one transaction, so the
 * deployment never passes through zero admins. The target may already hold
 * the seat (then only the source is revoked); the source must hold it, and the
 * source and target must differ. Throws `404` for an unknown target user and
 * `409` when the source is the last admin and the target is the source (which
 * the route rejects as a `400` first).
 */
export async function transferInstanceAdmin(
  db: Db,
  fromUserId: string,
  toUserId: string,
): Promise<void> {
  if (fromUserId === toUserId) {
    throw new HttpError(400, 'the instance-admin seat cannot be transferred to the same account')
  }
  await withTransaction(db, async (tx) => {
    const lock = await tx.get('SELECT version FROM schema_migrations WHERE version = $1 FOR UPDATE', [
      SCHEMA_VERSION,
    ])
    if (!lock) throw new Error('schema migration sentinel is missing; run migrate() first')

    const holds = await tx.get('SELECT 1 AS x FROM instance_admins WHERE user_id = $1', [
      fromUserId,
    ])
    if (!holds) throw new HttpError(403, 'only an instance admin can transfer the seat')
    const target = await tx.get('SELECT 1 AS x FROM users WHERE id = $1', [toUserId])
    if (!target) throw new HttpError(404, 'user not found')
    await tx.run(
      'INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [toUserId],
    )
    await tx.run('DELETE FROM instance_admins WHERE user_id = $1', [fromUserId])
  })
}

/**
 * Claim the instance-admin seat when `instance_admins` is still empty.
 *
 * The check and insert share a transaction. Every caller first locks the same
 * schema_migrations sentinel row, which is guaranteed to exist after migrate(),
 * so concurrent first registrations are serialized across pooled Postgres
 * connections/processes as well as in PGlite. This avoids the READ COMMITTED
 * race where two INSERT … WHERE NOT EXISTS statements both see an empty table.
 * Returns true only for the call that inserted the one seat.
 */
export async function ensureFirstInstanceAdmin(db: Db, userId: string): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const lock = await tx.get('SELECT version FROM schema_migrations WHERE version = $1 FOR UPDATE', [
      SCHEMA_VERSION,
    ])
    if (!lock) throw new Error('schema migration sentinel is missing; run migrate() first')

    const existing = await tx.get('SELECT 1 AS x FROM instance_admins LIMIT 1')
    if (existing) return false
    const inserted = await tx.run(
      'INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
      [userId],
    )
    return inserted > 0
  })
}

/**
 * Require an authenticated instance admin. Anonymous requests are a `401`,
 * signed-in non-admins a `403`; there is no org check because instance settings
 * are deployment-wide.
 */
export async function requireInstanceAdmin(
  db: Db,
  request: FastifyRequest,
): Promise<{ session: SessionUser }> {
  const session = await requireSession(db, request)
  if (!(await isInstanceAdmin(db, session.user.id))) {
    throw new HttpError(403, 'instance settings can only be managed by the instance admin')
  }
  return { session }
}

/* ------------------------------------------------------------------------- */
/* Secret-key parsing + AES-256-GCM                                          */
/* ------------------------------------------------------------------------- */

/**
 * Parse `INSTANCE_SECRET_KEY` into 32 key bytes, or null when absent/invalid.
 *
 * Accepted encodings (whitespace-trimmed):
 * - 64 hex characters (`randomBytes(32).toString('hex')`);
 * - standard or URL-safe base64 of exactly 32 bytes, padding optional.
 */
export function resolveInstanceSecretKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = envString(env, INSTANCE_SECRET_KEY_ENV)
  if (!raw) return null
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex')

  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/')
  const unpadded = normalized.replace(/=+$/, '')
  // Buffer.from(…, 'base64') silently drops invalid characters, so compare the
  // canonical re-encoding before trusting the result.
  const decoded = Buffer.from(normalized, 'base64')
  if (decoded.length !== INSTANCE_SECRET_KEY_BYTES) return null
  if (decoded.toString('base64').replace(/=+$/, '') !== unpadded) return null
  return decoded
}

/**
 * Seal a plaintext secret with AES-256-GCM.
 *
 * Output format: `v1.<iv-base64url>.<tag-base64url>.<ciphertext-base64url>`.
 * A fresh random 12-byte IV is generated for every call, so the same plaintext
 * produces a different ciphertext each time.
 *
 * When `aad` is given, the value is sealed as
 * `v2.<iv-base64url>.<tag-base64url>.<ciphertext-base64url>` with the AAD
 * bound into the GCM tag: the ciphertext then only opens for a caller that
 * presents the same AAD, which ties it to the identity it was sealed for
 * (see `sealProviderCredential`, C10). The AAD itself is never stored.
 */
export function encryptInstanceSecret(plaintext: string, key: Buffer, aad?: string): string {
  assertSecretKey(key)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return [
    aad !== undefined ? SECRET_CIPHERTEXT_VERSION_AAD : SECRET_CIPHERTEXT_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.')
}

/**
 * Open a ciphertext produced by {@link encryptInstanceSecret}. Throws on an
 * unknown format, a wrong key or tampered bytes (GCM authentication failure).
 */
export function decryptInstanceSecret(ciphertext: string, key: Buffer, aad?: string): string {
  assertSecretKey(key)
  const parts = ciphertext.split('.')
  if (
    parts.length !== 4 ||
    (parts[0] !== SECRET_CIPHERTEXT_VERSION && parts[0] !== SECRET_CIPHERTEXT_VERSION_AAD)
  ) {
    throw new Error('unsupported instance-secret ciphertext format')
  }
  const iv = Buffer.from(parts[1] ?? '', 'base64url')
  const tag = Buffer.from(parts[2] ?? '', 'base64url')
  const data = Buffer.from(parts[3] ?? '', 'base64url')
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('malformed instance-secret ciphertext')
  }
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  if (parts[0] === SECRET_CIPHERTEXT_VERSION_AAD) {
    if (aad === undefined) {
      throw new Error('this ciphertext is bound to an identity (AAD) and cannot open without it')
    }
    decipher.setAAD(Buffer.from(aad, 'utf8'))
  } else if (aad !== undefined) {
    throw new Error('this ciphertext is not bound to an identity (AAD) and cannot satisfy an AAD check')
  }
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

/**
 * Seal the generated OpenChamber UI password of a provisioned workspace with
 * `INSTANCE_SECRET_KEY` (AES-256-GCM, fresh IV, same `v1.iv.tag.ciphertext`
 * format as the OIDC client secret).
 *
 * Throws {@link InstanceSecretKeyMissingError} (503) when the key is absent or
 * invalid. The provisioning route resolves the key through the same check
 * **before** running docker, then seals the generated password once the
 * container is up, so a deployment that cannot store the credential never
 * creates an instance.
 */
export function encryptWorkspaceSecret(
  password: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveInstanceSecretKey(env)
  if (!key) throw new InstanceSecretKeyMissingError(WORKSPACE_SECRET_KEY_MISSING_MESSAGE)
  return encryptInstanceSecret(password, key)
}

/**
 * Open a stored `workspaces.secret_ciphertext`.
 *
 * Returns `null` instead of throwing when the key is missing/invalid or the
 * ciphertext cannot be authenticated (rotated key, tampered/hand-edited row),
 * so the open route can answer a `409` without ever logging or returning the
 * ciphertext. The plaintext is only held for the duration of one login POST.
 */
export function decryptWorkspaceSecret(
  ciphertext: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = resolveInstanceSecretKey(env)
  if (!key) return null
  try {
    return decryptInstanceSecret(ciphertext, key)
  } catch {
    return null
  }
}

function assertSecretKey(key: Buffer): void {
  if (key.length !== INSTANCE_SECRET_KEY_BYTES) {
    throw new Error(`instance secret key must be ${INSTANCE_SECRET_KEY_BYTES} bytes`)
  }
}

/* ------------------------------------------------------------------------- */
/* Validation                                                               */
/* ------------------------------------------------------------------------- */

function parseOidcPatch(value: unknown): OidcSettingsPatch {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SettingsValidationError('oidc must be an object')
  }
  const record = value as Record<string, unknown>
  const patch: OidcSettingsPatch = {}

  if ('issuer' in record) patch.issuer = parseOptionalUrl(record.issuer, 'issuer', MAX_ISSUER_LENGTH)
  if ('clientId' in record) {
    patch.clientId = parseOptionalString(record.clientId, 'clientId', MAX_CLIENT_ID_LENGTH)
  }
  if ('clientSecret' in record) {
    patch.clientSecret = parseClientSecret(record.clientSecret)
  }
  if ('redirectUri' in record) {
    patch.redirectUri = parseOptionalUrl(record.redirectUri, 'redirectUri', MAX_REDIRECT_URI_LENGTH)
  }
  if ('scopes' in record) patch.scopes = parseScopes(record.scopes)
  if ('defaultOrgSlug' in record) {
    patch.defaultOrgSlug = parseOptionalOrgSlug(record.defaultOrgSlug)
  }
  if ('autoProvision' in record) {
    if (record.autoProvision === null) patch.autoProvision = null
    else if (typeof record.autoProvision === 'boolean') patch.autoProvision = record.autoProvision
    else throw new SettingsValidationError('oidc.autoProvision must be a boolean')
  }
  if ('role' in record) {
    if (record.role === null) patch.role = null
    else if (isRole(record.role)) patch.role = record.role
    else throw new SettingsValidationError('oidc.role must be one of: owner, admin, member')
  }
  return patch
}

/**
 * Write-only client secret. `null` clears the stored ciphertext; an empty or
 * whitespace-only string means "keep the stored secret" (the UI always omits
 * an untouched secret field); anything else is sealed verbatim (not trimmed,
 * because secrets may legitimately end in padding characters).
 */
function parseClientSecret(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new SettingsValidationError('oidc.clientSecret must be a string')
  }
  if (value.trim().length === 0) return undefined // keep the stored secret
  if (value.length > 4096) {
    throw new SettingsValidationError('oidc.clientSecret must be 4096 characters or fewer')
  }
  return value
}

/**
 * Write-only email password. `null` clears the stored ciphertext; an empty or
 * whitespace-only string means "keep the stored password" (the UI always
 * omits an untouched password field); anything else is sealed verbatim (not
 * trimmed, because passwords may legitimately end in padding characters).
 */
function parseEmailPassword(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new SettingsValidationError('email.password must be a string')
  }
  if (value.trim().length === 0) return undefined // keep the stored password
  if (value.length > MAX_EMAIL_PASSWORD_LENGTH) {
    throw new SettingsValidationError(
      `email.password must be ${MAX_EMAIL_PASSWORD_LENGTH} characters or fewer`,
    )
  }
  return value
}

/** Parse a partial email-provider patch; `null` clears the stored provider. */
function parseEmailPatch(value: unknown): EmailSettingsPatch | null {
  if (value === null) return null
  if (value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    throw new SettingsValidationError('email must be an object')
  }
  const record = value as Record<string, unknown>
  const patch: EmailSettingsPatch = {}

  if ('preset' in record) {
    if (record.preset === null) patch.preset = null
    else if (typeof record.preset === 'string' && isEmailPresetId(record.preset)) {
      patch.preset = record.preset
    } else {
      throw new SettingsValidationError(
        'email.preset must be one of: custom, gmail, outlook, sendgrid, mailgun',
      )
    }
  }
  if ('host' in record) patch.host = parseOptionalEmailHost(record.host)
  if ('port' in record) patch.port = parseOptionalEmailPort(record.port)
  if ('username' in record) {
    patch.username = parseOptionalString(
      record.username,
      'email.username',
      MAX_EMAIL_ADDRESS_LENGTH,
    )
  }
  if ('password' in record) patch.password = parseEmailPassword(record.password)
  if ('tls' in record) {
    if (record.tls === null) patch.tls = null
    else if (typeof record.tls === 'string' && isEmailTlsMode(record.tls)) patch.tls = record.tls
    else {
      throw new SettingsValidationError('email.tls must be one of: none, starttls, implicit')
    }
  }
  if ('from' in record) patch.from = parseOptionalEmailAddress(record.from)
  return patch
}

/** Trimmed non-empty host, or null for `null`/`''` (clear the field). */
function parseOptionalEmailHost(value: unknown): string | null {
  const host = parseOptionalString(value, 'email.host', MAX_EMAIL_HOST_LENGTH)
  if (host === null) return null
  if (!isEmailHost(host)) {
    throw new SettingsValidationError('email.host must be a host name or IP address')
  }
  return host
}

/** Port 1..65535, or null for `null` (clear the field, preset/TLS default applies). */
function parseOptionalEmailPort(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new SettingsValidationError('email.port must be between 1 and 65535')
  }
  return value
}

/** Trimmed email address, or null for `null`/`''` (clear the field). */
function parseOptionalEmailAddress(value: unknown): string | null {
  const address = parseOptionalString(value, 'email.from', MAX_EMAIL_ADDRESS_LENGTH)
  if (address === null) return null
  if (!isEmailAddress(address)) {
    throw new SettingsValidationError('email.from must be an email address')
  }
  return address
}

/**
 * A merged stored email record must be a usable provider (or empty, which
 * the caller deletes). A host without a sender address — or a sender without
 * a host — is rejected so a PUT can never leave a half-configured provider
 * behind.
 */
function validateEmailRecord(record: Record<string, unknown>): void {
  if (Object.keys(record).length === 0) return
  if (typeof record.host !== 'string' || !isEmailHost(record.host)) {
    throw new SettingsValidationError('email.host is required and must be a host name')
  }
  if (typeof record.from !== 'string' || !isEmailAddress(record.from)) {
    throw new SettingsValidationError('email.from is required and must be an email address')
  }
  if (
    record.port !== undefined &&
    (typeof record.port !== 'number' ||
      !Number.isInteger(record.port) ||
      record.port < 1 ||
      record.port > 65535)
  ) {
    throw new SettingsValidationError('email.port must be between 1 and 65535')
  }
  if (record.tls !== undefined && !isEmailTlsMode(record.tls)) {
    throw new SettingsValidationError('email.tls must be one of: none, starttls, implicit')
  }
}

/** Set or clear (null) one field of the stored `email` object. */
function applyEmailField(
  record: Record<string, unknown>,
  field: string,
  value: string | number | null | undefined,
): void {
  if (value === undefined) return
  if (value === null) delete record[field]
  else record[field] = value
}

function parseAuditRetentionDays(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new SettingsValidationError('auditRetentionDays must be an integer number of days')
  }
  if (value < 0 || value > MAX_AUDIT_RETENTION_DAYS) {
    throw new SettingsValidationError(
      `auditRetentionDays must be between 0 and ${MAX_AUDIT_RETENTION_DAYS}`,
    )
  }
  return value
}

function parseOpenchamberImage(value: unknown): string | null {
  if (value === null) return null
  const image = parseOptionalString(value, 'openchamberImage', MAX_OPENCHAMBER_IMAGE_LENGTH)
  if (image === null) return null
  // A docker image reference: no whitespace or shell metacharacters, so a
  // mistyped value cannot reach the provisioner's `docker run` argv in a novel
  // shape (the provisioner still passes argv directly, never a shell).
  if (!isOpenChamberImageReference(image)) {
    throw new SettingsValidationError('openchamberImage must be a container image reference')
  }
  return image
}

function parseOpenTerminalImage(value: unknown): string | null {
  if (value === null) return null
  const image = parseOptionalString(value, 'openTerminalImage', MAX_OPEN_TERMINAL_IMAGE_LENGTH)
  if (image === null) return null
  // A docker image reference: no whitespace or shell metacharacters, so a
  // mistyped value cannot reach the provisioner's `docker run` argv in a novel
  // shape (the provisioner still passes argv directly, never a shell).
  if (!isOpenChamberImageReference(image)) {
    throw new SettingsValidationError('openTerminalImage must be a container image reference')
  }
  return image
}

function parseOptionalUrl(value: unknown, field: string, maxLength: number): string | null {
  const text = parseOptionalString(value, field, maxLength)
  if (text === null) return null
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new SettingsValidationError(`oidc.${field} must be an absolute http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SettingsValidationError(`oidc.${field} must be an absolute http(s) URL`)
  }
  return text
}

/** Trimmed non-empty string, or null for `null`/`''` (clear the override). */
function parseOptionalString(value: unknown, field: string, maxLength: number): string | null {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new SettingsValidationError(`${field} must be a string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > maxLength) {
    throw new SettingsValidationError(`${field} must be ${maxLength} characters or fewer`)
  }
  return trimmed
}

function parseScopes(value: unknown): string | null {
  const text = parseOptionalString(value, 'oidc.scopes', MAX_SCOPES_LENGTH)
  if (text === null) return null
  const scopes = text.split(/\s+/).filter((scope) => scope.length > 0)
  if (scopes.length === 0) {
    throw new SettingsValidationError('oidc.scopes must contain at least one scope')
  }
  if (!scopes.every((scope) => /^[A-Za-z0-9._:-]+$/.test(scope))) {
    throw new SettingsValidationError('oidc.scopes must be space-separated scope tokens')
  }
  return scopes.join(' ')
}

function parseOptionalOrgSlug(value: unknown): string | null {
  const slug = parseOptionalString(value, 'oidc.defaultOrgSlug', MAX_ORG_SLUG_LENGTH)
  if (slug === null) return null
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) {
    throw new SettingsValidationError(
      'oidc.defaultOrgSlug must be a lowercase slug (letters, digits, dot, dash, underscore)',
    )
  }
  return slug
}

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

/** Read + JSON-parse one setting row; undefined when absent or malformed. */
export async function readSettingJson(db: Db, key: string): Promise<unknown> {
  const row = await db.get<{ value_json: string }>(
    'SELECT value_json FROM instance_settings WHERE key = $1',
    [key],
  )
  if (!row) return undefined
  try {
    return JSON.parse(row.value_json)
  } catch {
    console.warn(`[settings] ignoring malformed JSON for instance setting ${key}`)
    return undefined
  }
}

/** Upsert one setting row with a JSON value. */
export async function writeSettingJson(db: Db, key: string, value: unknown): Promise<void> {
  await db.run(
    `INSERT INTO instance_settings (key, value_json, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(value), nowIso()],
  )
}

/** Remove one setting row (falls back to env/default). */
export async function deleteSetting(db: Db, key: string): Promise<void> {
  await db.run('DELETE FROM instance_settings WHERE key = $1', [key])
}

/* ------------------------------------------------------------------------- */
/* Zero-client remote access settings (encrypted tunnel token, v2 AAD)       */
/* ------------------------------------------------------------------------- */

const REMOTE_ACCESS_MODES = new Set<RemoteAccessMode>([
  'none',
  'cloudflare_named',
  'cloudflare_quick',
  'tailscale_funnel',
])

function isRemoteAccessMode(value: unknown): value is RemoteAccessMode {
  return typeof value === 'string' && REMOTE_ACCESS_MODES.has(value as RemoteAccessMode)
}

/** Load persisted remote-access config and whether a sealed Cloudflare token is stored. */
export async function loadRemoteAccessConfig(
  db: Db,
  _env: NodeJS.ProcessEnv = process.env,
): Promise<{
  config: StoredRemoteAccessConfig
  hasCloudflareToken: boolean
  updatedAt: string | null
}> {
  const [configRow, tokenRow] = await Promise.all([
    db.get<{ value_json: string; updated_at: string }>(
      'SELECT value_json, updated_at FROM instance_settings WHERE key = $1',
      [SETTING_KEYS.remoteAccess],
    ),
    db.get<{ value_json: string; updated_at: string }>(
      'SELECT value_json, updated_at FROM instance_settings WHERE key = $1',
      [SETTING_KEYS.remoteAccessCloudflareToken],
    ),
  ])

  let parsedRecord: Record<string, unknown> = {}
  if (configRow?.value_json) {
    try {
      parsedRecord = asRecord(JSON.parse(configRow.value_json))
    } catch {
      parsedRecord = {}
    }
  }

  const mode: RemoteAccessMode = isRemoteAccessMode(parsedRecord.mode) ? parsedRecord.mode : 'none'
  let publicUrl: string | undefined
  if (typeof parsedRecord.publicUrl === 'string' && parsedRecord.publicUrl.trim().length > 0) {
    try {
      publicUrl = validateHttpsPublicOrigin(parsedRecord.publicUrl)
    } catch {
      publicUrl = undefined
    }
  }
  const enabled = typeof parsedRecord.enabled === 'boolean' && mode !== 'none' ? parsedRecord.enabled : false
  const allowWithoutMfa =
    typeof parsedRecord.allowWithoutMfa === 'boolean' ? parsedRecord.allowWithoutMfa : undefined

  let hasCloudflareToken = false
  if (tokenRow?.value_json) {
    try {
      const parsedToken = JSON.parse(tokenRow.value_json) as unknown
      hasCloudflareToken = typeof parsedToken === 'string' && parsedToken.length > 0
    } catch {
      hasCloudflareToken = false
    }
  }

  const timestamps = [configRow?.updated_at, tokenRow?.updated_at].filter(
    (t): t is string => typeof t === 'string' && t.length > 0,
  )
  const updatedAt = timestamps.length > 0 ? timestamps.sort().at(-1) ?? null : null

  return {
    config: {
      mode,
      ...(publicUrl ? { publicUrl } : {}),
      enabled,
      ...(allowWithoutMfa !== undefined ? { allowWithoutMfa } : {}),
    },
    hasCloudflareToken,
    updatedAt,
  }
}

/**
 * Decrypt the stored Cloudflare tunnel token in memory only (strict v2 AAD).
 * Returns `null` when absent, key missing, or decryption fails.
 */
export async function loadDecryptedCloudflareToken(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const ciphertext = await readSettingJson(db, SETTING_KEYS.remoteAccessCloudflareToken)
  if (typeof ciphertext !== 'string' || ciphertext.length === 0) return null
  const key = resolveInstanceSecretKey(env)
  if (!key) return null
  try {
    return decryptInstanceSecret(ciphertext, key, REMOTE_ACCESS_TOKEN_AAD)
  } catch {
    return null
  }
}

/**
 * Validate and persist remote-access settings and optional Cloudflare tunnel
 * token (sealed with AES-256-GCM v2 AAD). Throws `503` before writing anything
 * when saving a token without a valid `INSTANCE_SECRET_KEY`.
 */
export async function saveRemoteAccessConfig(
  db: Db,
  patch: RemoteAccessConfigPatch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  config: StoredRemoteAccessConfig
  hasCloudflareToken: boolean
  updatedAt: string | null
}> {
  const current = await loadRemoteAccessConfig(db, env)

  let mode: RemoteAccessMode = current.config.mode
  if (patch.mode !== undefined) {
    if (!isRemoteAccessMode(patch.mode)) {
      throw new SettingsValidationError(
        'mode must be one of: none, cloudflare_named, cloudflare_quick, tailscale_funnel',
      )
    }
    mode = patch.mode
  }

  let publicUrl: string | undefined = current.config.publicUrl
  if (patch.publicUrl !== undefined) {
    if (patch.publicUrl === null || patch.publicUrl.trim().length === 0) {
      publicUrl = undefined
    } else {
      try {
        publicUrl = validateHttpsPublicOrigin(patch.publicUrl)
      } catch (err) {
        throw new SettingsValidationError(
          err instanceof Error ? err.message : 'publicUrl must be a valid https:// origin',
        )
      }
    }
  }

  const enabled =
    mode === 'none'
      ? false
      : patch.enabled !== undefined
        ? Boolean(patch.enabled)
        : current.config.enabled

  const allowWithoutMfa =
    patch.allowWithoutMfa !== undefined
      ? Boolean(patch.allowWithoutMfa)
      : current.config.allowWithoutMfa

  // Validate and seal token BEFORE opening transaction so 503 writes nothing.
  let tokenAction: { kind: 'keep' } | { kind: 'clear' } | { kind: 'set'; ciphertext: string } = {
    kind: 'keep',
  }
  if (patch.cloudflareToken === null) {
    tokenAction = { kind: 'clear' }
  } else if (typeof patch.cloudflareToken === 'string') {
    const trimmed = patch.cloudflareToken.trim()
    if (trimmed.length > 0) {
      if (trimmed.length > MAX_REMOTE_ACCESS_TOKEN_LENGTH) {
        throw new SettingsValidationError(
          `cloudflareToken must be ${MAX_REMOTE_ACCESS_TOKEN_LENGTH} characters or fewer`,
        )
      }
      if (/\s/.test(trimmed)) {
        throw new SettingsValidationError('cloudflareToken must not contain whitespace')
      }
      const key = resolveInstanceSecretKey(env)
      if (!key) {
        throw new InstanceSecretKeyMissingError(REMOTE_ACCESS_TOKEN_KEY_MISSING_MESSAGE)
      }
      tokenAction = {
        kind: 'set',
        ciphertext: encryptInstanceSecret(trimmed, key, REMOTE_ACCESS_TOKEN_AAD),
      }
    }
  }

  const storedConfig: StoredRemoteAccessConfig = {
    mode,
    ...(publicUrl ? { publicUrl } : {}),
    enabled,
    ...(allowWithoutMfa !== undefined ? { allowWithoutMfa } : {}),
  }

  await withTransaction(db, async (tx) => {
    await writeSettingJson(tx, SETTING_KEYS.remoteAccess, storedConfig)
    if (tokenAction.kind === 'clear') {
      await deleteSetting(tx, SETTING_KEYS.remoteAccessCloudflareToken)
    } else if (tokenAction.kind === 'set') {
      await writeSettingJson(tx, SETTING_KEYS.remoteAccessCloudflareToken, tokenAction.ciphertext)
    }
  })

  return loadRemoteAccessConfig(db, env)
}

/** Latest instance-settings write time, or null when no row exists. */
async function readLatestUpdatedAt(db: Db): Promise<string | null> {
  const row = await db.get<{ updated_at: string | null }>(
    'SELECT MAX(updated_at) AS updated_at FROM instance_settings',
  )
  const value = row?.updated_at
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Set or clear (null) one optional field of the stored `oidc` object. */
function applyOidcField(
  record: Record<string, unknown>,
  field: string,
  value: string | null | undefined,
): void {
  if (value === undefined) return
  if (value === null) delete record[field]
  else record[field] = value
}

/** The stored `oidc` object from a hand-edited row that may not be an object. */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {}
}

/** A stored optional string, or undefined when absent/empty/wrong type. */
function optionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined
  return trimmed
}

function isRole(value: unknown): value is Role {
  return value === 'owner' || value === 'admin' || value === 'member'
}

function parseRoleOr(value: string, fallback: Role): Role {
  return isRole(value) ? value : fallback
}

function parseBoolean(value: string, fallback: boolean): boolean {
  if (!value) return fallback
  const normalized = value.toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function envString(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]
  return typeof value === 'string' ? value.trim() : ''
}
