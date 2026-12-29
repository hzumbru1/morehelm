/**
 * SourceControlProvider registry and token resolution (Wave 5A).
 *
 * Reuses existing sealed per-user OAuth connector tokens first
 * (`getFreshOAuthAccessToken`) and falls back to sealed org PATs in
 * `provider_credentials` (`GITHUB_TOKEN` / `GH_TOKEN` / `GITLAB_TOKEN`).
 * Never stores plaintext credentials and routes every live HTTP call through
 * `ssrfSafeFetch`.
 */
import type { Db } from '../db.js'
import { getFreshOAuthAccessToken } from '../oauth-connectors.js'
import { openProviderCredential } from '../providers.js'
import { createGitHubProvider } from './github.js'
import { createGitLabProvider } from './gitlab.js'
import type {
  SourceControlHttpClient,
  SourceControlKind,
  SourceControlProvider,
} from './types.js'

export { createGitHubProvider } from './github.js'
export { createGitLabProvider } from './gitlab.js'
export { parseRemoteRepositoryUrl } from './remote-url.js'
export type {
  BranchPrStatus,
  CiCheckConclusion,
  CiCheckRun,
  CiChecksSummary,
  CreatePullRequestInput,
  PullRequestInfo,
  RemoteRepositoryRef,
  SourceControlHttpClient,
  SourceControlHttpRequest,
  SourceControlHttpResponse,
  SourceControlKind,
  SourceControlProvider,
} from './types.js'

export interface ResolvedSourceControlToken {
  token: string
  source: 'oauth' | 'org-pat'
  authMode: 'bearer' | 'private-token'
}

interface CandidateOAuthAppRow {
  id: string
  slug: string
  name: string
  provider: string
  authorization_url: string
  token_url: string
}

interface CandidatePatRow {
  org_id: string
  provider: string
  env_var: string
  secret_ciphertext: string
}

function hostMatchesOAuthApp(app: CandidateOAuthAppRow, targetHost: string): boolean {
  const normalizedTarget = targetHost.toLowerCase()
  for (const raw of [app.authorization_url, app.token_url]) {
    try {
      const u = new URL(raw)
      if (u.hostname.toLowerCase() === normalizedTarget) return true
    } catch {
      // Ignore unparseable URL
    }
  }
  return false
}

function isAllowedOrgPatHost(
  kind: SourceControlKind,
  host: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const lower = host.toLowerCase()
  if (kind === 'github' && lower === 'github.com') return true
  if (kind === 'gitlab' && lower === 'gitlab.com') return true
  const extra = (env.MOREHELM_SCM_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
  return extra.includes(lower)
}

function oauthAppMatchesKind(
  app: CandidateOAuthAppRow,
  kind: SourceControlKind,
  host?: string,
): boolean {
  // Pin token delivery to the exact host of the OAuth app when a target host is known,
  // so a malicious git remote URL can never exfiltrate a user's OAuth token to another host.
  if (host) {
    if (!hostMatchesOAuthApp(app, host)) return false
  }
  const fields = [app.provider, app.slug, app.name].map((s) => s.toLowerCase())
  if (fields.some((f) => f === kind || f.includes(kind))) return true
  const urls = [app.authorization_url, app.token_url]
  for (const raw of urls) {
    try {
      const u = new URL(raw)
      const uHost = u.hostname.toLowerCase()
      if (host && uHost === host.toLowerCase()) return true
      if (kind === 'github' && (uHost === 'github.com' || uHost.endsWith('.github.com'))) return true
      if (kind === 'gitlab' && (uHost === 'gitlab.com' || uHost.includes('gitlab'))) return true
    } catch {
      // Ignore unparseable URL
    }
  }
  return false
}

/**
 * Resolve a source-control API token for `(orgId, userId, kind)`.
 *
 * Priority:
 *   1. Caller's own connected OAuth connector matching GitHub/GitLab (refreshed automatically)
 *   2. Org's sealed `provider_credentials` entry (`github` / `GITHUB_TOKEN` / `GH_TOKEN`,
 *      or `gitlab` / `GITLAB_TOKEN`)
 */
export async function resolveSourceControlToken(
  db: Db,
  input: {
    orgId: string
    userId: string
    kind: SourceControlKind
    host?: string
    oauthFetchFn?: typeof fetch
  },
): Promise<ResolvedSourceControlToken | null> {
  // 1. User's connected OAuth connector (org + user scoped)
  const oauthApps = await db.all<CandidateOAuthAppRow>(
    `SELECT a.id, a.slug, a.name, a.provider, a.authorization_url, a.token_url
       FROM oauth_connector_apps a
       JOIN oauth_user_connections c ON c.app_id = a.id AND c.org_id = a.org_id
      WHERE c.org_id = $1 AND c.user_id = $2 AND a.enabled = 1
      ORDER BY c.updated_at DESC`,
    [input.orgId, input.userId],
  )
  for (const app of oauthApps) {
    if (!oauthAppMatchesKind(app, input.kind, input.host)) continue
    try {
      const fresh = await getFreshOAuthAccessToken(db, {
        orgId: input.orgId,
        appId: app.id,
        userId: input.userId,
        fetchFn: input.oauthFetchFn,
      })
      if (fresh.accessToken) {
        return { token: fresh.accessToken, source: 'oauth', authMode: 'bearer' }
      }
    } catch {
      // Try next matching connector or fall back to org PAT.
    }
  }

  // 2. Org's sealed PAT in provider_credentials (org scoped, strictly host-pinned
  //    to github.com / gitlab.com or explicit MOREHELM_SCM_ALLOWED_HOSTS so a
  //    member-controlled git remote can never exfiltrate an org PAT to an arbitrary host).
  const targetHost = input.host ?? (input.kind === 'github' ? 'github.com' : 'gitlab.com')
  if (!isAllowedOrgPatHost(input.kind, targetHost)) {
    return null
  }
  const envVars =
    input.kind === 'github'
      ? ['GITHUB_TOKEN', 'GH_TOKEN']
      : ['GITLAB_TOKEN', 'GL_TOKEN']
  const patRow = await db.get<CandidatePatRow>(
    `SELECT org_id, provider, env_var, secret_ciphertext
       FROM provider_credentials
      WHERE org_id = $1
        AND (LOWER(provider) = $2 OR UPPER(env_var) IN ($3, $4))
      ORDER BY updated_at DESC
      LIMIT 1`,
    [input.orgId, input.kind, envVars[0]!, envVars[1]!],
  )
  if (patRow) {
    const token = openProviderCredential(patRow.secret_ciphertext, {
      orgId: patRow.org_id,
      provider: patRow.provider,
      envVar: patRow.env_var,
    })
    if (token) {
      return {
        token,
        source: 'org-pat',
        authMode: input.kind === 'gitlab' ? 'private-token' : 'bearer',
      }
    }
  }

  return null
}

export function createSourceControlProvider(opts: {
  kind: SourceControlKind
  token: string
  authMode?: 'bearer' | 'private-token'
  http?: SourceControlHttpClient
}): SourceControlProvider {
  if (opts.kind === 'gitlab') {
    return createGitLabProvider({
      token: opts.token,
      authMode: opts.authMode,
      http: opts.http,
    })
  }
  return createGitHubProvider({
    token: opts.token,
    http: opts.http,
  })
}
