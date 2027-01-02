// First-run setup page for the MoreHelm desktop shell.
//
// Runs in the shell's own window (tauri:// origin), not in the hub SPA.
// Talks to the Rust backend through the injected `window.__TAURI__` global
// (see `withGlobalTauri` in tauri.conf.json). No hub code is involved here.
(function () {
  'use strict'

  var $ = function (id) { return document.getElementById(id) }
  var hubInput = $('hub-url')
  var emailInput = $('email')
  var passwordInput = $('password')
  var totpSection = $('totp-section')
  var totpInput = $('totp-code')
  var signinButton = $('signin')
  var continueButton = $('continue')
  var errorBox = $('error')
  var statusBox = $('status')
  var loginSection = $('login-section')
  var subtitle = $('subtitle')
  var localAgentCard = $('local-agent-card')
  var localAgentPill = $('local-agent-pill')
  var localAgentMeta = $('local-agent-meta')
  var startLocalAgentButton = $('start-local-agent')
  var pickJoinFileButton = $('pick-join-file')
  var joinFileCard = $('join-file-card')
  var joinFileMeta = $('join-file-meta')
  var installFromJoinFileButton = $('install-from-join-file')
  var activeJoinFile = null

  function invoke(cmd, args) {
    if (!window.__TAURI__ || !window.__TAURI__.core || !window.__TAURI__.core.invoke) {
      return Promise.reject(new Error('Tauri bridge is unavailable in this window.'))
    }
    return window.__TAURI__.core.invoke(cmd, args || {})
  }

  function showError(message) {
    errorBox.textContent = message
    errorBox.style.display = 'block'
    if (errorBox.scrollIntoView) errorBox.scrollIntoView({ block: 'nearest' })
  }

  function clearError() {
    errorBox.textContent = ''
    errorBox.style.display = 'none'
  }

  function setBusy(busy) {
    signinButton.disabled = busy
    continueButton.disabled = busy
    hubInput.disabled = busy
    emailInput.disabled = busy
    passwordInput.disabled = busy
    if (totpInput) totpInput.disabled = busy
  }

  function hubUrl() {
    return hubInput.value.trim().replace(/\/+$/, '')
  }

  function saveHubUrl() {
    var url = hubUrl()
    if (!url) return Promise.reject(new Error('Enter the hub URL first.'))
    return invoke('set_hub_url', { url: url })
  }

  signinButton.addEventListener('click', function () {
    clearError()
    var email = emailInput.value.trim()
    var password = passwordInput.value
    var totpCode = totpInput ? totpInput.value.trim() : ''
    if (!email || !password) {
      showError('Enter your email and password.')
      return
    }
    setBusy(true)
    statusBox.textContent = 'Signing in…'
    saveHubUrl()
      .then(function () {
        return invoke('desktop_login', {
          email: email,
          password: password,
          totpCode: totpCode || null,
        })
      })
      .then(function (user) {
        statusBox.textContent = 'Signed in as ' + (user.email || user.name || 'you') + ' — opening MoreHelm…'
      })
      .catch(function (err) {
        var msg = err && err.message ? err.message : String(err)
        if (msg.indexOf('TOTP_REQUIRED') !== -1) {
          if (totpSection) totpSection.classList.remove('hidden')
          showError('Enter your 6-digit authenticator code (or a recovery code) to finish signing in.')
          statusBox.textContent = ''
          setBusy(false)
          if (totpInput) totpInput.focus()
          return
        }
        showError(msg)
        statusBox.textContent = ''
        setBusy(false)
      })
  })

  passwordInput.addEventListener('keydown', function (event) {
    if (event.key === 'Enter') signinButton.click()
  })
  if (totpInput) {
    totpInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') signinButton.click()
    })
  }

  continueButton.addEventListener('click', function () {
    clearError()
    setBusy(true)
    statusBox.textContent = 'Opening the hub…'
    saveHubUrl()
      .then(function () { return invoke('continue_without_sign_in') })
      .catch(function (err) {
        showError(err && err.message ? err.message : String(err))
        statusBox.textContent = ''
        setBusy(false)
      })
  })

  function renderLocalAgentStatus(info) {
    if (!localAgentCard || !localAgentPill || !localAgentMeta || !startLocalAgentButton) return
    localAgentCard.classList.remove('hidden')
    localAgentPill.classList.remove('ok', 'warn')
    if (info.running && info.healthy) {
      localAgentPill.textContent = 'Running'
      localAgentPill.classList.add('ok')
      localAgentMeta.textContent =
        'Open Terminal is running silently at ' +
        info.baseUrl +
        '. After signing in, the first-run wizard pairs this computer in one click.'
      startLocalAgentButton.classList.add('hidden')
    } else if (info.openTerminal && info.openTerminal.installed) {
      localAgentPill.textContent = 'Ready'
      localAgentPill.classList.add('ok')
      localAgentMeta.textContent =
        'Open Terminal is installed on ' +
        (info.hostname || 'this computer') +
        '. Start it silently now or pair automatically after signing in.'
      startLocalAgentButton.classList.remove('hidden')
    } else {
      localAgentPill.textContent = 'Not installed'
      localAgentPill.classList.add('warn')
      localAgentMeta.textContent =
        'After signing in, the first-run wizard shows a one-line installer to connect this computer.'
      startLocalAgentButton.classList.add('hidden')
    }
  }

  function refreshLocalAgentStatus() {
    invoke('check_local_agent_status')
      .then(renderLocalAgentStatus)
      .catch(function () {
        // Non-fatal: keep setup screen focused on hub sign-in.
      })
  }

  if (startLocalAgentButton) {
    startLocalAgentButton.addEventListener('click', function () {
      clearError()
      startLocalAgentButton.disabled = true
      startLocalAgentButton.textContent = 'Starting silently…'
      invoke('start_local_agent')
        .then(function (result) {
          if (result && result.ok) {
            refreshLocalAgentStatus()
          } else {
            showError((result && result.error) || 'Could not start local Open Terminal agent.')
          }
        })
        .catch(function (err) {
          showError(err && err.message ? err.message : String(err))
        })
        .then(function () {
          startLocalAgentButton.disabled = false
          startLocalAgentButton.textContent = 'Start local agent silently'
        })
    })
  }

  // First launch on a Mac: choose between installing a hub and connecting.
  var SIGN_IN_TEXT = 'Point the app at your hub and sign in.'
  var installButton = $('install')
  var installedHubUrl = ''
  var mobile = false

  function show(id, visible) {
    $(id).classList.toggle('hidden', !visible)
  }

  function errorText(err) {
    return err && err.message ? err.message : String(err)
  }

  function screen(name, text) {
    clearError()
    statusBox.textContent = ''
    subtitle.textContent = text
    ;['choose-section', 'install-section', 'done-section', 'connect-form'].forEach(function (id) {
      show(id, id === name)
    })
  }

  function choose() {
    screen('choose-section', 'How do you want to start?')
  }

  $('choose-install').addEventListener('click', function () {
    screen('install-section', 'Set up MoreHelm on this computer.')
  })
  $('install-back').addEventListener('click', choose)
  $('connect-back').addEventListener('click', choose)

  $('choose-connect').addEventListener('click', function () {
    screen('connect-form', 'Enter the address of your MoreHelm.')
    show('check-hub', true)
    show('connect-back', true)
    show('use-anyway', false)
    show('login-section', false)
    show('local-agent-card', false)
  })

  function useAddress(url) {
    return invoke('set_hub_url', { url: url }).then(function (saved) {
      if (mobile) {
        // replace, so Back from the hub leaves the app instead of returning here
        window.location.replace(saved)
        return
      }
      clearError()
      statusBox.textContent = ''
      subtitle.textContent = 'Sign in to ' + url
      show('check-hub', false)
      show('use-anyway', false)
      show('login-section', true)
      refreshLocalAgentStatus()
    })
  }

  $('check-hub').addEventListener('click', function () {
    clearError()
    show('use-anyway', false)
    if (!hubUrl()) {
      showError('Enter the address first.')
      return
    }
    $('check-hub').disabled = true
    statusBox.textContent = 'Checking…'
    invoke('check_hub', { url: hubUrl() })
      .then(useAddress)
      .catch(function (err) {
        statusBox.textContent = ''
        showError(errorText(err))
        // The check does not trust your own certificates or pass a proxy sign-in.
        show('use-anyway', true)
      })
      .then(function () { $('check-hub').disabled = false })
  })

  $('use-anyway').addEventListener('click', function () {
    useAddress(hubUrl()).catch(function (err) { showError(errorText(err)) })
  })

  installButton.addEventListener('click', function () {
    clearError()
    installButton.disabled = true
    $('install-back').disabled = true
    show('install-progress', true)
    var log = $('install-log')
    var step = $('install-step')
    log.textContent = ''
    step.textContent = 'Starting…'
    if (step.scrollIntoView) step.scrollIntoView()
    var channel = new window.__TAURI__.core.Channel()
    channel.onmessage = function (line) {
      log.textContent += line + '\n'
      log.scrollTop = log.scrollHeight
      if (line.indexOf('==> ') === 0) step.textContent = line.slice(4)
    }
    invoke('install_local_hub', { onLine: channel })
      .then(function (installed) {
        installedHubUrl = installed.hubUrl
        screen('done-section', 'Ready.')
        $('setup-token').value = installed.setupToken || ''
        show('token-section', !!installed.setupToken)
      })
      .catch(function (err) {
        step.textContent = 'Not installed.'
        $('install-details').open = true
        showError(errorText(err))
        installButton.disabled = false
        $('install-back').disabled = false
      })
  })

  $('copy-token').addEventListener('click', function () {
    $('setup-token').select()
    navigator.clipboard.writeText($('setup-token').value).then(
      function () { statusBox.textContent = 'Copied.' },
      function () { statusBox.textContent = 'Press Cmd+C to copy.' },
    )
  })

  $('open-hub').addEventListener('click', function () {
    clearError()
    invoke('set_hub_url', { url: installedHubUrl })
      .then(function () { return invoke('continue_without_sign_in') })
      .catch(function (err) { showError(errorText(err)) })
  })

  function renderJoinFile(summary) {
    activeJoinFile = summary || null
    if (!joinFileCard || !joinFileMeta) return
    if (!activeJoinFile) {
      joinFileCard.classList.add('hidden')
      return
    }
    joinFileCard.classList.remove('hidden')
    joinFileMeta.textContent = 'Hub: ' + activeJoinFile.hubUrl
    if (hubInput && !hubInput.value.trim()) {
      hubInput.value = activeJoinFile.hubUrl
    }
  }

  function detectDropInJoinFile() {
    if (mobile) return
    invoke('detect_join_file')
      .then(function (summary) {
        if (summary && summary.hubUrl) {
          renderJoinFile(summary)
        }
      })
      .catch(function () {})
  }

  if (pickJoinFileButton) {
    pickJoinFileButton.addEventListener('click', function () {
      clearError()
      invoke('pick_join_file')
        .then(function (summary) {
          if (!summary) return
          renderJoinFile(summary)
          hubInput.value = summary.hubUrl
          statusBox.textContent = 'Loaded join file for ' + summary.hubUrl + '.'
        })
        .catch(function (err) {
          showError(errorText(err))
        })
    })
  }

  if (installFromJoinFileButton) {
    installFromJoinFileButton.addEventListener('click', function () {
      if (!activeJoinFile || !activeJoinFile.path) return
      clearError()
      installFromJoinFileButton.disabled = true
      statusBox.textContent = 'Starting setup with join file…'
      invoke('install_local_agent_from_join_file', {
        joinFilePath: activeJoinFile.path,
        sandboxMode: 'none',
        sandboxNetwork: null,
      })
        .then(function (started) {
          if (started) {
            statusBox.textContent = 'Setup started for ' + activeJoinFile.hubUrl + '. Sign in below when ready.'
            hubInput.value = activeJoinFile.hubUrl
            show('login-section', true)
            refreshLocalAgentStatus()
          } else {
            statusBox.textContent = ''
          }
        })
        .catch(function (err) {
          statusBox.textContent = ''
          showError(errorText(err))
        })
        .then(function () {
          installFromJoinFileButton.disabled = false
        })
    })
  }

  // Phone: only the address screen. A saved hub opens straight away, and this
  // screen stays (with the reason) when it does not answer.
  function startPhone(savedUrl) {
    mobile = true
    screen('connect-form', 'Enter the address of your MoreHelm.')
    show('check-hub', true)
    show('login-section', false)
    if (pickJoinFileButton) show('pick-join-file', false)
    if (joinFileCard) show('join-file-card', false)
    $('hub-note').textContent = 'The https:// address of your hub, for example your Tailscale address.'
    if (!savedUrl) return
    hubInput.value = savedUrl.replace(/\/+$/, '')
    $('check-hub').click()
  }

  // Initial state: prefill the hub URL if one is already stored (e.g. the
  // session expired and the user is back here to sign in again).
  invoke('get_desktop_status')
    .then(function (status) {
      if (status.mobile) {
        startPhone(status.hubUrl)
        return
      }
      refreshLocalAgentStatus()
      detectDropInJoinFile()
      if (!status.hubUrl && status.localSetupSupported) {
        choose()
        return
      }
      screen('connect-form', SIGN_IN_TEXT)
      if (status.hubUrl) hubInput.value = status.hubUrl
      if (status.hubUrl && status.hasSession && !status.sessionUser) {
        subtitle.textContent = 'Your saved sign-in expired. Sign in again to continue.'
      } else if (status.hubUrl) {
        subtitle.textContent = 'Sign in to ' + status.hubUrl + '.'
      }
      if (status.hubUrl) loginSection.classList.remove('hidden')
    })
    .catch(function (err) {
      screen('connect-form', SIGN_IN_TEXT)
      showError(errorText(err))
    })
})()
