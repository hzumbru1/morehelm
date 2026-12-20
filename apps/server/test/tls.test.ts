/**
 * Built-in TLS configuration + HTTPS serving tests.
 *
 * Certificates are generated at runtime with `openssl` into a throwaway
 * temp directory (skipped when openssl is unavailable) — no test key or
 * certificate is ever committed. The HTTPS listen test uses the production
 * app factory with an in-memory PGlite database on an ephemeral port.
 */
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, type TestContext } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { loadTlsCredentials, resolveTlsConfig, sha256Fingerprint } from '../src/tls.js'
import { createTestDb } from './helpers/db.js'

const OPENSSL_CONFIG = `[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = 127.0.0.1
[v3]
subjectAltName = DNS:localhost,IP:127.0.0.1
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
`

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** Throwaway self-signed cert + key in a temp directory (never committed). */
function generateLocalCert(): { dir: string; certFile: string; keyFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'overseeker-tls-test-'))
  const configFile = join(dir, 'openssl.cnf')
  const certFile = join(dir, 'fullchain.pem')
  const keyFile = join(dir, 'privkey.pem')
  writeFileSync(configFile, OPENSSL_CONFIG)
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile, '-out', certFile,
      '-days', '2', '-config', configFile, '-extensions', 'v3',
    ],
    { stdio: 'ignore' },
  )
  return { dir, certFile, keyFile }
}

function skipWithoutOpenssl(ctx: TestContext): boolean {
  if (hasOpenssl()) return false
  ctx.skip()
  return true
}

describe('built-in TLS configuration', () => {
  it('is off by default', () => {
    expect(resolveTlsConfig({})).toEqual({ enabled: false })
    expect(resolveTlsConfig({ TLS_ENABLED: '0' })).toEqual({ enabled: false })
    expect(resolveTlsConfig({ TLS_ENABLED: '' })).toEqual({ enabled: false })
  })

  it('enables TLS from the flag or from both files', () => {
    expect(resolveTlsConfig({ TLS_ENABLED: '1', TLS_CERT_FILE: 'c.pem', TLS_KEY_FILE: 'k.pem' })).toEqual({
      enabled: true,
      certFile: 'c.pem',
      keyFile: 'k.pem',
    })
    expect(resolveTlsConfig({ TLS_CERT_FILE: 'c.pem', TLS_KEY_FILE: 'k.pem' })).toEqual({
      enabled: true,
      certFile: 'c.pem',
      keyFile: 'k.pem',
    })
  })

  it('fails fast on a half-configured setup, naming the missing piece', () => {
    expect(() => resolveTlsConfig({ TLS_ENABLED: '1' })).toThrow(/TLS_CERT_FILE/)
    expect(() => resolveTlsConfig({ TLS_ENABLED: 'true', TLS_CERT_FILE: 'c.pem' })).toThrow(
      /TLS_KEY_FILE/,
    )
    expect(() => resolveTlsConfig({ TLS_CERT_FILE: 'c.pem' })).toThrow(/together/)
    expect(() => resolveTlsConfig({ TLS_KEY_FILE: 'k.pem' })).toThrow(/together/)
  })

  it('loads credentials and fingerprints the leaf certificate (openssl format)', async (ctx) => {
    if (skipWithoutOpenssl(ctx)) return
    const { dir, certFile, keyFile } = generateLocalCert()
    try {
      const creds = loadTlsCredentials(resolveTlsConfig({ TLS_CERT_FILE: certFile, TLS_KEY_FILE: keyFile }))
      expect(creds.key.length).toBeGreaterThan(0)
      expect(creds.cert.length).toBeGreaterThan(0)
      expect(creds.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)

      // Independent check: openssl's own fingerprint for the same file.
      // (LibreSSL labels it `sha256 Fingerprint=`, OpenSSL `SHA256
      // Fingerprint=` — only the value after `=` is compared.)
      const reported = execFileSync('openssl', [
        'x509', '-in', certFile, '-noout', '-fingerprint', '-sha256',
      ]).toString().trim()
      expect(reported.split('=').slice(1).join('=').trim()).toBe(creds.fingerprint)

      // And the DER hash directly.
      const certificate = new X509Certificate(readFileSync(certFile))
      expect(creds.fingerprint).toBe(sha256Fingerprint(certificate.raw))
      expect(createHash('sha256').update(certificate.raw).digest('hex')).toBe(
        creds.fingerprint.replaceAll(':', '').toLowerCase(),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses unreadable or non-PEM files with the file named', async (ctx) => {
    if (skipWithoutOpenssl(ctx)) return
    const { dir, certFile, keyFile } = generateLocalCert()
    try {
      expect(() =>
        loadTlsCredentials(resolveTlsConfig({ TLS_CERT_FILE: join(dir, 'missing.pem'), TLS_KEY_FILE: keyFile })),
      ).toThrow(/missing\.pem/)
      expect(() =>
        loadTlsCredentials(resolveTlsConfig({ TLS_CERT_FILE: certFile, TLS_KEY_FILE: join(dir, 'missing.pem') })),
      ).toThrow(/missing\.pem/)

      const badCert = join(dir, 'bad.pem')
      writeFileSync(badCert, 'not a certificate\n')
      expect(() =>
        loadTlsCredentials(resolveTlsConfig({ TLS_CERT_FILE: badCert, TLS_KEY_FILE: keyFile })),
      ).toThrow(/not a valid PEM certificate/)

      const badKey = join(dir, 'bad-key.pem')
      writeFileSync(badKey, 'not a key\n')
      expect(() =>
        loadTlsCredentials(resolveTlsConfig({ TLS_CERT_FILE: certFile, TLS_KEY_FILE: badKey })),
      ).toThrow(/not a valid PEM private key/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('built-in TLS serving', () => {
  const closables: { close: () => Promise<unknown> }[] = []

  afterEach(async () => {
    for (const closable of closables.splice(0)) await closable.close()
  })

  it('serves HTTPS on the same port and refuses plain HTTP there', async (ctx) => {
    if (skipWithoutOpenssl(ctx)) return
    const { dir, certFile, keyFile } = generateLocalCert()
    const db: Db = await createTestDb()
    closables.push(db)
    try {
      const creds = loadTlsCredentials(
        resolveTlsConfig({ TLS_CERT_FILE: certFile, TLS_KEY_FILE: keyFile }),
      )
      const app = buildApp(db, { tls: { key: creds.key, cert: creds.cert } })
      closables.push(app)
      await app.listen({ port: 0, host: '127.0.0.1' })
      const address = app.server.address()
      if (!address || typeof address === 'string') throw new Error('expected a TCP address')

      const health = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        httpsGet(
          `https://127.0.0.1:${address.port}/health`,
          { rejectUnauthorized: false },
          (response) => {
            let body = ''
            response.on('data', (chunk: Buffer) => {
              body += chunk.toString('utf8')
            })
            response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
          },
        ).on('error', reject)
      })
      expect(health.status).toBe(200)
      expect(JSON.parse(health.body) as { ok: unknown }).toMatchObject({ ok: true })

      // Plain HTTP to the TLS port is refused (the TLS handshake cannot complete).
      const plainFailed = await new Promise<boolean>((resolve) => {
        httpGet(`http://127.0.0.1:${address.port}/health`)
          .on('error', () => resolve(true))
          .on('response', () => resolve(false))
      })
      expect(plainFailed).toBe(true)
      expect(existsSync(certFile)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
