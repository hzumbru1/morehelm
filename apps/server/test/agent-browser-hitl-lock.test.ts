/** The takeover pause can only be lifted by a person, or by leaving the blocked page (#187). */
import { describe, expect, it } from 'vitest'
import type { AgentBrowserDriver, BrowserPageSnapshot } from '../src/agent-browser/cdp-client.js'
import { createAgentBrowserService } from '../src/agent-browser/session-manager.js'
import { detectHumanBlocker } from '../src/agent-browser/url-guard.js'

const page = (url: string, title: string, text: string, hasPasswordInput = false): BrowserPageSnapshot => ({
  url,
  title,
  text,
  elements: [],
  blocker: detectHumanBlocker({ url, title, text, hasPasswordInput }),
  formatted: text,
})
const CAPTCHA = page('https://www.example.com/a', 'Just a moment...', 'Verify you are human.')
const LOGIN = page('https://www.example.com/settings', 'Settings', 'Change password', true)

async function session(pages: Record<string, BrowserPageSnapshot>, start: BrowserPageSnapshot) {
  let current = start
  const nav = () => ({ url: current.url, title: current.title, canGoBack: false, canGoForward: false })
  const driver = {
    viewport: { width: 1280, height: 800 },
    navigate: async (url: string) => {
      current = pages[url] ?? page(url, 'Docs', 'Welcome.')
      return nav()
    },
    readPage: async () => current,
    click: async () => ({ x: 1, y: 1 }),
    getConsoleLogs: () => [],
    close: async () => {},
  } as unknown as AgentBrowserDriver
  const service = createAgentBrowserService({
    detectBinary: () => ({ name: 'Chromium', executablePath: '/usr/bin/chromium' }),
    driverFactory: async () => driver,
    reapIntervalMs: 0,
    takeoverTimeoutMs: 20,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  const { sessionId } = await service.createSession({ orgId: 'o', userId: 'u' })
  await service.agentReadPage('o', 'u', sessionId)
  return {
    service,
    sessionId,
    click: () => service.agentClick('o', 'u', sessionId, { x: 1, y: 1 }),
    go: (url: string) => service.navigate('o', 'u', sessionId, url, 'agent'),
    read: () => service.agentReadPage('o', 'u', sessionId),
  }
}

describe('takeover lock', () => {
  it('stays after reloading the blocked page', async () => {
    const s = await session({ [CAPTCHA.url]: CAPTCHA }, CAPTCHA)
    await s.go(CAPTCHA.url)
    await expect(s.click()).rejects.toThrow(/takeover is required/)
    await s.service.disposeAll()
  })

  it('stays after the wait for a person times out', async () => {
    const s = await session({}, CAPTCHA)
    await s.service.requestTakeover('o', 'u', s.sessionId, 'captcha')
    await expect(s.click()).rejects.toThrow(/takeover is required/)
    await s.service.disposeAll()
  })

  it('lifts when the agent leaves for an ordinary page', async () => {
    const s = await session({}, CAPTCHA)
    await s.go('https://docs.example.com/')
    await expect(s.click()).resolves.toBeTruthy()
    await s.service.disposeAll()
  })

  it('does not block the same password page again once a person handed it back', async () => {
    const s = await session({}, LOGIN)
    s.service.takeOver('o', 'u', s.sessionId)
    s.service.handBack('o', 'u', s.sessionId)
    await s.read()
    await expect(s.click()).resolves.toBeTruthy()
    await s.service.disposeAll()
  })

  it('does not mistake an ordinary page for a challenge', () => {
    const blocker = detectHumanBlocker({
      url: 'https://www.example.com/dashboard',
      title: 'Dashboard',
      text: '3 items need your attention. Attention required on the billing tab.',
    })
    expect(blocker.blockerDetected).toBe(false)
  })
})
