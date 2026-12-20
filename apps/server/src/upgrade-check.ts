/**
 * Upgrade/version checks for Overseeker itself and the components it
 * composes with (OpenChamber, OpenCode, Open Terminal).
 *
 * Checks only — nothing is ever installed or updated here. An instance admin
 * runs a check on demand (`POST /api/admin/system/upgrade-check`, surfaced in
 * Settings → Instance → Effective runtime) and may opt into a scheduled check
 * with `UPGRADE_CHECK_INTERVAL_MS` (see {@link startUpgradeCheckScheduler});
 * the scheduler is **off by default** (`0`), following the audit-retention
 * scheduler pattern in `src/audit.ts` (in-process timer, non-overlapping
 * runs, `unref`d, started only from `src/index.ts`).
 *
 * How each upstream's latest version is determined:
 *
 *   Overseeker — latest GitHub release of `hzumbru1/overseeker`. The
 *     installed version is the running hub's package.json version (see
 *     `src/app-version.ts`); a hub built from source between releases
 *     therefore reports "up to date" until the next release is cut.
 *
 *   OpenChamber — latest GitHub release of `openchamber/openchamber`
 *     (`https://api.github.com/repos/openchamber/openchamber/releases/latest`,
 *     `tag_name` + `html_url` for the changelog/release page). The installed
 *     version is the tag of the effective provisioning image
 *     (Settings → Instance → `OPENCHAMBER_IMAGE` → built-in default); when
 *     that tag is the floating `latest`, up-to-date cannot be determined from
 *     the tag alone and is reported as unknown. The GHCR tags API was not
 *     used: it requires registry token auth, while the GitHub releases API
 *     answers anonymously.
 *   OpenCode — latest GitHub release of `anomalyco/opencode`. The project
 *     moved out of `sst/opencode` (the old name still redirects there, but
 *     the canonical repo is used directly). The installed version is
 *     `opencode --version` on the hub host; OpenCode is usually **not**
 *     installed on the hub (remote runs use the device's own install), which
 *     is reported as "not installed" rather than a failure of the check.
 *     Per-device OpenCode versions are not probed here — that is still a
 *     manual check on the device (`opencode --version`, or the agent-health
 *     probe, which only reports availability).
 *   Open Terminal — latest GitHub release of `open-webui/open-terminal`.
 *     The installed version is the tag of the effective provisioning image
 *     (Settings → Instance → `OPEN_TERMINAL_IMAGE` → built-in default), with
 *     the same floating-`latest` caveat as OpenChamber.
 *
 * GitHub's unauthenticated releases API allows 60 requests/hour per IP; an
 * on-demand check plus a daily scheduled check stays far below that. A
 * rate-limited (403/429) or unreachable lookup is reported per component
 * (`error`) instead of failing the whole check, so one dead upstream never
 * hides the others.
 */
import type { Db } from './db.js'
import { resolveAppVersion } from './app-version.js'
import { createCommandRunner, type CommandRunner } from './openchamber-provisioner.js'
import {
  resolveOpenChamberImageSettings,
  resolveOpenTerminalImageSettings,
} from './settings.js'

/** Components this module can check for a newer version. */
export type UpgradeComponentId = 'overseeker' | 'openchamber' | 'opencode' | 'open-terminal'

/** One component's installed vs latest version, as the runtime panel shows it. */
export interface UpgradeComponentStatus {
  /** Component key (`openchamber` / `opencode` / `open-terminal`). */
  component: UpgradeComponentId
  /** Human label for the panel. */
  label: string
  /**
   * Installed version: an image tag (OpenChamber/Open Terminal), the
   * `opencode --version` number, or `null` when it could not be determined
   * (OpenCode not installed on the hub, for example).
   */
  installed: string | null
  /** Latest release tag from the upstream, or `null` when the lookup failed. */
  latest: string | null
  /**
   * True when installed == latest, false when a newer release exists, `null`
   * when the comparison cannot be made (unknown installed/latest, or a
   * floating `latest` image tag).
   */
  upToDate: boolean | null
  /** Release/changelog page for the latest version, or `null` when unknown. */
  releaseUrl: string | null
  /** Human reason when the lookup failed or the comparison is impossible. */
  error?: string
  /** Extra context that is not a failure (e.g. the floating-tag caveat). */
  note?: string
}

/** Result of one upgrade check, as returned by the API and stored in memory. */
export interface UpgradeCheckResult {
  /** When the check ran (ISO-8601). */
  checkedAt: string
  /** One entry per component, in panel order. */
  components: UpgradeComponentStatus[]
}

/** Environment variable controlling the scheduled check interval, in ms. */
export const UPGRADE_CHECK_INTERVAL_MS_ENV = 'UPGRADE_CHECK_INTERVAL_MS'

/** Default scheduled-check interval: `0` = off (opt-in only). */
export const DEFAULT_UPGRADE_CHECK_INTERVAL_MS = 0

/** Timeout for one GitHub releases lookup. */
export const UPGRADE_CHECK_FETCH_TIMEOUT_MS = 10_000

/** Timeout for `opencode --version` on the hub host. */
export const UPGRADE_CHECK_COMMAND_TIMEOUT_MS = 10_000

/** GitHub repo whose releases carry the latest OpenChamber version. */
export const OPENCHAMBER_GITHUB_REPO = 'openchamber/openchamber'

/**
 * GitHub repo whose releases carry the latest OpenCode version. The project
 * moved from `sst/opencode` to `anomalyco/opencode` (the old name redirects
 * permanently to the new repo).
 */
export const OPENCODE_GITHUB_REPO = 'anomalyco/opencode'

/** GitHub repo whose releases carry the latest Open Terminal version. */
export const OPEN_TERMINAL_GITHUB_REPO = 'open-webui/open-terminal'

/** GitHub repo whose releases carry the latest Overseeker version. */
export const OVERSEEKER_GITHUB_REPO = 'hzumbru1/overseeker'

/** Options for {@link runUpgradeCheck}. Everything is injectable for tests. */
export interface UpgradeCheckOptions {
  /** Fetch used for the GitHub releases lookups (default: global `fetch`). */
  fetchImpl?: typeof fetch
  /** Runner for `opencode --version` (default: 10 s `execFile` runner). */
  runner?: CommandRunner
  /** Environment read for the effective images (default: `process.env`). */
  env?: NodeJS.ProcessEnv
  /**
   * Installed Overseeker version (default: the running hub's package.json
   * version via {@link resolveAppVersion}; tests inject a fixed value).
   */
  appVersion?: string
}

/** Options for {@link startUpgradeCheckScheduler}. */
export interface UpgradeCheckSchedulerOptions extends UpgradeCheckOptions {
  /**
   * Check interval in milliseconds (default: `UPGRADE_CHECK_INTERVAL_MS`,
   * then `0` = off). `<= 0` disables the scheduler (the stop function is
   * still returned, and is a no-op).
   */
  intervalMs?: number
  /** Check function override (tests inject a stub; production uses {@link runUpgradeCheck}). */
  runCheck?: (db: Db) => Promise<UpgradeCheckResult>
  /** Called after every completed check with the result. Default: a console line. */
  onCheck?: (result: UpgradeCheckResult) => void
}

/** Last completed check (in memory only; a restart clears it until the next check). */
let lastUpgradeCheck: UpgradeCheckResult | null = null

/** The last completed upgrade check, or `null` when none has run yet. */
export function getLastUpgradeCheck(): UpgradeCheckResult | null {
  return lastUpgradeCheck
}

/** Record a completed check (called by the route and the scheduler). */
export function setLastUpgradeCheck(result: UpgradeCheckResult | null): void {
  lastUpgradeCheck = result
}

/**
 * Probe all four components once and return the combined result.
 *
 * Each component is probed independently: a failed lookup (network,
 * rate-limit, missing binary) is recorded on that component's `error` and
 * never fails the whole check.
 */
export async function runUpgradeCheck(
  db: Db,
  options: UpgradeCheckOptions = {},
): Promise<UpgradeCheckResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const runner = options.runner ?? createCommandRunner(UPGRADE_CHECK_COMMAND_TIMEOUT_MS)
  const env = options.env ?? process.env

  const [openChamberImage, openTerminalImage] = await Promise.all([
    resolveOpenChamberImageSettings(db, env),
    resolveOpenTerminalImageSettings(db, env),
  ])

  const components: UpgradeComponentStatus[] = []
  components.push(
    await checkOverseekerComponent({ fetchImpl, appVersion: options.appVersion }),
  )
  components.push(
    await checkImageComponent({
      component: 'openchamber',
      label: 'OpenChamber',
      image: openChamberImage.image,
      repo: OPENCHAMBER_GITHUB_REPO,
      fetchImpl,
    }),
  )
  components.push(await checkOpenCodeComponent({ fetchImpl, runner }))
  components.push(
    await checkImageComponent({
      component: 'open-terminal',
      label: 'Open Terminal',
      image: openTerminalImage.image,
      repo: OPEN_TERMINAL_GITHUB_REPO,
      fetchImpl,
    }),
  )

  return { checkedAt: new Date().toISOString(), components }
}

/**
 * Start the scheduled upgrade check (see the module docs).
 *
 * The interval is re-read from the environment only at start; changing
 * `UPGRADE_CHECK_INTERVAL_MS` needs a restart (unlike the audit-retention
 * window, which is a stored setting re-resolved per tick — there is no stored
 * upgrade-check setting). A run never overlaps itself: while a check is in
 * flight the next tick is skipped. The timer is `unref`d, so it alone never
 * keeps the process alive. Returns a stop function (idempotent) for graceful
 * shutdown. Start this only from the production entry point (`src/index.ts`):
 * test apps built with `buildApp` must not start a timer per app instance.
 */
export function startUpgradeCheckScheduler(
  db: Db,
  options: UpgradeCheckSchedulerOptions = {},
): () => void {
  const intervalMs = resolveUpgradeCheckIntervalMs(options)
  if (intervalMs <= 0) return () => undefined

  const runCheck = options.runCheck ?? ((db: Db) => runUpgradeCheck(db, options))
  const onCheck =
    options.onCheck ??
    ((result: UpgradeCheckResult) => {
      const updates = result.components.filter((c) => c.upToDate === false).map((c) => c.component)
      console.info(
        `[upgrade-check] checked ${result.components.length} component(s)` +
          (updates.length > 0 ? `; updates available: ${updates.join(', ')}` : '; all up to date or unknown'),
      )
    })

  let running = false
  let stopped = false
  const timer = setInterval(() => {
    if (stopped || running) return
    running = true
    void (async () => {
      try {
        const result = await runCheck(db)
        setLastUpgradeCheck(result)
        onCheck(result)
      } catch (err) {
        console.error('[upgrade-check] scheduled upgrade check failed:', err)
      } finally {
        running = false
      }
    })()
  }, intervalMs)
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    ;(timer as unknown as { unref: () => void }).unref()
  }

  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/** Resolve the scheduler interval: explicit option, then env, then off (`0`). */
export function resolveUpgradeCheckIntervalMs(
  options: Pick<UpgradeCheckSchedulerOptions, 'intervalMs' | 'env'> = {},
): number {
  if (typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs)) {
    return Math.floor(options.intervalMs)
  }
  const raw = (options.env ?? process.env)[UPGRADE_CHECK_INTERVAL_MS_ENV]?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return DEFAULT_UPGRADE_CHECK_INTERVAL_MS
}

/* ------------------------------------------------------------------------- */
/* Component probes                                                          */
/* ------------------------------------------------------------------------- */

/** Outcome of a latest-release lookup: found, no releases (404), or failed. */
type LatestReleaseLookup =
  | { kind: 'ok'; tag: string; htmlUrl: string }
  | { kind: 'not-found' }
  | { kind: 'error' }

/** Detailed latest-release lookup (the Overseeker check reports 404 apart). */
async function fetchLatestGitHubReleaseDetailed(
  fetchImpl: typeof fetch,
  repo: string,
): Promise<LatestReleaseLookup> {
  let response: Response
  try {
    response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'overseeker-upgrade-check',
      },
      signal: AbortSignal.timeout(UPGRADE_CHECK_FETCH_TIMEOUT_MS),
    })
  } catch {
    return { kind: 'error' }
  }
  if (response.status === 404) return { kind: 'not-found' }
  if (!response.ok) return { kind: 'error' }
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    return { kind: 'error' }
  }
  if (parsed === null || typeof parsed !== 'object') return { kind: 'error' }
  const record = parsed as Record<string, unknown>
  if (typeof record.tag_name !== 'string' || typeof record.html_url !== 'string') {
    return { kind: 'error' }
  }
  return { kind: 'ok', tag: record.tag_name, htmlUrl: record.html_url }
}

/** Latest release of a GitHub repo, or `null` when the lookup failed. */
async function fetchLatestGitHubRelease(
  fetchImpl: typeof fetch,
  repo: string,
): Promise<{ tag: string; htmlUrl: string } | null> {
  let response: Response
  try {
    response = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'overseeker-upgrade-check',
      },
      signal: AbortSignal.timeout(UPGRADE_CHECK_FETCH_TIMEOUT_MS),
    })
  } catch {
    return null
  }
  if (!response.ok) return null
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const record = parsed as Record<string, unknown>
  if (typeof record.tag_name !== 'string' || typeof record.html_url !== 'string') return null
  return { tag: record.tag_name, htmlUrl: record.html_url }
}

/** Check Overseeker itself: latest GitHub release vs the running version. */
async function checkOverseekerComponent(input: {
  fetchImpl: typeof fetch
  appVersion?: string
}): Promise<UpgradeComponentStatus> {
  const installed = input.appVersion?.trim() || resolveAppVersion()
  const lookup = await fetchLatestGitHubReleaseDetailed(input.fetchImpl, OVERSEEKER_GITHUB_REPO)
  if (lookup.kind === 'not-found') {
    return {
      component: 'overseeker',
      label: 'Overseeker',
      installed: installed === 'unknown' ? null : installed,
      latest: null,
      upToDate: null,
      releaseUrl: null,
      note: 'no releases have been published yet, so there is nothing to compare against',
    }
  }
  const latest = lookup.kind === 'ok' ? { tag: lookup.tag, htmlUrl: lookup.htmlUrl } : null
  if (!latest) {
    return {
      component: 'overseeker',
      label: 'Overseeker',
      installed: installed === 'unknown' ? null : installed,
      latest: null,
      upToDate: null,
      releaseUrl: null,
      error:
        'could not reach the GitHub releases API for the latest version (network, rate limit, or the repo moved)',
    }
  }
  if (installed === 'unknown') {
    return {
      component: 'overseeker',
      label: 'Overseeker',
      installed: null,
      latest: latest.tag,
      upToDate: null,
      releaseUrl: latest.htmlUrl,
      note: 'the running version could not be read from package.json, so it cannot be compared with the latest release',
    }
  }
  const compared = compareVersions(installed, latest.tag)
  return {
    component: 'overseeker',
    label: 'Overseeker',
    installed,
    latest: latest.tag,
    upToDate: compared === null ? null : compared >= 0,
    releaseUrl: latest.htmlUrl,
    ...(compared === null
      ? { error: 'the running version could not be compared with the latest release tag' }
      : {}),
  }
}

/** Check one image-based component (OpenChamber / Open Terminal). */
async function checkImageComponent(input: {
  component: 'openchamber' | 'open-terminal'
  label: string
  image: string
  repo: string
  fetchImpl: typeof fetch
}): Promise<UpgradeComponentStatus> {
  const tag = imageTag(input.image)
  const latest = await fetchLatestGitHubRelease(input.fetchImpl, input.repo)
  if (!latest) {
    return {
      component: input.component,
      label: input.label,
      installed: tag ?? input.image,
      latest: null,
      upToDate: null,
      releaseUrl: null,
      error: 'could not reach the GitHub releases API for the latest version (network, rate limit, or the repo moved)',
    }
  }
  if (tag === null || tag === 'latest') {
    return {
      component: input.component,
      label: input.label,
      installed: input.image,
      latest: latest.tag,
      upToDate: null,
      releaseUrl: latest.htmlUrl,
      note: 'the effective image uses the floating "latest" tag, so whether it is up to date cannot be determined from the tag alone — pull the image to get the newest build',
    }
  }
  const compared = compareVersions(tag, latest.tag)
  return {
    component: input.component,
    label: input.label,
    installed: tag,
    latest: latest.tag,
    upToDate: compared === null ? null : compared >= 0,
    releaseUrl: latest.htmlUrl,
    ...(compared === null
      ? { error: 'the installed tag could not be compared with the latest release tag' }
      : {}),
  }
}

/** Check OpenCode: latest release vs `opencode --version` on the hub host. */
async function checkOpenCodeComponent(input: {
  fetchImpl: typeof fetch
  runner: CommandRunner
}): Promise<UpgradeComponentStatus> {
  const latest = await fetchLatestGitHubRelease(input.fetchImpl, OPENCODE_GITHUB_REPO)
  const installed = await installedOpenCodeVersion(input.runner)
  if (!latest) {
    return {
      component: 'opencode',
      label: 'OpenCode',
      installed,
      latest: null,
      upToDate: null,
      releaseUrl: null,
      error: 'could not reach the GitHub releases API for the latest version (network, rate limit, or the repo moved)',
    }
  }
  if (installed === null) {
    return {
      component: 'opencode',
      label: 'OpenCode',
      installed: null,
      latest: latest.tag,
      upToDate: null,
      releaseUrl: latest.htmlUrl,
      note: 'OpenCode is not installed on the hub host — remote runs use the OpenCode installed on each device, which this check does not probe',
    }
  }
  const compared = compareVersions(installed, latest.tag)
  return {
    component: 'opencode',
    label: 'OpenCode',
    installed,
    latest: latest.tag,
    upToDate: compared === null ? null : compared >= 0,
    releaseUrl: latest.htmlUrl,
    ...(compared === null
      ? { error: 'the installed version could not be compared with the latest release tag' }
      : {}),
  }
}

/** `opencode --version` on the hub host, or `null` when it is not installed. */
async function installedOpenCodeVersion(runner: CommandRunner): Promise<string | null> {
  let outcome
  try {
    outcome = await runner('opencode', ['--version'])
  } catch {
    return null
  }
  if (outcome.code !== 0) return null
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(`${outcome.stdout ?? ''} ${outcome.stderr ?? ''}`)
  return match?.[1] ?? null
}

/** Tag of an image reference (`ghcr.io/x/y:1.2.3` → `1.2.3`), or `null`. */
export function imageTag(image: string): string | null {
  const withoutDigest = image.split('@', 1)[0] ?? image
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  if (lastColon <= lastSlash) return null
  const tag = withoutDigest.slice(lastColon + 1).trim()
  return tag.length > 0 ? tag : null
}

/**
 * Compare two version strings numerically (`v` prefix and pre-release suffixes
 * ignored for the comparison, apart from the numeric core). Returns a negative
 * number when `a < b`, `0` when equal, a positive number when `a > b`, or
 * `null` when either side has no numeric core to compare.
 */
export function compareVersions(a: string, b: string): number | null {
  const parse = (value: string): number[] | null => {
    const match = /(\d+(?:\.\d+)*)/.exec(value.trim())
    if (!match) return null
    return match[1]!.split('.').map((part) => Number.parseInt(part, 10))
  }
  const left = parse(a)
  const right = parse(b)
  if (!left || !right) return null
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
