/**
 * Built-in TLS for the hub (opt-in, off by default).
 *
 * The hub normally sits behind `tailscale serve` or another reverse proxy
 * that terminates TLS — that stays the recommended setup, and plain HTTP
 * keeps working for loopback / trusted-proxy deployments. Built-in TLS is
 * for direct access (LAN, Tailscale IP, a host without a proxy in front):
 * the operator provides a certificate + private key and the hub serves HTTPS
 * itself on the same port.
 *
 *   TLS_ENABLED=1
 *   TLS_CERT_FILE=/path/to/fullchain.pem   # PEM certificate (leaf, or leaf + chain)
 *   TLS_KEY_FILE=/path/to/privkey.pem      # PEM private key, unencrypted
 *
 * Setting both files also enables TLS without `TLS_ENABLED`. The server fails
 * fast at startup with a named error when TLS is enabled but a file is
 * missing, unreadable, or not valid PEM — it never starts half-configured.
 * See docs/tls-and-csrf.md for how to generate a local certificate (the
 * `scripts/generate-local-cert.sh` helper), where the files live, and how the
 * desktop shell and browsers handle a self-signed certificate: the hub logs
 * the certificate's SHA-256 fingerprint at startup and the operator compares
 * it before trusting anything — the shell never silently accepts a cert.
 *
 * The fingerprint is formatted exactly like `openssl x509 -fingerprint
 * -sha256 -noout` (colon-separated uppercase hex) so the two can be compared
 * character for character.
 */
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** `1`/`true` to serve HTTPS directly (both files still required). */
export const TLS_ENABLED_ENV = 'TLS_ENABLED'
/** PEM certificate file (leaf, or leaf + chain) for built-in TLS. */
export const TLS_CERT_FILE_ENV = 'TLS_CERT_FILE'
/** PEM private key file (unencrypted) for built-in TLS. */
export const TLS_KEY_FILE_ENV = 'TLS_KEY_FILE'

export interface TlsConfig {
  enabled: boolean
  certFile?: string
  keyFile?: string
}

export interface TlsCredentials {
  key: Buffer
  cert: Buffer
  /** SHA-256 fingerprint of the leaf certificate, `openssl -fingerprint` format. */
  fingerprint: string
}

/**
 * Resolve built-in TLS from the environment.
 *
 * Off by default. Enabled by `TLS_ENABLED=1`/`true`, or by setting both
 * `TLS_CERT_FILE` and `TLS_KEY_FILE`. A half-configured setup (one file, or
 * the flag without files) throws with the missing piece named.
 */
export function resolveTlsConfig(env: NodeJS.ProcessEnv): TlsConfig {
  const enabledFlag = isTruthyFlag(env[TLS_ENABLED_ENV])
  const certFile = (env[TLS_CERT_FILE_ENV] ?? '').trim()
  const keyFile = (env[TLS_KEY_FILE_ENV] ?? '').trim()
  const enabled = enabledFlag || (certFile !== '' && keyFile !== '')

  if (!enabled) {
    if (certFile !== '' || keyFile !== '') {
      throw new Error(
        'TLS_CERT_FILE and TLS_KEY_FILE must be set together (or unset to keep plain HTTP)',
      )
    }
    return { enabled: false }
  }
  if (certFile === '') {
    throw new Error('TLS_ENABLED=1 requires TLS_CERT_FILE (PEM certificate file)')
  }
  if (keyFile === '') {
    throw new Error('TLS_ENABLED=1 requires TLS_KEY_FILE (PEM private key file)')
  }
  return { enabled: true, certFile, keyFile }
}

function isTruthyFlag(value: string | undefined): boolean {
  const flag = (value ?? '').trim().toLowerCase()
  return flag === '1' || flag === 'true' || flag === 'yes' || flag === 'on'
}

/**
 * Read and validate the certificate + key for a resolved TLS config.
 *
 * Throws with the offending file named when a file cannot be read or is not
 * valid PEM. Returns the raw PEM buffers (what Fastify's `https` option
 * takes) plus the leaf certificate's SHA-256 fingerprint for the startup log.
 * The private key is never logged.
 */
export function loadTlsCredentials(config: TlsConfig): TlsCredentials {
  if (!config.enabled || !config.certFile || !config.keyFile) {
    throw new Error('TLS is not enabled; resolveTlsConfig first')
  }

  let certPem: Buffer
  try {
    certPem = readFileSync(config.certFile)
  } catch {
    throw new Error(`cannot read TLS certificate file ${config.certFile} (TLS_CERT_FILE)`)
  }
  let keyPem: Buffer
  try {
    keyPem = readFileSync(config.keyFile)
  } catch {
    throw new Error(`cannot read TLS private key file ${config.keyFile} (TLS_KEY_FILE)`)
  }

  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(certPem)
  } catch {
    throw new Error(`TLS_CERT_FILE ${config.certFile} is not a valid PEM certificate`)
  }
  try {
    createPrivateKey(keyPem)
  } catch {
    throw new Error(`TLS_KEY_FILE ${config.keyFile} is not a valid PEM private key`)
  }

  return { key: keyPem, cert: certPem, fingerprint: sha256Fingerprint(certificate.raw) }
}

/** SHA-256 fingerprint of DER bytes, colon-separated uppercase hex (openssl style). */
export function sha256Fingerprint(der: Buffer): string {
  return createHash('sha256')
    .update(der)
    .digest('hex')
    .toUpperCase()
    .replace(/([0-9A-F]{2})(?=[0-9A-F])/g, '$1:')
}
