# Email provider (invitations by email)

Invitations are emailed when an email provider and `PUBLIC_URL` are both
configured, and keep working via the copy/share link when either is not. There is no single picked provider:
the instance admin configures whatever SMTP service the deployment already
uses, in **Settings → Instance → Email** (instance-admin only), or with
`SMTP_URL` / `SMTP_FROM` in the environment for Docker/compose installs.

## How it works

- **Settings → Instance → Email**: a generic SMTP provider — host, port,
  username, password, TLS mode and from address — plus presets that fill in
  the SMTP host/port for Gmail, Outlook, SendGrid SMTP and Mailgun SMTP.
- **Precedence**: the saved UI configuration wins when it is set, otherwise
  `SMTP_URL` / `SMTP_FROM`, otherwise no provider (invites work via the
  copy/share link, exactly as before).
- **Test email**: the Email section has a "Send a test email" box. It sends
  with the *saved* provider (save first if you just changed the settings) and
  reports success or the plain failure (host/port + the server's reply).
- **Invitations**: when a provider and `PUBLIC_URL` are configured,
  `POST /api/members/invites` emails the invite (`emailSent: true`) and still
  returns the one-time link, so email is never the only way in. A failed send
  never loses the invite: the admin still gets the link and can share it by
  hand.
- **`PUBLIC_URL` decides the link, never the request**: invite and account
  recovery links are built only from the configured origin. A request `Host`
  header is caller-controlled, so trusting it would let whoever triggered a
  reset aim a genuine single-use token at a page they control. Without
  `PUBLIC_URL` the hub does not email either link — copyable links stay
  relative and the web app completes them with its own origin, while a
  recovery with no surviving factor to check is refused until `PUBLIC_URL`
  is set, since email is its only safe delivery.
- **Changing the provider needs fresh proof**: recovery and invite links go
  through it, so saving or clearing the provider asks for the instance
  admin's password (plus a two-factor code when they have one), or a recent
  sign-in for an SSO account. The rest of the settings form does not.
- **Audit**: saving the provider appends one `settings.update` event listing
  the changed field names only (plus `emailConfigured` / `emailSource`); a
  test send appends one `settings.email_test` event with the provider source
  and outcome only. No address, password or invite link is ever audited.

## TLS modes

| Mode | Meaning | When to use |
| --- | --- | --- |
| `STARTTLS` | Plain connect, then upgrade to TLS when the server offers it (opportunistic) | Port 587 — the default for every preset |
| `Implicit TLS` | TLS from the first byte (SMTPS) | Port 465 |
| `No TLS` | Plain SMTP, never upgrades | Only a loopback or capture server |

`STARTTLS` is opportunistic on purpose: it matches what `smtp://` URLs and
port 587 mean in practice, and every preset below offers it. A server that
does not offer STARTTLS still receives the message in plain text — if that
is unacceptable for a deployment, use implicit TLS (port 465) instead.

## Per-preset setup

### Gmail — `smtp.gmail.com:587`, STARTTLS

- Username: your Gmail address. Password: an **App Password**, not your
  account password — Google account → Security → 2-Step Verification → App
  passwords (requires 2-Step Verification on). A normal account password is
  rejected.
- From: the same Gmail address (Gmail rewrites other From addresses).
- Free Gmail accounts have a daily sending limit (a few hundred messages);
  invites are rare, so this is fine for a small deployment.

### Outlook / Microsoft 365 — `smtp.office365.com:587`, STARTTLS

- Username + password: the mailbox credentials. Tenants that enforce modern
  authentication may need an app password instead.
- From: the mailbox address. Some tenants reject a From that is not the
  authenticated mailbox.

### SendGrid (SMTP) — `smtp.sendgrid.net:587`, STARTTLS

- Username: literally `apikey`. Password: a SendGrid API key with Mail Send
  permission (Settings → API Keys).
- From: an address on a domain authenticated in SendGrid (domain
  authentication / a verified sender). Unauthenticated senders are rejected.

### Mailgun (SMTP) — `smtp.mailgun.org:587`, STARTTLS

- Username + password: the SMTP credentials from the Mailgun domain settings
  (Sending → Domain settings → SMTP credentials). Sandbox domains only send
  to authorized recipients — add invitees as authorized recipients, or use a
  verified custom domain.
- From: an address on the Mailgun domain.

### Custom SMTP

Any SMTP server: host, port, credentials and TLS mode by hand. Leave the
username blank to send without authentication (some internal relays allow
it); leave the port blank to use the preset/TLS default (587, or 465 for
implicit TLS).

## Environment fallback (Docker / compose)

```sh
SMTP_URL=smtp://user:pass@smtp.example.com:587   # or smtps://...:465 for implicit TLS
SMTP_FROM=hub@example.com
```

- `SMTP_URL` is `smtp://` (STARTTLS, default port 587) or `smtps://`
  (implicit TLS, default port 465). The password is URL-encoded when it
  contains special characters (`p@ss` → `p%40ss`).
- `SMTP_FROM` is the sender address. It falls back to the SMTP username when
  that looks like an email address (Gmail-style logins); with neither, the
  env provider is unusable and email stays unconfigured (a warning is logged
  at resolve time).
- In compose, set both in the `.env` file (see `.env.example`) or the `app`
  service environment in `docker-compose.yml`. The UI config still wins when
  an admin saves one later.

## Security

- The SMTP password is **write-only and sealed**: AES-256-GCM under
  `INSTANCE_SECRET_KEY` (the same pattern as the OIDC client secret in
  `src/settings.ts`), a fresh IV per write, stored only as a
  `v1.<iv>.<tag>.<ciphertext>` row (`instance_settings` key
  `email.password`). It is never returned by the API, never logged and never
  audited. Saving a password without a valid `INSTANCE_SECRET_KEY` is a
  `503` and nothing is written — configure the key first, or use
  `SMTP_URL` in the environment (whose password is never stored in the DB).
- Rotating `INSTANCE_SECRET_KEY` makes a stored password undecryptable: the
  resolver falls back to `SMTP_URL` (if set) and logs a warning; an admin
  re-enters the password in Settings → Instance to seal it with the new key.
- A saved provider with a host but no sender address (or vice versa) is
  rejected (`400`) rather than half-saved. Clearing the whole Email section
  (`email: null` on the API) deletes the stored provider and the sealed
  password; the env fallback applies again.
- Invite links are never logged — including inside a sent email's delivery
  failure. A failed send is reported with the host/port and the server's
  reply only.

## Troubleshooting

- **"No email provider is configured"** on the test send (`409`): nothing
  is saved and `SMTP_URL` is unset. Save a provider in Settings → Instance
  → Email, or set `SMTP_URL`/`SMTP_FROM`.
- **Test send fails (`502`)**: the message names the host/port and the
  server's reply — wrong host/port, authentication rejected (check the
  username/password; Gmail needs an App Password, SendGrid needs the
  username `apikey`), or the provider rejecting the From address.
- **Invites arrive but the link is missing**: the email body always carries
  the link; check spam, and the admin can still copy the link from the
  create reply.
- **The Email section shows "Email configured (environment)"**: the
  provider comes from `SMTP_URL`/`SMTP_FROM`. Saving a provider in the UI
  replaces it; clearing the saved provider falls back to it.
- **A password save answers `503`**: `INSTANCE_SECRET_KEY` is missing or
  invalid on the server. Set it (32 bytes as hex or base64) and retry — or
  use `SMTP_URL` in the environment instead.

## Test coverage & scope

- Automated tests verify SMTP configuration, sealing, preset handling, and
  delivery against a local throwaway SMTP capture server
  (`apps/server/test/helpers/mock-smtp.ts`, `apps/server/test/email.test.ts`),
  and the UI smoke test covers the **Settings → Instance → Email** section
  (saving, test-email error surface, Custom-preset TLS retention, and
  clearing).
- Use **Send a test email** in **Settings → Instance → Email** to verify live
  credentials and sender policy against your deployment's SMTP provider.
- Currently, workspace invitations and test emails use the configured SMTP
  provider; password resets and other notifications remain out-of-band.
