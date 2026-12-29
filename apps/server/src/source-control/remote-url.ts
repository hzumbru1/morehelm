/**
 * Safe git remote URL parser for GitHub and GitLab repositories.
 *
 * Accepts SCP-style SSH (`git@example.com:owner/repo.git`), SSH URLs
 * (`ssh://git@gitlab.example.com/group/sub/repo.git`), and HTTPS URLs
 * (`https://github.com/owner/repo.git`). Strips embedded credentials and
 * rejects traversal segments or unsupported URL schemes.
 */
import { trimEndChars } from '@morehelm/shared'
import { BadRequestError } from '../tenancy.js'
import type { RemoteRepositoryRef, SourceControlKind } from './types.js'

const SCP_SSH_RE = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^\s]+)$/
const SAFE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

function detectProviderKind(host: string, hint?: SourceControlKind): SourceControlKind {
  if (hint === 'github' || hint === 'gitlab') return hint
  const lower = host.toLowerCase()
  if (lower === 'github.com' || lower.endsWith('.github.com')) return 'github'
  if (lower === 'gitlab.com' || lower.endsWith('.gitlab.com') || lower.includes('gitlab')) {
    return 'gitlab'
  }
  throw new BadRequestError(
    `could not infer source control provider from host "${lower}"; pass provider="github" or "gitlab"`,
  )
}

function buildApiBaseUrl(kind: SourceControlKind, host: string, port?: string): string {
  const hostPort = port ? `${host}:${port}` : host
  if (kind === 'github') {
    if (host === 'github.com' && !port) return 'https://api.github.com'
    return `https://${hostPort}/api/v3`
  }
  return `https://${hostPort}/api/v4`
}

function cleanRepoSegments(rawPath: string): string[] {
  let start = 0
  while (start < rawPath.length && rawPath[start] === '/') start += 1
  const trimmedPath = trimEndChars(rawPath.slice(start), '/')
  const withoutGit = trimmedPath.endsWith('.git')
    ? trimmedPath.slice(0, -4)
    : trimmedPath
  const rawSegments = withoutGit.split('/').filter((s) => s.length > 0)
  if (rawSegments.length < 2) {
    throw new BadRequestError('git remote URL must include an owner/group and repository name')
  }
  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..' || !SAFE_SEGMENT_RE.test(seg)) {
      throw new BadRequestError('git remote URL contains an invalid path segment')
    }
  }
  return rawSegments
}

export function parseRemoteRepositoryUrl(
  rawUrl: string,
  providerHint?: SourceControlKind,
): RemoteRepositoryRef {
  const trimmed = rawUrl.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new BadRequestError('invalid git remote URL')
  }

  let host = ''
  let port = ''
  let rawPath = ''

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new BadRequestError('invalid git remote URL')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
      throw new BadRequestError(`unsupported git remote scheme "${parsed.protocol}"`)
    }
    host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    port = parsed.port && parsed.protocol !== 'ssh:' ? parsed.port : ''
    // Intentionally discard parsed.username / parsed.password so secrets never propagate.
    rawPath = parsed.pathname
  } else {
    const scp = SCP_SSH_RE.exec(trimmed)
    if (!scp) {
      throw new BadRequestError('unrecognized git remote URL format')
    }
    host = scp[1]!.toLowerCase()
    rawPath = scp[2]!
  }

  if (!host || (!SAFE_HOST_RE.test(host) && !IPV4_LITERAL_RE.test(host))) {
    throw new BadRequestError('invalid git remote host')
  }

  const segments = cleanRepoSegments(rawPath)
  const kind = detectProviderKind(host, providerHint)
  if (kind === 'github' && segments.length !== 2) {
    throw new BadRequestError('GitHub remote URL must have exact owner/repo path')
  }
  const name = segments[segments.length - 1]!
  const owner = segments.slice(0, -1).join('/')
  const fullPath = `${owner}/${name}`

  return {
    kind,
    host,
    apiBaseUrl: buildApiBaseUrl(kind, host, port || undefined),
    owner,
    name,
    fullPath,
  }
}
