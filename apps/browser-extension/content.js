/*
 * Overseeker in Chrome — on-demand content script bridge.
 *
 * Injected ONLY into tabs the user explicitly approved in the extension popup.
 * Enforces strict password isolation: never reads or writes <input type="password">
 * or password-autocomplete fields, and bounds extracted DOM text cleanly.
 */
(function installOverseekerContentBridge() {
  'use strict'

  if (globalThis.__overseekerContentBridge) return

  const MAX_TEXT_CHARS = 50000
  const MAX_ELEMENTS = 120

  function isPasswordElement(el) {
    if (!el || typeof el !== 'object') return false
    const tag = (el.tagName || '').toUpperCase()
    if (tag === 'INPUT') {
      const type = String(el.type || el.getAttribute('type') || '').toLowerCase()
      if (type === 'password') return true
    }
    const ac = String(el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase()
    if (ac.includes('password') || ac.includes('one-time-code')) return true
    const name = String(el.getAttribute && el.getAttribute('name') || '').toLowerCase()
    const id = String(el.id || '').toLowerCase()
    const aria = String(el.getAttribute && el.getAttribute('aria-label') || '').toLowerCase()
    if (/(?:^|[^a-z])(?:passw(?:or)?d|passcode|pwd)(?:[^a-z]|$)/.test(`${name} ${id} ${aria}`)) {
      return true
    }
    return false
  }

  function isElementVisible(el) {
    if (!el || !(el instanceof Element)) return false
    const style = window.getComputedStyle(el)
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false
    }
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  function buildShortSelector(el) {
    if (!el || !(el instanceof Element)) return ''
    if (el.id && /^[A-Za-z_][A-Za-z0-9_-]{0,60}$/.test(el.id)) {
      return `#${el.id}`
    }
    const tag = el.tagName.toLowerCase()
    const name = el.getAttribute('name')
    if (name && /^[A-Za-z0-9_.-]{1,60}$/.test(name)) {
      return `${tag}[name="${name}"]`
    }
    const aria = el.getAttribute('aria-label')
    if (aria && aria.length <= 60 && !aria.includes('"')) {
      return `${tag}[aria-label="${aria}"]`
    }
    const role = el.getAttribute('role')
    if (role && /^[a-z-]{1,30}$/.test(role)) {
      return `${tag}[role="${role}"]`
    }
    return tag
  }

  function readTab(args) {
    const requestedMax =
      args && typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
        ? Math.max(500, Math.min(MAX_TEXT_CHARS, Math.round(args.maxChars)))
        : 20000

    // Clone text extraction while skipping script/style/password values.
    const bodyText = document.body ? String(document.body.innerText || '') : ''
    const cleanedText = bodyText.replace(/\n{3,}/g, '\n\n').trim()
    const truncated = cleanedText.length > requestedMax
    const text = truncated ? cleanedText.slice(0, requestedMax) : cleanedText

    const interactive = []
    const candidates = document.querySelectorAll(
      'a[href], button, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"]',
    )
    for (const el of candidates) {
      if (interactive.length >= MAX_ELEMENTS) break
      if (!isElementVisible(el)) continue
      if (isPasswordElement(el)) continue
      const rect = el.getBoundingClientRect()
      const tag = el.tagName.toLowerCase()
      const entry = {
        tag,
        selector: buildShortSelector(el),
        text: String(el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120),
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      }
      if (tag === 'input') {
        entry.inputType = String(el.type || 'text').toLowerCase()
        if (entry.inputType !== 'hidden') {
          entry.valuePreview = String(el.value || '').slice(0, 80)
        }
      } else if (tag === 'textarea' || tag === 'select') {
        entry.valuePreview = String(el.value || '').slice(0, 80)
      }
      interactive.push(entry)
    }

    return {
      ok: true,
      data: {
        title: String(document.title || '').slice(0, 200),
        url: String(location.href || '').slice(0, 2048),
        origin: String(location.origin || ''),
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
        },
        text,
        truncated,
        interactive,
      },
    }
  }

  function clickElement(args) {
    let target = null
    if (args && typeof args.selector === 'string' && args.selector.trim()) {
      try {
        target = document.querySelector(args.selector.trim())
      } catch (err) {
        return { ok: false, error: `Invalid CSS selector: ${err.message}` }
      }
      if (!target) {
        return { ok: false, error: `No element matched selector "${args.selector.trim()}".` }
      }
    } else if (args && typeof args.x === 'number' && typeof args.y === 'number') {
      target = document.elementFromPoint(args.x, args.y)
      if (!target) {
        return { ok: false, error: `No element found at viewport (${args.x}, ${args.y}).` }
      }
    } else {
      return { ok: false, error: 'chrome_click requires selector or (x, y).' }
    }

    if (isPasswordElement(target)) {
      return { ok: false, error: 'Refused: password inputs are never accessible to Overseeker.' }
    }

    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    }
    if (typeof target.focus === 'function') {
      target.focus()
    }
    if (typeof target.click === 'function') {
      target.click()
    } else {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
    }

    return {
      ok: true,
      data: {
        clicked: true,
        tag: target.tagName ? target.tagName.toLowerCase() : 'unknown',
        selector: buildShortSelector(target),
        text: String(target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        url: String(location.href || '').slice(0, 2048),
      },
    }
  }

  function fillElement(args) {
    const selector = args && typeof args.selector === 'string' ? args.selector.trim() : ''
    const value = args && typeof args.value === 'string' ? args.value : ''
    const clearFirst = !args || args.clearFirst !== false
    if (!selector) {
      return { ok: false, error: 'chrome_fill requires a selector.' }
    }

    let target = null
    try {
      target = document.querySelector(selector)
    } catch (err) {
      return { ok: false, error: `Invalid CSS selector: ${err.message}` }
    }
    if (!target) {
      return { ok: false, error: `No element matched selector "${selector}".` }
    }
    if (isPasswordElement(target)) {
      return { ok: false, error: 'Refused: password inputs are never accessible to Overseeker.' }
    }

    const tag = target.tagName ? target.tagName.toUpperCase() : ''
    const isContentEditable = target.isContentEditable === true
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !isContentEditable) {
      return { ok: false, error: `Element "${selector}" is not a fillable input, textarea, or editable field.` }
    }

    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    }
    if (typeof target.focus === 'function') {
      target.focus()
    }

    if (isContentEditable) {
      const nextText = clearFirst ? value : `${target.textContent || ''}${value}`
      target.textContent = nextText
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (tag === 'SELECT') {
      target.value = value
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      const nextValue = clearFirst ? value : `${target.value || ''}${value}`
      const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) {
        setter.call(target, nextValue)
      } else {
        target.value = nextValue
      }
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.dispatchEvent(new Event('change', { bubbles: true }))
    }

    return {
      ok: true,
      data: {
        filled: true,
        tag: tag.toLowerCase(),
        selector: buildShortSelector(target),
        length: value.length,
      },
    }
  }

  function scrollTab(args) {
    const direction = (args && args.direction) || 'down'
    const amount =
      args && typeof args.amount === 'number' && Number.isFinite(args.amount)
        ? Math.max(50, Math.min(5000, Math.round(args.amount)))
        : 480

    if (args && typeof args.selector === 'string' && args.selector.trim()) {
      let target = null
      try {
        target = document.querySelector(args.selector.trim())
      } catch (err) {
        return { ok: false, error: `Invalid CSS selector: ${err.message}` }
      }
      if (!target) {
        return { ok: false, error: `No element matched selector "${args.selector.trim()}".` }
      }
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    } else {
      let dx = 0
      let dy = 0
      if (direction === 'down') dy = amount
      else if (direction === 'up') dy = -amount
      else if (direction === 'right') dx = amount
      else if (direction === 'left') dx = -amount
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' })
    }

    return {
      ok: true,
      data: {
        scrolled: true,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      },
    }
  }

  globalThis.__overseekerContentBridge = {
    execute(tool, args) {
      switch (tool) {
        case 'chrome_read_tab':
          return readTab(args)
        case 'chrome_click':
          return clickElement(args)
        case 'chrome_fill':
          return fillElement(args)
        case 'chrome_scroll':
          return scrollTab(args)
        default:
          return { ok: false, error: `Unsupported content tool: ${tool}` }
      }
    },
  }
})()
