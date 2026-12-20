/**
 * Outgoing email for Overseeker (invitations today, nothing else yet).
 *
 * The provider is configurable per deployment (see docs/email.md):
 *
 * - **Settings → Instance → Email** (instance-admin only): a generic SMTP
 *   provider — host, port, username, password, TLS mode (`none` / `starttls` /
 *   `implicit TLS`) and from address — plus presets that fill in the SMTP
 *   host/port for Gmail, Outlook, SendGrid SMTP and Mailgun SMTP. The
 *   password is sealed with AES-256-GCM under `INSTANCE_SECRET_KEY` (the same
 *   pattern as the OIDC client secret in `settings.ts`): write-only, never
 *   returned, logged or audited.
 * - **Environment fallback** for Docker/compose installs: `SMTP_URL`
 *   (`smtp://user:pass@smtp.example.com:587`, or `smtps://` for implicit TLS)
 *   and `SMTP_FROM` (the sender address; falls back to the SMTP username when
 *   that looks like an email address).
 *
 * Precedence: the saved UI configuration wins when it is set, otherwise the
 * environment, otherwise {@link NoopMailer} — invites keep working via the
 * copy/share link, exactly as before. `createMailer` resolves the effective
 * provider (DB, then env) and returns a {@link SmtpMailer} when one is
 * configured.
 *
 * The invite link itself is never logged (it carries the token), and neither
 * is the SMTP password: a failed send is reported with the host/port and the
 * server's reply only.
 */
import nodemailer from 'nodemailer'
import type { Transporter } from 'nodemailer'
import type { Db } from './db.js'
import {
  resolveEmailConfig,
  resolveEmailConfigFromEnv,
  type EmailConfigSource,
  type ResolvedEmailConfig,
} from './settings.js'

/** Reserved environment variables for the env-based SMTP mailer (see above). */
export const SMTP_URL_ENV = 'SMTP_URL'
export const SMTP_FROM_ENV = 'SMTP_FROM'

/** Everything a mailer needs to send one invitation email. */
export interface InviteEmail {
  /** Invitee address (the invite's email). */
  to: string
  /** Invitee display name. */
  name: string
  /** Org the invite joins. */
  orgName: string
  /** Full invite-accept URL (`/#invite=<token>`). Never log this value. */
  inviteUrl: string
  /** When the invite expires (ISO-8601). */
  expiresAt: string
}

/** One plain-text email. */
export interface EmailMessage {
  /** Recipient address. */
  to: string
  /** Subject line. */
  subject: string
  /** Plain-text body. */
  text: string
}

/** Raised when a mailer that is not configured is asked to send. */
export class MailerNotConfiguredError extends Error {
  constructor(
    message = 'no email provider is configured; save one in Settings → Instance → Email, or set SMTP_URL/SMTP_FROM',
  ) {
    super(message)
    this.name = 'MailerNotConfiguredError'
  }
}

/**
 * Outgoing-mail sender. `configured` is false until a real provider is wired
 * in; callers use it to tell the admin whether the invite was emailed or must
 * be shared by hand.
 */
export interface Mailer {
  /** True when this mailer actually delivers email. */
  configured: boolean
  /** Where the effective provider came from (`settings`, `env`, or `none`). */
  source: EmailConfigSource
  /** Send one invitation email. Must never log `inviteUrl`. */
  sendInvite(email: InviteEmail): Promise<void>
  /** Send one plain-text email. Throws when not configured. */
  sendEmail(message: EmailMessage): Promise<void>
}

/**
 * The no-provider mailer: `sendInvite` is a no-op. The invite still exists in
 * the database and its link is returned to the admin once, so invitations
 * work end to end without any email infrastructure.
 */
export class NoopMailer implements Mailer {
  readonly configured = false
  readonly source: EmailConfigSource = 'none'

  async sendInvite(_email: InviteEmail): Promise<void> {
    // No provider configured: the admin shares the invite link out of band.
  }

  async sendEmail(_message: EmailMessage): Promise<void> {
    throw new MailerNotConfiguredError()
  }
}

/** How long an SMTP connect/send may take before the attempt fails. */
export const SMTP_TIMEOUT_MS = 10_000

/**
 * The SMTP mailer: sends through the resolved provider with nodemailer.
 *
 * TLS modes: `implicit` connects with TLS from the first byte (`secure`),
 * `starttls` connects plain and upgrades with STARTTLS when the server
 * offers it (nodemailer's default opportunistic upgrade — this is what
 * `smtp://` URLs and port 587 mean in practice), `none` connects plain and
 * never upgrades (loopback/capture servers). Authentication is only sent
 * when a username is configured. The transport is created lazily so
 * resolving a provider never opens a connection — a dead server fails the
 * first send, not the settings read.
 */
export class SmtpMailer implements Mailer {
  readonly configured = true
  readonly source: EmailConfigSource

  private readonly config: ResolvedEmailConfig
  private transporter: Transporter | null = null

  constructor(config: ResolvedEmailConfig) {
    this.config = config
    this.source = config.source
  }

  async sendInvite(email: InviteEmail): Promise<void> {
    await this.sendEmail({
      to: email.to,
      subject: `You're invited to join ${email.orgName} on Overseeker`,
      text: [
        `Hi ${email.name},`,
        '',
        `You've been invited to join ${email.orgName} on Overseeker.`,
        '',
        `Accept the invitation here (expires ${email.expiresAt}):`,
        email.inviteUrl,
        '',
        'If you were not expecting this invitation, you can ignore it.',
      ].join('\n'),
    })
  }

  async sendEmail(message: EmailMessage): Promise<void> {
    const transporter = this.getTransporter()
    try {
      await transporter.sendMail({
        from: this.config.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      })
    } catch (err) {
      // The invite URL / password never appear here: nodemailer errors carry
      // the server's reply and the host/port only.
      const reason = err instanceof Error ? err.message : String(err)
      throw new Error(
        `could not send email via ${this.config.host}:${this.config.port}: ${reason}`,
      )
    }
  }

  private getTransporter(): Transporter {
    if (this.transporter) return this.transporter
    const { host, port, username, password, tls } = this.config
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: tls === 'implicit',
      // `starttls` upgrades opportunistically when the server offers it
      // (nodemailer's default); `none` never upgrades (ignoreTLS).
      ignoreTLS: tls === 'none',
      auth:
        username !== null && username !== ''
          ? { user: username, pass: password ?? '' }
          : undefined,
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: SMTP_TIMEOUT_MS,
    })
    return this.transporter
  }
}

/**
 * The mailer for this deployment: the saved UI provider when one is set, else
 * the `SMTP_URL`/`SMTP_FROM` environment, else {@link NoopMailer}.
 *
 * `db` may be omitted (env-only resolution, e.g. a caller without a database
 * handle); `env` defaults to `process.env`.
 */
export async function createMailer(
  db?: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Mailer> {
  const config = db
    ? await resolveEmailConfig(db, env)
    : resolveEmailConfigFromEnv(env)
  return config ? new SmtpMailer(config) : new NoopMailer()
}
