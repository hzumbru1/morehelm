/**
 * Hub-served desktop update feed (Tauri v2 updater) — `GET /updates/*`.
 *
 * The desktop app checks for updates against the hub it is already signed
 * into, so no third-party feed host is needed: the operator publishes a
 * release by dropping the signed bundler artifacts plus a `latest.json`
 * (produced by `scripts/make-update-feed.mjs`) into the directory named by
 * `OVERSEEKER_UPDATES_DIR`, and the hub serves it. With the variable unset
 * the routes answer 404, exactly like a missing release.
 *
 * Tenancy: these routes are deliberately public, like `GET /health` — the
 * feed is the same for every org (one desktop release for the whole hub) and
 * carries no org or user data, so there is nothing to scope. The directory
 * is operator-controlled; only files the operator placed there are served,
 * and only under a safe basename (no traversal, no dotfiles) with an
 * allowlisted artifact extension.
 *
 * Security note: the feed JSON itself is not signed — Tauri's trust anchor
 * is the minisign signature on each artifact, verified against the public
 * key baked into the app (`tauri.conf.json`, `plugins.updater.pubkey`) with
 * `requireSignedVersion`, so a tampered feed can at worst point at an older
 * signed artifact whose version would then fail the signed-version check.
 * That is also why the feed may be served over plain HTTP from a local hub:
 * `dangerousInsecureTransportProtocol` is set in the desktop config. See
 * `docs/desktop-shell.md`.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

export interface UpdateFeedOptions {
  /**
   * Directory holding `latest.json` plus signed artifacts. Overrides
   * `OVERSEEKER_UPDATES_DIR`. `null` disables the feed (same as unset).
   * Tests pass a fixture directory here.
   */
  updatesDir?: string | null
}

const UPDATES_DIR_ENV = 'OVERSEEKER_UPDATES_DIR'

/** The updates directory, or `null` when the feed is not configured. */
export function resolveUpdatesDir(options: UpdateFeedOptions = {}): string | null {
  if (options.updatesDir !== undefined) return options.updatesDir
  const env = process.env[UPDATES_DIR_ENV]?.trim()
  return env ? resolve(env) : null
}

/** Artifact extensions the feed will serve (plus `latest.json` itself). */
const SERVABLE_EXTENSIONS = new Set([
  '.tar.gz', // macOS updater bundle
  '.sig', // minisign signature for any artifact
  '.exe', // Windows NSIS installer (updater artifact)
  '.msi', // Windows MSI installer (updater artifact)
  '.AppImage', // Linux updater artifact
  '.dmg', // macOS disk image (manual download, not an updater artifact)
  '.deb', // Linux package (manual download, not an updater artifact)
])

const CONTENT_TYPES: Record<string, string> = {
  '.tar.gz': 'application/gzip',
  '.sig': 'text/plain; charset=utf-8',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/octet-stream',
  '.AppImage': 'application/octet-stream',
  '.dmg': 'application/x-apple-diskimage',
  '.deb': 'application/vnd.debian.binary',
}

/**
 * The extension key for a file name, matching the longest servable suffix
 * (so `foo.app.tar.gz` is `.tar.gz`, not `.gz`).
 */
export function servableExtension(file: string): string | null {
  for (const ext of SERVABLE_EXTENSIONS) {
    if (file.endsWith(ext)) return ext
  }
  return null
}

/** True when `file` is a safe basename inside `dir` (no traversal, no dotfiles). */
function safePathInDir(dir: string, file: string): string | null {
  if (!file || file !== basename(file) || file.startsWith('.')) return null
  if (file.includes('/') || file.includes('\\')) return null
  const resolved = resolve(join(dir, file))
  if (!resolved.startsWith(dir + sep)) return null
  return resolved
}

function sendFile(reply: FastifyReply, path: string, contentType: string): FastifyReply {
  const size = statSync(path).size
  return reply
    .header('content-type', contentType)
    .header('cache-control', 'no-cache')
    .header('content-length', size)
    .send(createReadStream(path))
}

export function registerUpdateFeedRoutes(
  app: FastifyInstance,
  options: UpdateFeedOptions = {},
): void {
  const dir = resolveUpdatesDir(options)
  if (dir && !existsSync(dir)) {
    app.log.warn(
      { updatesDir: dir },
      'OVERSEEKER_UPDATES_DIR does not exist; the desktop update feed is disabled',
    )
  }

  const notFound = (request: FastifyRequest, reply: FastifyReply) =>
    reply.code(404).send({ error: `not found: ${request.method} ${request.url}` })

  /** The Tauri updater manifest. 404 while no release has been published. */
  app.get('/updates/latest.json', async (request, reply) => {
    if (!dir) return notFound(request, reply)
    const path = join(dir, 'latest.json')
    if (!existsSync(path)) return notFound(request, reply)
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return notFound(request, reply)
    } catch {
      request.log.error({ path }, 'update feed latest.json is not valid JSON')
      return reply.code(500).send({ error: 'update feed is misconfigured' })
    }
    return sendFile(reply, path, 'application/json; charset=utf-8')
  })

  /** One published artifact (or its `.sig`). Only operator-placed files. */
  app.get('/updates/:file', async (request, reply) => {
    const file = (request.params as { file?: string }).file ?? ''
    if (!dir) return notFound(request, reply)
    const ext = servableExtension(file)
    if (ext === null) return notFound(request, reply)
    // `latest.json` is served by the route above, never as a bare artifact.
    if (file === 'latest.json') return notFound(request, reply)
    const path = safePathInDir(dir, file)
    if (path === null || !existsSync(path)) return notFound(request, reply)
    try {
      if (!statSync(path).isFile()) return notFound(request, reply)
    } catch {
      return notFound(request, reply)
    }
    return sendFile(reply, path, CONTENT_TYPES[ext] ?? 'application/octet-stream')
  })
}
