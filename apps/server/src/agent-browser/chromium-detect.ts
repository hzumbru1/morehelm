/**
 * Zero-download local Chromium / Chrome / Edge / Brave binary discovery.
 *
 * Inspects standard OS install paths (macOS, Windows x64/ARM64, Linux) and
 * `MOREHELM_BROWSER_PATH` without bundling or downloading Playwright binaries.
 */
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export type DetectedBrowserName = 'Chrome' | 'Chromium' | 'Edge' | 'Brave' | 'Custom'

export interface DetectedBrowserBinary {
  executablePath: string
  name: DetectedBrowserName
}

export interface DetectChromiumOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  exists?: (filePath: string) => boolean
}

function defaultExists(filePath: string): boolean {
  try {
    return existsSync(filePath)
  } catch {
    return false
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function joinWin(base: string, ...parts: string[]): string {
  let end = base.length
  while (end > 0 && (base[end - 1] === '/' || base[end - 1] === '\\')) {
    end -= 1
  }
  const cleanBase = base.slice(0, end)
  return [cleanBase, ...parts].join('\\')
}

function inferBrowserNameFromPath(filePath: string): DetectedBrowserName {
  const lower = filePath.toLowerCase()
  if (lower.includes('msedge') || lower.includes('microsoft edge') || lower.includes('microsoft-edge')) {
    return 'Edge'
  }
  if (lower.includes('brave')) return 'Brave'
  if (lower.includes('chromium')) return 'Chromium'
  if (lower.includes('chrome')) return 'Chrome'
  return 'Custom'
}

export function detectChromiumBinary(
  options: DetectChromiumOptions = {},
): DetectedBrowserBinary | null {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? defaultExists

  const explicit = env.MOREHELM_BROWSER_PATH?.trim()
  if (explicit && !hasControlChar(explicit) && exists(explicit)) {
    return {
      executablePath: explicit,
      name: 'Custom',
    }
  }

  const candidates: Array<{ executablePath: string; name: DetectedBrowserName }> = []

  if (platform === 'darwin') {
    const home = env.HOME?.trim()
    const appBases = ['/Applications', ...(home ? [join(home, 'Applications')] : [])]
    for (const base of appBases) {
      candidates.push(
        {
          executablePath: `${base}/Google Chrome.app/Contents/MacOS/Google Chrome`,
          name: 'Chrome',
        },
        {
          executablePath: `${base}/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary`,
          name: 'Chrome',
        },
        {
          executablePath: `${base}/Chromium.app/Contents/MacOS/Chromium`,
          name: 'Chromium',
        },
        {
          executablePath: `${base}/Brave Browser.app/Contents/MacOS/Brave Browser`,
          name: 'Brave',
        },
        {
          executablePath: `${base}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
          name: 'Edge',
        },
      )
    }
  } else if (platform === 'win32') {
    // Support Windows x64, x86, and Windows 11 ARM64 (where Edge and Chrome
    // may live under Program Files, Program Files (x86), or LocalAppData).
    const programFiles = env.ProgramFiles?.trim()
    const programFilesX86 = env['ProgramFiles(x86)']?.trim()
    const programW6432 = env.ProgramW6432?.trim()
    const localAppData = env.LOCALAPPDATA?.trim() ?? env.LocalAppData?.trim()
    const roots = [programFiles, programW6432, programFilesX86, localAppData].filter(
      (v): v is string => Boolean(v && v.length > 0),
    )
    const uniqueRoots = [...new Set(roots)]
    for (const root of uniqueRoots) {
      candidates.push(
        { executablePath: joinWin(root, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'Chrome' },
        { executablePath: joinWin(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'Edge' },
        {
          executablePath: joinWin(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
          name: 'Brave',
        },
        { executablePath: joinWin(root, 'Chromium', 'Application', 'chrome.exe'), name: 'Chromium' },
      )
    }
  } else {
    const fixedPaths: Array<{ executablePath: string; name: DetectedBrowserName }> = [
      { executablePath: '/usr/bin/chromium', name: 'Chromium' },
      { executablePath: '/usr/bin/chromium-browser', name: 'Chromium' },
      { executablePath: '/usr/bin/google-chrome', name: 'Chrome' },
      { executablePath: '/usr/bin/google-chrome-stable', name: 'Chrome' },
      { executablePath: '/usr/bin/brave-browser', name: 'Brave' },
      { executablePath: '/usr/bin/microsoft-edge', name: 'Edge' },
      { executablePath: '/snap/bin/chromium', name: 'Chromium' },
      { executablePath: '/usr/local/bin/chromium', name: 'Chromium' },
      { executablePath: '/usr/local/bin/google-chrome', name: 'Chrome' },
    ]
    candidates.push(...fixedPaths)
    const pathVar = env.PATH ?? ''
    if (pathVar) {
      const bins = [
        'chromium',
        'chromium-browser',
        'google-chrome',
        'google-chrome-stable',
        'brave-browser',
        'microsoft-edge',
      ]
      for (const dir of pathVar.split(delimiter)) {
        const trimmed = dir.trim()
        if (!trimmed) continue
        for (const bin of bins) {
          const full = join(trimmed, bin)
          candidates.push({ executablePath: full, name: inferBrowserNameFromPath(bin) })
        }
      }
    }
  }

  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate.executablePath)) continue
    seen.add(candidate.executablePath)
    if (exists(candidate.executablePath)) {
      return candidate
    }
  }
  return null
}
