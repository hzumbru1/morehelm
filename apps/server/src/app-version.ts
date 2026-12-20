/**
 * The running app's version, read from `package.json`.
 *
 * Lives in its own module so both the instance-admin system routes
 * (`src/routes/system.ts`, which re-exports it for its existing callers) and
 * the upgrade check (`src/upgrade-check.ts`, which compares the running hub
 * against the latest GitHub release) can use it without an import cycle.
 */
import { readFileSync } from 'node:fs'

const PACKAGE_VERSION_CANDIDATES = ['../../../package.json', '../package.json'] as const

/**
 * App version from package.json, or `unknown` when neither file is readable
 * (e.g. a standalone deployment that did not copy the manifest).
 */
export function resolveAppVersion(): string {
  for (const relative of PACKAGE_VERSION_CANDIDATES) {
    try {
      const parsed = JSON.parse(
        readFileSync(new URL(relative, import.meta.url), 'utf8'),
      ) as { version?: unknown }
      if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
        return parsed.version.trim()
      }
    } catch {
      // Try the next location; a missing manifest must not break the endpoint.
    }
  }
  return 'unknown'
}
