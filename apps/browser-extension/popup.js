'use strict'

const statusDot = document.getElementById('status-dot')
const statusBadge = document.getElementById('status-badge')
const errorBanner = document.getElementById('error-banner')
const okBanner = document.getElementById('ok-banner')
const currentOrigin = document.getElementById('current-origin')
const currentTitle = document.getElementById('current-title')
const toggleTabBtn = document.getElementById('toggle-tab-btn')
const approvedCount = document.getElementById('approved-count')
const approvedList = document.getElementById('approved-list')
const approvedEmpty = document.getElementById('approved-empty')
const revokeAllBtn = document.getElementById('revoke-all-btn')
const tokenPrefix = document.getElementById('token-prefix')
const connectForm = document.getElementById('connect-form')
const hubUrlInput = document.getElementById('hub-url')
const bearerTokenInput = document.getElementById('bearer-token')
const connectBtn = document.getElementById('connect-btn')
const disconnectBtn = document.getElementById('disconnect-btn')

let currentState = null

function showError(message) {
  if (message) {
    errorBanner.textContent = message
    errorBanner.classList.remove('hidden')
    okBanner.classList.add('hidden')
  } else {
    errorBanner.classList.add('hidden')
  }
}

function showOk(message) {
  if (message) {
    okBanner.textContent = message
    okBanner.classList.remove('hidden')
    errorBanner.classList.add('hidden')
  } else {
    okBanner.classList.add('hidden')
  }
}

function sendMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message })
        return
      }
      resolve(response || { ok: false, error: 'No response from background worker.' })
    })
  })
}

function renderState(state) {
  currentState = state
  const connStatus = (state.connectionState && state.connectionState.status) || 'disconnected'
  const lastError = (state.connectionState && state.connectionState.lastError) || ''

  statusDot.className = 'brand-dot'
  statusBadge.className = 'badge'
  if (state.paired && connStatus === 'connected') {
    statusDot.classList.add('online')
    statusBadge.classList.add('online')
    statusBadge.textContent = 'Connected'
  } else if (connStatus === 'auth_error') {
    statusDot.classList.add('error')
    statusBadge.classList.add('error')
    statusBadge.textContent = 'Auth error'
  } else if (connStatus === 'error') {
    statusDot.classList.add('error')
    statusBadge.classList.add('error')
    statusBadge.textContent = 'Offline'
  } else {
    statusBadge.textContent = 'Disconnected'
  }

  if (lastError) {
    showError(lastError)
  }

  if (state.hubUrl && !hubUrlInput.value) {
    hubUrlInput.value = state.hubUrl
  }
  tokenPrefix.textContent = state.tokenPrefix ? `${state.tokenPrefix}…` : 'Not paired'
  disconnectBtn.classList.toggle('hidden', !state.paired)
  connectBtn.textContent = state.paired ? 'Reconnect' : 'Connect'

  const tab = state.currentTab
  if (!tab) {
    currentTitle.textContent = 'No active tab'
    currentOrigin.textContent = ''
    toggleTabBtn.disabled = true
    toggleTabBtn.textContent = 'Allow Overseeker on this tab'
    toggleTabBtn.className = 'btn primary'
  } else if (!tab.approvable) {
    currentTitle.textContent = tab.title || 'Internal browser page'
    currentOrigin.textContent = 'Restricted'
    toggleTabBtn.disabled = true
    toggleTabBtn.textContent = 'Cannot approve internal pages'
    toggleTabBtn.className = 'btn'
  } else {
    currentTitle.textContent = tab.title || tab.origin
    currentOrigin.textContent = tab.origin
    toggleTabBtn.disabled = !state.paired
    if (tab.approved) {
      toggleTabBtn.textContent = 'Revoke this tab'
      toggleTabBtn.className = 'btn danger'
    } else {
      toggleTabBtn.textContent = state.paired
        ? 'Allow Overseeker on this tab'
        : 'Connect to hub first'
      toggleTabBtn.className = 'btn primary'
    }
  }

  const tabs = Array.isArray(state.approvedTabs) ? state.approvedTabs : []
  approvedCount.textContent = String(tabs.length)
  revokeAllBtn.classList.toggle('hidden', tabs.length === 0)
  approvedEmpty.classList.toggle('hidden', tabs.length > 0)
  approvedList.innerHTML = ''

  for (const item of tabs) {
    const li = document.createElement('li')
    li.className = 'tab-row'

    const info = document.createElement('div')
    info.className = 'tab-row-info'

    const titleEl = document.createElement('span')
    titleEl.className = 'tab-row-title'
    titleEl.textContent = item.title || item.origin

    const originEl = document.createElement('span')
    originEl.className = 'tab-row-origin'
    originEl.textContent = item.origin

    info.appendChild(titleEl)
    info.appendChild(originEl)

    const revokeBtn = document.createElement('button')
    revokeBtn.type = 'button'
    revokeBtn.className = 'btn ghost sm'
    revokeBtn.textContent = 'Revoke'
    revokeBtn.addEventListener('click', async () => {
      const res = await sendMessage({ action: 'revokeTab', tabId: item.tabId })
      if (!res.ok) showError(res.error || 'Failed to revoke tab.')
      else showOk('Tab access revoked.')
      await refresh()
    })

    li.appendChild(info)
    li.appendChild(revokeBtn)
    approvedList.appendChild(li)
  }
}

async function refresh() {
  const res = await sendMessage({ action: 'getState' })
  if (!res.ok) {
    showError(res.error || 'Could not load extension state.')
    return
  }
  renderState(res)
}

toggleTabBtn.addEventListener('click', async () => {
  if (!currentState || !currentState.currentTab) return
  showError('')
  showOk('')
  if (currentState.currentTab.approved) {
    const res = await sendMessage({ action: 'revokeTab', tabId: currentState.currentTab.tabId })
    if (!res.ok) showError(res.error || 'Failed to revoke tab.')
    else showOk('Revoked access for this tab.')
  } else {
    const res = await sendMessage({ action: 'approveCurrentTab' })
    if (!res.ok) showError(res.error || 'Failed to approve tab.')
    else showOk('Overseeker can now access this tab when "My Chrome" is enabled in chat.')
  }
  await refresh()
})

revokeAllBtn.addEventListener('click', async () => {
  showError('')
  const res = await sendMessage({ action: 'revokeAllTabs' })
  if (!res.ok) showError(res.error || 'Failed to revoke tabs.')
  else showOk('Revoked all approved tabs.')
  await refresh()
})

connectForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  showError('')
  showOk('')
  connectBtn.disabled = true
  try {
    const res = await sendMessage({
      action: 'saveConfig',
      hubUrl: hubUrlInput.value,
      bearerToken: bearerTokenInput.value,
    })
    if (!res.ok) {
      showError(res.error || 'Failed to connect.')
    } else {
      bearerTokenInput.value = ''
      showOk('Connected to your Overseeker hub.')
    }
    await refresh()
  } finally {
    connectBtn.disabled = false
  }
})

disconnectBtn.addEventListener('click', async () => {
  showError('')
  const res = await sendMessage({ action: 'disconnect' })
  if (!res.ok) showError(res.error || 'Failed to disconnect.')
  else showOk('Disconnected and cleared approved tabs.')
  await refresh()
})

void refresh()
