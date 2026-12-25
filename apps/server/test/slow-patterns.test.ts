/**
 * Text from a request must not be able to hold up the hub. Each of these took
 * time that grew with the square of the length when it used a regex such as
 * /\/+$/: a 1 MB request, which is allowed, would have stopped every other user.
 */
import { describe, expect, it } from 'vitest'
import { extractPromptPlaceholders, sanitizeExcelSheetName, trimChars, trimEndChars } from '@morehelm/shared'
import { normaliseOpenTerminalBaseUrl } from '../src/device/open-terminal.js'
import { localProviderOrigin, normalizeLocalProviderBaseUrl } from '../src/local-providers.js'
import { sanitizeFilename } from '../src/routes/screenshot-handoff.js'

const LONG = 1_000_000

describe('patterns on hostile input', () => {
  it.each<[string, () => unknown]>([
    ['a device address', () => normaliseOpenTerminalBaseUrl(`http://a${'/'.repeat(LONG)}x`)],
    ['a model server address', () => normalizeLocalProviderBaseUrl(`http://a${'/'.repeat(LONG)}x`)],
    ['a model server origin', () => localProviderOrigin(`http://a${'/'.repeat(LONG)}x`)],
    ['a screenshot name', () => sanitizeFilename(`a${'-'.repeat(LONG)}x`)],
    ['a sheet name', () => sanitizeExcelSheetName(`a${"'".repeat(LONG)}x`)],
    ['a prompt', () => extractPromptPlaceholders(`{{0${' '.repeat(LONG)}`)],
    ['a prompt of openings', () => extractPromptPlaceholders('{{0 '.repeat(LONG / 4))],
  ])('%s of 1 MB is handled at once', (_name, run) => {
    const start = performance.now()
    run()
    expect(performance.now() - start).toBeLessThan(1_000)
  })

  it('still gives the same results', () => {
    expect(trimEndChars('http://a//', '/')).toBe('http://a')
    expect(trimEndChars('///', '/')).toBe('')
    expect(trimChars('--a-b--', '-')).toBe('a-b')
    expect(trimChars('----', '-')).toBe('')
    expect(normaliseOpenTerminalBaseUrl(' http://127.0.0.1:18080// ')).toBe('http://127.0.0.1:18080')
    expect(localProviderOrigin('http://127.0.0.1:11434/v1//')).toBe('http://127.0.0.1:11434')
    expect(sanitizeExcelSheetName("''Q1 'plan'''")).toBe("Q1 'plan")
    expect(extractPromptPlaceholders('Hi {{ file path }}, {{}} {{a-b}} {{x}}')).toEqual([
      { name: 'file path', start: 3, end: 18 },
      { name: 'x', start: 33, end: 38 },
    ])
    expect(extractPromptPlaceholders('{{{topic}}}')).toEqual([{ name: 'topic', start: 1, end: 10 }])
  })
})
