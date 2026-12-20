import { describe, expect, it } from 'vitest'
import {
  assessPlainHttpExposure,
  assertProductionDeployment,
  resolveTrustProxy,
} from '../src/deployment.js'

describe('production deployment invariants', () => {
  it('allows HTTPS and local loopback HTTP', () => {
    expect(() => assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'https://hub.example.ts.net' })).not.toThrow()
    expect(() => assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'http://127.0.0.1:8787' })).not.toThrow()
    expect(() => assertProductionDeployment({ NODE_ENV: 'production' })).not.toThrow()
  })

  it('rejects non-loopback plain HTTP production exposure', () => {
    expect(() => assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'http://100.64.0.1:8787' })).toThrow(/HTTPS/)
    expect(() => assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'not a URL' })).toThrow(/PUBLIC_URL/)
  })

  it('does not enforce HTTPS outside production', () => {
    expect(() => assertProductionDeployment({ NODE_ENV: 'test', PUBLIC_URL: 'http://example.internal' })).not.toThrow()
  })

  it('warns on plain HTTP only for non-exempt exposure (D-9b)', () => {
    const exposed = (host: string) =>
      assessPlainHttpExposure({ host, tlsEnabled: false, trustProxy: false })
    // Exempt: loopback in its spellings, tailnet IPs (100.64.0.0/10), *.ts.net.
    expect(exposed('127.0.0.1').exposed).toBe(false)
    expect(exposed('localhost').exposed).toBe(false)
    expect(exposed('::1').exposed).toBe(false)
    expect(exposed('[::1]').exposed).toBe(false)
    expect(exposed('100.64.0.1').exposed).toBe(false)
    expect(exposed('100.127.255.254').exposed).toBe(false)
    expect(exposed('hub.example.ts.net').exposed).toBe(false)
    // Exposed: LAN addresses, the CGNAT range edges outside the tailnet,
    // wildcard binds and public hostnames.
    expect(exposed('192.168.1.20').exposed).toBe(true)
    expect(exposed('100.63.0.1').exposed).toBe(true)
    expect(exposed('100.128.0.1').exposed).toBe(true)
    expect(exposed('0.0.0.0').exposed).toBe(true)
    expect(exposed('hub.example.com').exposed).toBe(true)
    expect(exposed('192.168.1.20').warning).toContain('plain HTTP')
    // Never exposed: built-in TLS on, or a declared TLS-terminating proxy.
    expect(
      assessPlainHttpExposure({ host: '0.0.0.0', tlsEnabled: true, trustProxy: false }).exposed,
    ).toBe(false)
    expect(
      assessPlainHttpExposure({ host: '0.0.0.0', tlsEnabled: false, trustProxy: true }).exposed,
    ).toBe(false)
  })

  it('accepts Cloudflare Tunnel hostnames as production origins', () => {
    // A named tunnel on the operator's own domain and a quick tunnel's
    // *.trycloudflare.com hostname are ordinary HTTPS origins: the
    // production invariant is hostname-agnostic.
    expect(() =>
      assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'https://hub.example.com' }),
    ).not.toThrow()
    expect(() =>
      assertProductionDeployment({
        NODE_ENV: 'production',
        PUBLIC_URL: 'https://brave-otter-1234.trycloudflare.com',
      }),
    ).not.toThrow()
  })

  it('names Cloudflare Tunnel among the plain-HTTP warning remedies', () => {
    const { warning } = assessPlainHttpExposure({
      host: '0.0.0.0',
      tlsEnabled: false,
      trustProxy: false,
    })
    expect(warning).toContain('Cloudflare Tunnel')
  })

  it('trusts proxy headers only by explicit safe configuration', () => {
    expect(resolveTrustProxy({}, '127.0.0.1')).toBe(false)
    expect(resolveTrustProxy({ TRUST_PROXY: 'loopback' }, '127.0.0.1')).toBe(true)
    expect(resolveTrustProxy({ TRUST_PROXY: '1' }, '127.0.0.1')).toBe(true)
    expect(() => resolveTrustProxy({ TRUST_PROXY: 'loopback' }, '0.0.0.0')).toThrow(/loopback/)
  })

  it('refuses TRUST_PROXY=1 on a non-loopback bind unless acknowledged (C15)', () => {
    // The pre-fix behaviour returned true here: with Fastify honouring
    // X-Forwarded-For from every peer, any direct client could rotate
    // addresses past the per-address login rate limit.
    expect(() => resolveTrustProxy({ TRUST_PROXY: '1' }, '0.0.0.0')).toThrow(/TRUST_PROXY/)
    expect(() => resolveTrustProxy({ TRUST_PROXY: 'true' }, '192.168.1.20')).toThrow(
      /TRUST_PROXY_ALLOW_ANYWHERE/,
    )
    // The Docker shape: the operator acknowledges that a host-local proxy
    // is the sole ingress (the published port stays on host loopback).
    expect(
      resolveTrustProxy({ TRUST_PROXY: '1', TRUST_PROXY_ALLOW_ANYWHERE: '1' }, '0.0.0.0'),
    ).toBe(true)
    // Loopback binds never need the acknowledgement.
    expect(resolveTrustProxy({ TRUST_PROXY: 'true' }, '[::1]')).toBe(true)
  })

  it('rejects a PUBLIC_URL with a path in production (C19)', () => {
    // The derived OIDC callback would be <PUBLIC_URL>/api/auth/oidc/callback,
    // which no route serves under a path prefix.
    expect(() =>
      assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'https://hub.example.com/base' }),
    ).toThrow(/without a path/)
    expect(() =>
      assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'http://127.0.0.1:8787/base' }),
    ).toThrow(/without a path/)
    // Origin-only values, including a bare trailing slash, stay valid.
    expect(() =>
      assertProductionDeployment({ NODE_ENV: 'production', PUBLIC_URL: 'https://hub.example.com/' }),
    ).not.toThrow()
  })
})
