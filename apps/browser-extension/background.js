/*
 * Overseeker in Chrome — Manifest V3 background service worker.
 *
 * Manages pairing configuration (`chrome.storage.local`), explicit per-tab
 * consent (bound to tabId + origin), heartbeat presence reporting, long-poll
 * command execution, and bounded result submission to the user's Overseeker hub.
 */
'use strict'

const STORAGE_KEYS = {
  hubUrl: 'overseekerHubUrl',
  bearerToken: 'overseekerBearerToken',
  approvedTabs: 'overseekerApprovedTabs',
  connectionState: 'overseekerConnectionState',
}

const KEEPALIVE_ALARM = 'overseeker-bridge-keepalive'
const HEARTBEAT_INTERVAL_MS = 15000
const POLL_WAIT_MS = 20000
const BACKOFF_MS = 5000

let pollLoopRunning = false
let pollAbortController = null
let lastHeartbeatAt = 0

function normalizeHubUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (
      parsed.protocol === 'http:' &&
      parsed.hostname !== 'localhost' &&
      parsed.hostname !== '127.0.0.1' &&
      parsed.hostname !== '[::1]'
    ) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

function parseHttpTabOrigin(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return null
  try {
    const parsed = new URL(urlStr)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return { origin: parsed.origin, url: parsed.toString().slice(0, 2048) }
  } catch {
    return null
  }
}

async function loadConfig() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.hubUrl,
    STORAGE_KEYS.bearerToken,
    STORAGE_KEYS.approvedTabs,
    STORAGE_KEYS.connectionState,
  ])
  const hubUrl = typeof stored[STORAGE_KEYS.hubUrl] === 'string' ? stored[STORAGE_KEYS.hubUrl] : ''
  const bearerToken =
    typeof stored[STORAGE_KEYS.bearerToken] === 'string' ? stored[STORAGE_KEYS.bearerToken] : ''
  const approvedTabs =
    stored[STORAGE_KEYS.approvedTabs] && typeof stored[STORAGE_KEYS.approvedTabs] === 'object'
      ? stored[STORAGE_KEYS.approvedTabs]
      : {}
  const connectionState =
    stored[STORAGE_KEYS.connectionState] && typeof stored[STORAGE_KEYS.connectionState] === 'object'
      ? stored[STORAGE_KEYS.connectionState]
      : { status: 'disconnected', lastError: '', lastConnectedAt: null }
  return { hubUrl, bearerToken, approvedTabs, connectionState }
}

async function setConnectionState(status, lastError) {
  const prev = (await chrome.storage.local.get(STORAGE_KEYS.connectionState))[STORAGE_KEYS.connectionState] || {}
  const next = {
    status,
    lastError: lastError || '',
    lastConnectedAt: status === 'connected' ? new Date().toISOString() : prev.lastConnectedAt || null,
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.connectionState]: next })
  return next
}

async function collectValidApprovedTabs() {
  const { approvedTabs } = await loadConfig()
  const nextApprovedMap = {}
  const validList = []
  let changed = false

  for (const [rawId, meta] of Object.entries(approvedTabs)) {
    const tabId = Number(rawId)
    if (!Number.isSafeInteger(tabId) || tabId <= 0 || !meta || typeof meta.origin !== 'string') {
      changed = true
      continue
    }
    try {
      const tab = await chrome.tabs.get(tabId)
      const parsed = parseHttpTabOrigin(tab && tab.url)
      // Automatically revoke consent if the tab navigated to a different origin.
      if (!parsed || parsed.origin !== meta.origin) {
        changed = true
        continue
      }
      nextApprovedMap[String(tabId)] = { origin: parsed.origin, approvedAt: meta.approvedAt || new Date().toISOString() }
      validList.push({
        tabId,
        title: String(tab.title || parsed.origin).slice(0, 200),
        origin: parsed.origin,
        url: parsed.url,
        active: Boolean(tab.active),
      })
    } catch {
      // Tab closed or inaccessible.
      changed = true
    }
  }

  if (changed) {
    await chrome.storage.local.set({ [STORAGE_KEYS.approvedTabs]: nextApprovedMap })
  }
  return { approvedMap: nextApprovedMap, approvedList: validList }
}

function isRedirectResponse(res) {
  return Boolean(res && (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)))
}

async function postHeartbeat(hubUrl, bearerToken, approvedList) {
  const res = await fetch(`${hubUrl}/api/browser-bridge/extension/heartbeat`, {
    method: 'POST',
    credentials: 'omit',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ approvedTabs: approvedList }),
  })
  if (isRedirectResponse(res)) {
    throw new Error('Hub redirected the request; check that the exact Hub URL is configured.')
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error('auth_error')
  }
  if (!res.ok) {
    throw new Error(`Hub heartbeat failed (HTTP ${res.status})`)
  }
}

async function sendHeartbeat(force) {
  const now = Date.now()
  if (!force && now - lastHeartbeatAt < HEARTBEAT_INTERVAL_MS) return
  const { hubUrl, bearerToken } = await loadConfig()
  if (!hubUrl || !bearerToken) return

  const { approvedList } = await collectValidApprovedTabs()
  lastHeartbeatAt = now
  try {
    await postHeartbeat(hubUrl, bearerToken, approvedList)
  } catch (err) {
    if (err && err.message === 'auth_error') {
      await setConnectionState('auth_error', 'Pairing token rejected or revoked. Generate a new token in Overseeker Account.')
    }
    throw err
  }
  await setConnectionState('connected', '')
}

async function submitCommandResult(hubUrl, bearerToken, commandId, result) {
  const res = await fetch(`${hubUrl}/api/browser-bridge/extension/result`, {
    method: 'POST',
    credentials: 'omit',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      commandId,
      ok: Boolean(result && result.ok),
      ...(result && result.ok ? { data: result.data } : { error: (result && result.error) || 'Extension command failed.' }),
    }),
  })
  if (isRedirectResponse(res)) {
    throw new Error('Hub redirected command result submission.')
  }
}

async function executeApprovedCommand(cmd) {
  const args = cmd && cmd.args && typeof cmd.args === 'object' ? cmd.args : {}
  const tabId = Number(args.tabId)
  if (!Number.isSafeInteger(tabId) || tabId <= 0) {
    return { ok: false, error: 'Missing or invalid tabId.' }
  }

  const { approvedMap } = await collectValidApprovedTabs()
  const approvedEntry = approvedMap[String(tabId)]
  if (!approvedEntry) {
    return {
      ok: false,
      error: `Tab ${tabId} is not approved in Overseeker in Chrome. Open the extension popup on that tab and click "Allow Overseeker on this tab".`,
    }
  }

  let tab
  try {
    tab = await chrome.tabs.get(tabId)
  } catch {
    return { ok: false, error: `Approved tab ${tabId} is no longer open.` }
  }
  const parsed = parseHttpTabOrigin(tab && tab.url)
  if (!parsed || parsed.origin !== approvedEntry.origin) {
    return { ok: false, error: `Tab ${tabId} navigated away from its approved origin (${approvedEntry.origin}).` }
  }

  if (cmd.tool === 'chrome_screenshot_tab') {
    if (!tab.active) {
      return {
        ok: false,
        error: 'Switch to the approved tab in Chrome before capturing a screenshot so Overseeker never captures an unapproved tab.',
      }
    }
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
      const base64 = String(dataUrl || '').replace(/^data:image\/png;base64,/i, '')
      if (!base64) return { ok: false, error: 'Chrome returned an empty screenshot.' }
      return {
        ok: true,
        data: {
          imageBase64: base64,
          mimeType: 'image/png',
          title: String(tab.title || '').slice(0, 200),
          origin: parsed.origin,
        },
      }
    } catch (err) {
      return { ok: false, error: `Screenshot failed: ${err && err.message ? err.message : String(err)}` }
    }
  }

  // Inject our zero-dependency content bridge strictly into this approved tab.
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    })
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (toolName, toolArgs) => {
        if (!globalThis.__overseekerContentBridge) {
          return { ok: false, error: 'Content bridge failed to initialize.' }
        }
        return globalThis.__overseekerContentBridge.execute(toolName, toolArgs)
      },
      args: [cmd.tool, args],
    })
    const first = Array.isArray(results) && results[0] ? results[0].result : null
    if (!first || typeof first !== 'object') {
      return { ok: false, error: 'Content script returned no result.' }
    }
    return first
  } catch (err) {
    return { ok: false, error: `Could not run ${cmd.tool} on tab ${tabId}: ${err && err.message ? err.message : String(err)}` }
  }
}

async function runPollLoop() {
  if (pollLoopRunning) return
  pollLoopRunning = true
  try {
    while (true) {
      const { hubUrl, bearerToken } = await loadConfig()
      if (!hubUrl || !bearerToken) {
        await setConnectionState('disconnected', '')
        return
      }
      try {
        await sendHeartbeat(false)
        pollAbortController = new AbortController()
        const pollRes = await fetch(
          `${hubUrl}/api/browser-bridge/extension/poll?waitMs=${POLL_WAIT_MS}`,
          {
            method: 'GET',
            credentials: 'omit',
            redirect: 'manual',
            headers: {
              Authorization: `Bearer ${bearerToken}`,
              Accept: 'application/json',
            },
            signal: pollAbortController.signal,
          },
        )
        pollAbortController = null

        if (isRedirectResponse(pollRes)) {
          await setConnectionState(
            'error',
            'Hub redirected poll request; verify the exact Hub URL in the extension.',
          )
          await new Promise((r) => setTimeout(r, BACKOFF_MS))
          continue
        }

        if (pollRes.status === 401 || pollRes.status === 403) {
          await setConnectionState(
            'auth_error',
            'Pairing token rejected or revoked. Generate a new token in Overseeker Account.',
          )
          return
        }
        if (!pollRes.ok) {
          await setConnectionState('error', `Hub returned HTTP ${pollRes.status}`)
          await new Promise((r) => setTimeout(r, BACKOFF_MS))
          continue
        }

        await setConnectionState('connected', '')
        const payload = await pollRes.json()
        const commands = Array.isArray(payload && payload.commands) ? payload.commands : []
        for (const cmd of commands) {
          if (!cmd || typeof cmd.id !== 'string') continue
          const result = await executeApprovedCommand(cmd)
          await submitCommandResult(hubUrl, bearerToken, cmd.id, result)
        }
      } catch (err) {
        pollAbortController = null
        if (err && err.message === 'auth_error') return
        if (err && err.name === 'AbortError') continue
        await setConnectionState(
          'error',
          err && err.message ? err.message : 'Cannot reach Overseeker hub.',
        )
        await new Promise((r) => setTimeout(r, BACKOFF_MS))
      }
    }
  } finally {
    pollLoopRunning = false
    pollAbortController = null
  }
}

function ensureAlarmAndPoll() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 })
  void runPollLoop()
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarmAndPoll()
})

chrome.runtime.onStartup.addListener(() => {
  ensureAlarmAndPoll()
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === KEEPALIVE_ALARM) {
    void runPollLoop()
  }
})

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { approvedTabs } = await loadConfig()
  if (Object.prototype.hasOwnProperty.call(approvedTabs, String(tabId))) {
    delete approvedTabs[String(tabId)]
    await chrome.storage.local.set({ [STORAGE_KEYS.approvedTabs]: approvedTabs })
    void sendHeartbeat(true).catch(() => {})
  }
})

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const { approvedTabs } = await loadConfig()
  const entry = approvedTabs[String(tabId)]
  if (!entry) return
  if (changeInfo.url) {
    const parsed = parseHttpTabOrigin(changeInfo.url)
    if (!parsed || parsed.origin !== entry.origin) {
      delete approvedTabs[String(tabId)]
      await chrome.storage.local.set({ [STORAGE_KEYS.approvedTabs]: approvedTabs })
      void sendHeartbeat(true).catch(() => {})
      return
    }
  }
  if (changeInfo.title || changeInfo.status === 'complete' || tab) {
    void sendHeartbeat(true).catch(() => {})
  }
})

chrome.tabs.onActivated.addListener(async () => {
  const { approvedTabs } = await loadConfig()
  if (Object.keys(approvedTabs).length > 0) {
    void sendHeartbeat(true).catch(() => {})
  }
})

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only accept control messages from this extension's own popup/extension pages,
  // never from injected tab content scripts or external senders.
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) {
    return false
  }
  void (async () => {
    try {
      const action = message && message.action
      if (action === 'getState') {
        const config = await loadConfig()
        const { approvedList } = await collectValidApprovedTabs()
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true })
        const parsedActive = activeTab ? parseHttpTabOrigin(activeTab.url) : null
        sendResponse({
          ok: true,
          hubUrl: config.hubUrl,
          paired: Boolean(config.hubUrl && config.bearerToken),
          tokenPrefix: config.bearerToken ? config.bearerToken.slice(0, 16) : '',
          connectionState: config.connectionState,
          approvedTabs: approvedList,
          currentTab: activeTab
            ? {
                tabId: activeTab.id,
                title: activeTab.title || '',
                origin: parsedActive ? parsedActive.origin : '',
                approvable: Boolean(parsedActive && activeTab.id > 0),
                approved: Boolean(
                  activeTab.id && approvedList.some((item) => item.tabId === activeTab.id),
                ),
              }
            : null,
        })
        return
      }

      if (action === 'saveConfig') {
        const hubUrl = normalizeHubUrl(message.hubUrl)
        const token = typeof message.bearerToken === 'string' ? message.bearerToken.trim() : ''
        if (!hubUrl) {
          sendResponse({
            ok: false,
            error: 'Enter a valid HTTPS Hub URL (or http://localhost / http://127.0.0.1 for local dev).',
          })
          return
        }
        if (!token.startsWith('ovk_ext_') || token.length < 24) {
          sendResponse({
            ok: false,
            error: 'Enter a valid ovk_ext_... pairing token from Overseeker Account.',
          })
          return
        }
        const prevConfig = await loadConfig()
        const hubChanged = prevConfig.hubUrl !== hubUrl
        const approvedListToSend = hubChanged ? [] : (await collectValidApprovedTabs()).approvedList
        // Verify the candidate hub URL + bearer token BEFORE persisting anything
        // so failed edits never overwrite working credentials or leak tabs across hubs.
        try {
          await postHeartbeat(hubUrl, token, approvedListToSend)
        } catch (err) {
          sendResponse({
            ok: false,
            error: err && err.message === 'auth_error'
              ? 'Pairing token was rejected by the hub. Check the token and try again.'
              : `Could not reach hub: ${err && err.message ? err.message : String(err)}`,
          })
          return
        }
        if (pollAbortController) pollAbortController.abort()
        lastHeartbeatAt = Date.now()
        await chrome.storage.local.set({
          [STORAGE_KEYS.hubUrl]: hubUrl,
          [STORAGE_KEYS.bearerToken]: token,
          ...(hubChanged ? { [STORAGE_KEYS.approvedTabs]: {} } : {}),
        })
        await setConnectionState('connected', '')
        ensureAlarmAndPoll()
        sendResponse({ ok: true })
        return
      }

      if (action === 'disconnect') {
        if (pollAbortController) pollAbortController.abort()
        await chrome.storage.local.set({
          [STORAGE_KEYS.bearerToken]: '',
          [STORAGE_KEYS.approvedTabs]: {},
        })
        await setConnectionState('disconnected', '')
        sendResponse({ ok: true })
        return
      }

      if (action === 'approveCurrentTab') {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true })
        const parsed = activeTab ? parseHttpTabOrigin(activeTab.url) : null
        if (!activeTab || !activeTab.id || !parsed) {
          sendResponse({
            ok: false,
            error: 'Only standard http(s) web pages can be approved for Overseeker.',
          })
          return
        }
        const { approvedTabs } = await loadConfig()
        approvedTabs[String(activeTab.id)] = {
          origin: parsed.origin,
          approvedAt: new Date().toISOString(),
        }
        await chrome.storage.local.set({ [STORAGE_KEYS.approvedTabs]: approvedTabs })
        await sendHeartbeat(true).catch(() => {})
        sendResponse({ ok: true })
        return
      }

      if (action === 'revokeTab') {
        const tabId = Number(message.tabId)
        const { approvedTabs } = await loadConfig()
        delete approvedTabs[String(tabId)]
        await chrome.storage.local.set({ [STORAGE_KEYS.approvedTabs]: approvedTabs })
        await sendHeartbeat(true).catch(() => {})
        sendResponse({ ok: true })
        return
      }

      if (action === 'revokeAllTabs') {
        await chrome.storage.local.set({ [STORAGE_KEYS.approvedTabs]: {} })
        await sendHeartbeat(true).catch(() => {})
        sendResponse({ ok: true })
        return
      }

      sendResponse({ ok: false, error: 'Unknown action.' })
    } catch (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) })
    }
  })()
  return true
})

ensureAlarmAndPoll()
