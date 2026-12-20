/**
 * Request logging that doesn't collect credentials (#41).
 *
 * Fastify's default request serializer logs the whole URL, query
 * string included. Invite links carried their token there, so the
 * "never logged" comment in invites.ts was simply untrue under the
 * production logger: anyone with a week of hub logs held a live
 * invite at whatever role it was issued for, admin included.
 *
 * Two changes fix that, and neither is enough alone. Invite tokens
 * moved into the URL fragment, which browsers don't send, so no
 * server or proxy sees a new one at all. This serializer covers what
 * a fragment can't: links issued before the move, which stay valid
 * for their seven days, and the credentials that genuinely have to
 * travel in a query string because somebody else's protocol puts
 * them there — the OIDC `code` and `state` coming back from a
 * provider, and the one-time workspace hand-off token.
 *
 * The parameter names stay in the log. Knowing a request carried an
 * invite token is useful when you're debugging; knowing the token is
 * the vulnerability.
 */
import type { FastifyServerOptions } from 'fastify'

/**
 * Query parameters whose values are credentials, lowercased. Matched
 * case-insensitively, because `?Invite=` is the same secret wearing a
 * different hat even if the route wouldn't accept it.
 */
export const SENSITIVE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'invite',
  'recovery',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'code',
  'state',
  'session_state',
  'hand-off',
  'handoff',
  'api_key',
  'apikey',
  'secret',
  'client_secret',
  'password',
  'setuptoken',
  'setup_token',
  'csrf',
  // The name the hub actually uses: WebSocket handshakes can't carry
  // headers, so the double-submit token travels as `?csrfToken=`.
  // `csrf` alone covered a parameter nobody sends.
  'csrftoken',
  'signature',
  // The org artifact deep link used to be `/?artifact=<share token>`
  // (#59) and now carries the token in the fragment like an invite.
  // The query form stays redacted because links issued before the move
  // are live for up to thirty days, and the value is the token, not
  // an id.
  'artifact',
])

export const REDACTED = '[redacted]'

/**
 * The same URL with every sensitive parameter's value replaced.
 *
 * Done by hand rather than through `URL` on purpose. A request target
 * isn't guaranteed to parse — a scanner sending malformed paths is
 * exactly the traffic whose log line you still want — and `URL` would
 * also normalise the rest of the path, so the log would stop showing
 * what was actually asked for. Anything that isn't a `key=value` pair
 * is left as it is, apart from a bare sensitive key, which carries no
 * value to hide.
 */
export function redactSensitiveUrl(url: string): string {
  const redactPairs = (text: string): string =>
    text
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=')
        if (eq === -1) return pair
        const key = pair.slice(0, eq)
        let decoded = key
        try {
          decoded = decodeURIComponent(key.replace(/\+/g, ' '))
        } catch {
          /* a malformed key is compared as written */
        }
        return SENSITIVE_QUERY_PARAMS.has(decoded.trim().toLowerCase())
          ? `${key}=${REDACTED}`
          : pair
      })
      .join('&')

  // A fragment shouldn't reach a server at all, but a client that
  // sends one anyway doesn't get to put a token in the log either.
  const hash = url.indexOf('#')
  const beforeHash = hash === -1 ? url : url.slice(0, hash)
  const fragment = hash === -1 ? null : url.slice(hash + 1)
  const question = beforeHash.indexOf('?')
  const rawPath = question === -1 ? beforeHash : beforeHash.slice(0, question)
  // One credential travels in a path rather than a query: the org
  // artifact share token in /api/artifacts/shared/:token (#59). A
  // signed-in member still needs the token to open the artifact, so
  // a log reader holding it holds the artifact. The route shape
  // stays visible; the token doesn't.
  //
  // Matched segment by segment with each segment decoded, because
  // the router decodes before it matches: `/%61pi/artifacts/shared/…`
  // serves the same route, and a regex over the raw string let the
  // token straight into the log. Encoded slashes count as separators
  // for the same reason. The original spelling is kept for every
  // segment but the token, so the log still shows what was asked for.
  const path = (() => {
    const parts = rawPath.split(/(\/|%2f)/i)
    // Odd indexes are separators, even ones are segments.
    const decoded = parts.map((part, index) => {
      if (index % 2 === 1) return null
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
    for (let i = 0; i + 6 < parts.length; i += 2) {
      if (
        decoded[i] === 'api' &&
        decoded[i + 2] === 'artifacts' &&
        decoded[i + 4] === 'shared' &&
        parts[i + 6] !== ''
      ) {
        parts[i + 6] = REDACTED
      }
    }
    return parts.join('')
  })()
  const query = question === -1 ? null : beforeHash.slice(question + 1)

  return (
    path +
    (query === null ? '' : `?${redactPairs(query)}`) +
    (fragment === null ? '' : `#${redactPairs(fragment)}`)
  )
}

interface LoggableRequest {
  method?: string
  url?: string
  headers?: Record<string, unknown>
  ip?: string
  socket?: { remoteAddress?: string; remotePort?: number }
  raw?: { method?: string; url?: string; socket?: { remoteAddress?: string; remotePort?: number } }
}

/**
 * Fastify's default request shape — method, url, host, remote address
 * and port — with the URL redacted. Headers stay out, exactly as the
 * default leaves them out, so cookies and bearer tokens were never
 * logged and still aren't.
 */
export function serializeRequestForLog(request: LoggableRequest): Record<string, unknown> {
  const socket = request.socket ?? request.raw?.socket
  return {
    method: request.method ?? request.raw?.method,
    url: redactSensitiveUrl(request.url ?? request.raw?.url ?? ''),
    host: request.headers?.host,
    remoteAddress: request.ip ?? socket?.remoteAddress,
    remotePort: socket?.remotePort,
  }
}

/**
 * Logger options for `buildApp`. `false` stays `false`, so tests stay
 * quiet; anything that turns logging on gets the redacting serializer,
 * with no way to ask for the default one back.
 */
export function buildLoggerOptions(
  enabled: boolean,
  stream?: NodeJS.WritableStream,
): FastifyServerOptions['logger'] {
  if (!enabled) return false
  return {
    ...(stream ? { stream } : {}),
    serializers: { req: serializeRequestForLog },
    // Belt and braces for structured fields somebody might log later.
    // The URL is a string, so pino's redaction can't reach inside it —
    // that's the serializer's job above.
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'headers.authorization',
        'headers.cookie',
        'token',
        'password',
        'secret',
        'inviteUrl',
        'recoveryUrl',
      ],
      censor: REDACTED,
    },
  }
}
