/**
 * Regression guards for wiring Chat Artifacts `onAskAgent`, Chat Agent Browser
 * `conversationId` isolation, and Settings -> Subscriptions "Use in chat"
 * (`morehelm:use-subscription`) handoff (#682 #4, #5, #6).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CHAT_SRC = readFileSync(resolve(ROOT, 'apps/web/src/components/Chat.tsx'), 'utf8')
const BROWSER_SRC = readFileSync(resolve(ROOT, 'apps/web/src/components/Browser.tsx'), 'utf8')
const APP_SRC = readFileSync(resolve(ROOT, 'apps/web/src/App.tsx'), 'utf8')
const PROVIDERS_SRC = readFileSync(
  resolve(ROOT, 'apps/web/src/components/ProvidersSettings.tsx'),
  'utf8',
)

test('Chat.tsx passes onAskAgent to ArtifactsPanel so Fix error / visual pin / 3D refine enter the composer', () => {
  const start = CHAT_SRC.indexOf('<ArtifactsPanel')
  assert.ok(start !== -1, 'expected <ArtifactsPanel in Chat.tsx')
  const end = CHAT_SRC.indexOf('/>', start)
  assert.ok(end !== -1, 'expected closing /> for <ArtifactsPanel')
  const jsx = CHAT_SRC.slice(start, end + 2)
  assert.match(jsx, /\bonAskAgent\s*=\s*\{/, 'ArtifactsPanel must receive an onAskAgent prop')
  assert.match(jsx, /setInput\(/, 'onAskAgent must populate the chat composer draft')
})

test('Chat.tsx scopes BrowserPanel key and conversationId per conversation and Browser.tsx resets on conversation switch', () => {
  const start = CHAT_SRC.indexOf('<BrowserPanel')
  assert.ok(start !== -1, 'expected <BrowserPanel in Chat.tsx')
  const end = CHAT_SRC.indexOf('/>', start)
  assert.ok(end !== -1, 'expected closing /> for <BrowserPanel')
  const jsx = CHAT_SRC.slice(start, end + 2)

  assert.match(
    jsx,
    /key=\{\`browser-\$\{conversation\.id\}/,
    'BrowserPanel key must include conversation.id so switching chats resets cleanly',
  )
  assert.match(
    jsx,
    /conversationId=\{conversation\.ephemeral\s*\?\s*undefined\s*:\s*conversation\.id\}/,
    'BrowserPanel must receive conversationId={conversation.ephemeral ? undefined : conversation.id}',
  )

  // Browser.tsx must reset abSession and abFrame when conversationId changes and match sessions by conversationId.
  assert.match(
    BROWSER_SRC,
    /prevConversationIdRef|setAbSession\(null\)[\s\S]*?setAbFrame\(null\)/,
    'Browser.tsx must reset abSession and abFrame when conversationId changes',
  )
  assert.match(
    BROWSER_SRC,
    /\.filter\([\s\S]*conversationId/,
    'Browser.tsx must filter listed Agent Browser sessions by conversationId to prevent cross-chat attachment',
  )
})

test('App.tsx wires morehelm:use-subscription from ProvidersSettings to close Settings and open Chat on { deviceId, harness }', () => {
  assert.match(
    PROVIDERS_SRC,
    /new CustomEvent\(['"]morehelm:use-subscription['"]/,
    'ProvidersSettings must dispatch morehelm:use-subscription',
  )
  assert.match(
    APP_SRC,
    /addEventListener\(['"]morehelm:use-subscription['"]/,
    'App.tsx must register a listener for morehelm:use-subscription',
  )
  assert.match(
    APP_SRC,
    /removeEventListener\(['"]morehelm:use-subscription['"]/,
    'App.tsx must clean up the morehelm:use-subscription listener on unmount',
  )
  assert.match(
    APP_SRC,
    /parseUseSubscriptionDetail/,
    'App.tsx should validate morehelm:use-subscription detail payloads strictly',
  )
})
