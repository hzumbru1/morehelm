// First-run setup page for the Overseeker desktop shell.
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

  function invoke(cmd, args) {
    if (!window.__TAURI__ || !window.__TAURI__.core || !window.__TAURI__.core.invoke) {
      return Promise.reject(new Error('Tauri bridge is unavailable in this window.'))
    }
    return window.__TAURI__.core.invoke(cmd, args || {})
  }

  function showError(message) {
    errorBox.textContent = message
    errorBox.style.display = 'block'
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
        statusBox.textContent = 'Signed in as ' + (user.email || user.name || 'you') + ' — opening Overseeker…'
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

  // Initial state: prefill the hub URL if one is already stored (e.g. the
  // session expired and the user is back here to sign in again).
  invoke('get_desktop_status')
    .then(function (status) {
      if (status.hubUrl) hubInput.value = status.hubUrl
      if (status.hubUrl && status.hasSession && !status.sessionUser) {
        subtitle.textContent = 'Your saved sign-in expired. Sign in again to continue.'
      } else if (status.hubUrl) {
        subtitle.textContent = 'Sign in to ' + status.hubUrl + '.'
      }
      if (status.hubUrl) loginSection.classList.remove('hidden')
    })
    .catch(function (err) {
      showError(err && err.message ? err.message : String(err))
    })
})()
