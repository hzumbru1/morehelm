/**
 * Desktop quick entry — the page side of the shell contract
 * (apps/web/src/quick-entry.ts; see docs/desktop-shell.md, "Quick entry").
 *
 * The pure helpers decide which device the picker starts on and build the
 * navigation targets the desktop shell intercepts; a wrong deep link here
 * would open the submitted conversation nowhere, so the shapes are pinned.
 * The module did not exist at the pre-feature baseline, so this file is
 * the regression net for the feature's page-side behaviour.
 */
import { describe, expect, it } from 'vitest'
import {
  QUICK_ENTRY_CLOSE_PATH,
  QUICK_ENTRY_SIGNIN_PATH,
  conversationDeepLink,
  isQuickEntrySearch,
  pickDefaultDeviceId,
} from '../../web/src/quick-entry.js'

describe('isQuickEntrySearch', () => {
  it('detects the shell quick-entry flag', () => {
    expect(isQuickEntrySearch('?quick=1')).toBe(true)
    expect(isQuickEntrySearch('?c=conv-1&quick=1')).toBe(true)
  })

  it('leaves normal app loads alone', () => {
    expect(isQuickEntrySearch('')).toBe(false)
    expect(isQuickEntrySearch('?c=conv-1')).toBe(false)
    expect(isQuickEntrySearch('?quickly=1')).toBe(false)
  })
})

describe('pickDefaultDeviceId', () => {
  const devices = [{ id: 'dev-a' }, { id: 'dev-b' }]

  it('prefers the stored most-recently-used device', () => {
    expect(pickDefaultDeviceId(devices, 'dev-b')).toBe('dev-b')
  })

  it('falls back to the first device when the stored one is gone', () => {
    expect(pickDefaultDeviceId(devices, 'dev-gone')).toBe('dev-a')
    expect(pickDefaultDeviceId(devices, null)).toBe('dev-a')
  })

  it('returns null when there are no devices', () => {
    expect(pickDefaultDeviceId([], 'dev-b')).toBeNull()
    expect(pickDefaultDeviceId([], null)).toBeNull()
  })
})

describe('quick-entry navigation targets', () => {
  it('builds the conversation deep link the main window understands', () => {
    expect(conversationDeepLink('conv-42')).toBe('/?c=conv-42')
    expect(conversationDeepLink('a&b=1')).toBe('/?c=a%26b%3D1')
  })

  it('keeps the two shell sentinels distinct absolute paths', () => {
    expect(QUICK_ENTRY_CLOSE_PATH).not.toBe(QUICK_ENTRY_SIGNIN_PATH)
    expect(QUICK_ENTRY_CLOSE_PATH.startsWith('/')).toBe(true)
    expect(QUICK_ENTRY_SIGNIN_PATH.startsWith('/')).toBe(true)
  })
})
