import { describe, expect, it } from 'vitest'
import { trustProxyExposureWarning } from '../src/deployment.js'

describe('trustProxyExposureWarning (C15)', () => {
  it('warns only for full trust on a non-loopback bind', () => {
    expect(trustProxyExposureWarning({}, '0.0.0.0')).toBeNull()
    expect(trustProxyExposureWarning({ TRUST_PROXY: 'loopback' }, '0.0.0.0')).toBeNull()
    expect(trustProxyExposureWarning({ TRUST_PROXY: '1' }, '127.0.0.1')).toBeNull()
    expect(trustProxyExposureWarning({ TRUST_PROXY: '1' }, 'localhost')).toBeNull()
    const warning = trustProxyExposureWarning(
      { TRUST_PROXY: '1', TRUST_PROXY_ALLOW_ANYWHERE: '1' },
      '0.0.0.0',
    )
    expect(warning).toContain('TRUST_PROXY=1')
    expect(warning).toContain('X-Forwarded-For')
  })
})
