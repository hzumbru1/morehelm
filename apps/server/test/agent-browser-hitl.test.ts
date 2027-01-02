import { describe, expect, it } from 'vitest'
import { detectHumanBlocker } from '../src/agent-browser/url-guard.js'
import { createAgentBrowserService } from '../src/agent-browser/session-manager.js'
import type { AgentBrowserDriver, BrowserPageSnapshot } from '../src/agent-browser/cdp-client.js'

function makeFakeDriver(snapshot: BrowserPageSnapshot): AgentBrowserDriver {
  return {
    viewport: { width: 1280, height: 800 },
    async navigate(url: string) {
      return { url, title: snapshot.title, canGoBack: false, canGoForward: false }
    },
    async goBack() {
      return { url: snapshot.url, title: snapshot.title, canGoBack: false, canGoForward: false }
    },
    async goForward() {
      return { url: snapshot.url, title: snapshot.title, canGoBack: false, canGoForward: false }
    },
    async reload() {
      return { url: snapshot.url, title: snapshot.title, canGoBack: false, canGoForward: false }
    },
    async readPage() {
      return snapshot
    },
    async click() {
      return { x: 10, y: 10 }
    },
    async type() {
      return { x: 10, y: 10 }
    },
    async scroll() {
      return { x: 10, y: 10 }
    },
    async select() {
      return { selected: 'a' }
    },
    getConsoleLogs() {
      return []
    },
    async captureScreenshot() {
      return { dataBase64: '', mimeType: 'image/jpeg', width: 1280, height: 800 }
    },
    async dispatchHumanInput() {},
    async close() {},
  }
}

describe('Agent Browser human-in-the-loop takeover hardening (#187)', () => {
  it('detects Cloudflare/anti-bot challenges and sign-in walls', () => {
    const cf = detectHumanBlocker({
      url: 'https://www.example.com/thing:123',
      title: 'Attention Required! | Cloudflare',
      text: 'Checking if the site connection is secure. Enable JavaScript and cookies to continue.',
    })
    expect(cf.blockerDetected).toBe(true)
    expect(cf.kind).toBe('captcha')

    const loginByInput = detectHumanBlocker({
      url: 'https://www.example.com/login',
      title: 'Sign in',
      text: 'Email and password',
      hasPasswordInput: true,
    })
    expect(loginByInput.blockerDetected).toBe(true)
    expect(loginByInput.kind).toBe('login_gate')

    const loginByText = detectHumanBlocker({
      url: 'https://www.example.com/account',
      title: 'Account',
      text: 'Please sign in to access your downloads.',
    })
    expect(loginByText.blockerDetected).toBe(true)
    expect(loginByText.kind).toBe('login_gate')

    const normal = detectHumanBlocker({
      url: 'https://www.example.com/docs',
      title: 'Documentation',
      text: 'Welcome to the documentation guide.',
    })
    expect(normal.blockerDetected).toBe(false)
    expect(normal.kind).toBeNull()
  })

  it('blocks agent clicks/typing while paused in needs_human and resumes after hand-back', async () => {
    const blockerSnap: BrowserPageSnapshot = {
      url: 'https://www.example.com/download',
      title: 'Just a moment...',
      text: 'Verify you are human before continuing.',
      elements: [],
      blocker: detectHumanBlocker({
        url: 'https://www.example.com/download',
        title: 'Just a moment...',
        text: 'Verify you are human before continuing.',
      }),
      formatted: 'BLOCKER',
    }
    const service = createAgentBrowserService({
      detectBinary: () => ({ name: 'Chromium', executablePath: '/usr/bin/chromium' }),
      driverFactory: async () => makeFakeDriver(blockerSnap),
      reapIntervalMs: 0,
    })
    try {
      const created = await service.createSession({ orgId: 'org-1', userId: 'user-1' })
      await service.agentReadPage('org-1', 'user-1', created.sessionId)

      // Agent must NOT be able to click or type through a CAPTCHA/login blocker.
      await expect(
        service.agentClick('org-1', 'user-1', created.sessionId, { x: 100, y: 100 }),
      ).rejects.toThrow(/Human takeover is required/)
      await expect(
        service.agentType('org-1', 'user-1', created.sessionId, { text: 'test' }),
      ).rejects.toThrow(/Human takeover is required/)

      // User takes over and hands control back -> agent resumes cleanly.
      service.takeOver('org-1', 'user-1', created.sessionId)
      service.handBack('org-1', 'user-1', created.sessionId)
      const clicked = await service.agentClick('org-1', 'user-1', created.sessionId, {
        x: 100,
        y: 100,
      })
      expect(clicked.x).toBe(10)
    } finally {
      await service.disposeAll()
    }
  })
})
