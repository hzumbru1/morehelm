// The desktop first-launch page (apps/desktop/src/setup.js) run against a tiny
// fake page and a fake Tauri bridge.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const read = (file: string) => readFileSync(new URL(`../apps/desktop/src/${file}`, import.meta.url), 'utf8')

async function open(status: Record<string, unknown>, replies: Record<string, unknown> = {}) {
  const replaced: string[] = []
  const calls: [string, any][] = []
  const elements = new Map<string, any>()
  for (const [tag, id] of read('setup.html').matchAll(/<[a-z0-9]+\b[^>]*?\bid="([^"]+)"[^>]*>/g)) {
    const classes = new Set((/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ').filter(Boolean))
    const listeners: Record<string, (event?: unknown) => void> = {}
    elements.set(id, {
      value: '', textContent: '', disabled: false, style: {},
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)),
        contains: (c: string) => classes.has(c),
      },
      addEventListener: (type: string, fn: () => void) => (listeners[type] = fn),
      click: () => listeners.click?.(),
      focus() {},
      select() {},
    })
  }
  const invoke = async (cmd: string, args: any) => {
    calls.push([cmd, args])
    if (cmd === 'get_desktop_status') return status
    const reply = replies[cmd]
    if (reply instanceof Error) throw reply.message
    return typeof reply === 'function' ? reply(args) : (reply ?? {})
  }
  vm.runInNewContext(read('setup.js'), {
    window: {
      __TAURI__: { core: { invoke, Channel: class {} } },
      location: { replace: (url: string) => replaced.push(url) },
    },
    document: { getElementById: (id: string) => elements.get(id) ?? null },
    navigator: {},
  })
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  await settle()
  const $ = (id: string) => elements.get(id)
  return {
    $,
    replaced,
    shown: (id: string) => !$(id).classList.contains('hidden'),
    click: async (id: string) => {
      $(id).click()
      await settle()
    },
    called: () => calls.map(([cmd]) => cmd).filter((c) => !['get_desktop_status', 'check_local_agent_status'].includes(c)),
  }
}

const firstLaunch = { hubUrl: null, localSetupSupported: true }

test('a Mac with no hub offers two choices and runs nothing by itself', async () => {
  const page = await open(firstLaunch)
  assert.ok(page.shown('choose-section'))
  assert.ok(!page.shown('connect-form'))
  assert.ok(!page.shown('install-section'))
  await page.click('choose-install')
  assert.ok(page.shown('install-section'))
  assert.deepEqual(page.called(), [])
})

test('other systems, and a configured hub, keep the sign-in form', async () => {
  for (const status of [{ hubUrl: null, localSetupSupported: false }, { hubUrl: 'https://hub.example.com/', localSetupSupported: true }]) {
    const page = await open(status)
    assert.ok(!page.shown('choose-section'))
    assert.ok(page.shown('connect-form'))
  }
})

test('the address is checked before it is saved', async () => {
  const bad = await open(firstLaunch, { check_hub: new Error('No answer.') })
  await bad.click('choose-connect')
  bad.$('hub-url').value = 'https://hub.example.com'
  await bad.click('check-hub')
  assert.deepEqual(bad.called(), ['check_hub'])
  assert.equal(bad.$('error').textContent, 'No answer.')
  assert.ok(bad.shown('use-anyway'))
  assert.ok(!bad.shown('login-section'))

  const good = await open(firstLaunch, { check_hub: 'https://hub.example.com/' })
  await good.click('choose-connect')
  good.$('hub-url').value = 'https://hub.example.com'
  await good.click('check-hub')
  assert.deepEqual(good.called(), ['check_hub', 'set_hub_url'])
  assert.ok(good.shown('login-section'))
})

test('install shows the setup code and opens the hub on the next click', async () => {
  const page = await open(firstLaunch, {
    install_local_hub: { hubUrl: 'http://127.0.0.1:8787/', setupToken: 'abc123' },
  })
  await page.click('choose-install')
  await page.click('install')
  assert.ok(page.shown('done-section'))
  assert.equal(page.$('setup-token').value, 'abc123')
  assert.deepEqual(page.called(), ['install_local_hub'])
  await page.click('open-hub')
  assert.deepEqual(page.called(), ['install_local_hub', 'set_hub_url', 'continue_without_sign_in'])
})

test('a failed install says why and can be tried again', async () => {
  const page = await open(firstLaunch, { install_local_hub: new Error('git is required.') })
  await page.click('choose-install')
  await page.click('install')
  assert.equal(page.$('error').textContent, 'git is required.')
  assert.equal(page.$('install').disabled, false)
  assert.ok(!page.shown('done-section'))
})

test('the phone app asks only for an address, then opens a saved one straight away', async () => {
  const hub = 'https://hub.example.com/'
  const replies = { check_hub: hub, set_hub_url: hub }
  const first = await open({ hubUrl: null, mobile: true }, replies)
  assert.ok(first.shown('connect-form'))
  assert.ok(first.shown('check-hub'))
  assert.ok(!first.shown('login-section'))
  assert.deepEqual(first.called(), [])

  const again = await open({ hubUrl: hub, mobile: true }, replies)
  assert.deepEqual(again.called(), ['check_hub', 'set_hub_url'])
  assert.deepEqual(again.replaced, [hub])

  const down = await open({ hubUrl: hub, mobile: true }, { check_hub: new Error('No answer.') })
  assert.equal(down.$('error').textContent, 'No answer.')
  assert.ok(down.shown('connect-form'))
  assert.deepEqual(down.replaced, [])
})
