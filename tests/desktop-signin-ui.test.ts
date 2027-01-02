import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { challengeFromSearch, matchCode, signinLink } from '../apps/web/src/desktop-signin.ts'

const TOKEN = 'Ab3-_'.repeat(9).slice(0, 43)

describe('browser side of the desktop sign-in', () => {
  it('accepts only a well-formed challenge', () => {
    assert.equal(challengeFromSearch(`?desktop_signin=${TOKEN}`), TOKEN)
    for (const bad of ['', '?desktop_signin=short', `?desktop_signin=${TOKEN}x`, `?desktop_signin=${'<'.repeat(43)}`]) {
      assert.equal(challengeFromSearch(bad), null, bad)
    }
  })

  it('shows the same short code on both sides and builds the app link', () => {
    assert.equal(matchCode(TOKEN), TOKEN.slice(0, 6))
    assert.equal(signinLink(TOKEN), `morehelm://auth?code=${TOKEN}`)
  })
})
