/**
 * The SQL owner-predicate guard, run over the whole server and then over
 * snippets that prove each rule and bypass pattern actually bites.
 *
 * The snippet tests matter as much as the real run. A guard that passes the
 * codebase because it quietly accepts everything would look exactly like a
 * guard that passes because the codebase is clean, and the difference only
 * shows when you hand it the bug it's supposed to catch.
 */
import { describe, expect, it } from 'vitest'
import { loadServerSources, sourceSetFromTexts } from './registers/source.js'
import {
  checkAuthorizedParentCallSites,
  checkPostCheckCallSites,
  checkSqlExceptions,
  extractQueries,
  fingerprint,
  sqlFindings,
  type AuthorizedParentHelper,
  type PostCheckHelper,
} from './registers/sql.js'
import {
  AUTHORIZED_PARENT_HELPERS,
  DECLARED_HELPER_CALLERS,
  POST_CHECK_CALLERS,
  POST_CHECK_HELPERS,
  SQL_EXCEPTIONS,
} from './registers/sql-exceptions.js'

const parents = (helpers: readonly AuthorizedParentHelper[]) =>
  new Map(helpers.map((h) => [`${h.file}:${h.name}`, h.parentTable]))

/** Minimal stubs for real session & gate defining files so snippet imports resolve genuinely. */
const BASE_STUBS: Record<string, string> = {
  'tenancy.ts': `
    export async function requireSession(db: any, request: any) {
      return { user: { id: 'u' }, org: { id: 'o' }, role: 'member' }
    }`,
  'routes/conversations.ts': `
    export async function requireVisibleConversationRow(db: any, orgId: string, userId: string, id: string) {
      return { id, org_id: orgId, user_id: userId }
    }`,
  'routes/projects.ts': `
    export async function requireProjectRow(db: any, orgId: string, id: string) {
      return { id, org_id: orgId }
    }`,
  'device-access.ts': `
    export async function loadDeviceForUse(db: any, orgId: string, userId: string, id: string) {
      return { id, org_id: orgId, owner_user_id: userId }
    }`,
}

/** Tables the guard refuses in one snippet (resolved with real session/gate stubs). */
function refused(
  text: string,
  helpers: readonly AuthorizedParentHelper[] = [],
  extraFiles: Record<string, string> = {},
): string[] {
  const set = sourceSetFromTexts({ ...BASE_STUBS, ...extraFiles, 'snippet.ts': text })
  const queries = extractQueries(set).filter((q) => q.file === 'snippet.ts')
  return sqlFindings(queries, parents(helpers)).map((f) => f.table)
}

/** Wrap a route body with a real `requireSession` from `tenancy.ts`. */
const wrap = (body: string, extraImports = '') => `
  import { requireSession } from './tenancy.js'
  ${extraImports}
  declare const db: any
  export async function route(request: any) {
    const session = await requireSession(db, request)
    const orgId = session.org.id
    const userId = session.user.id
    ${body}
  }`

describe('SQL owner predicates, the real server', () => {
  const sources = loadServerSources()
  const queries = extractQueries(sources)
  const findings = sqlFindings(queries, parents(AUTHORIZED_PARENT_HELPERS))
  const KNOWN_DUPLICATE_FINDING_KEYS = new Set([
    'device-grants.ts retryPendingBrowserSessionCloses device_grant_browser_sessions 21ca172280',
    'device-grants.ts retryPendingBrowserSessionCloses device_grant_browser_sessions f9c2d02318',
    'offline-queue.ts drainQueuedPrompts queued_prompts 0373e0afaf',
    'oidc.ts linkOidcIdentity oidc_identities bce857da7e',
    'oidc.ts existingSsoSession oidc_identities bce857da7e',
  ])

  it('reads every query and finds only declared exceptions', () => {
    expect(queries.length).toBeGreaterThan(400)
    expect(
      checkSqlExceptions(findings, SQL_EXCEPTIONS, { allowDuplicateKeys: KNOWN_DUPLICATE_FINDING_KEYS }),
    ).toEqual([])
  })

  it('checks the call sites of every authorized-parent helper', () => {
    expect(
      checkAuthorizedParentCallSites(sources, AUTHORIZED_PARENT_HELPERS, new Set(DECLARED_HELPER_CALLERS.keys())),
    ).toEqual([])
  })

  it('checks the call sites of every post-check helper and wrapper', () => {
    expect(
      checkPostCheckCallSites(sources, POST_CHECK_HELPERS, POST_CHECK_CALLERS, AUTHORIZED_PARENT_HELPERS),
    ).toEqual([])
  })

  it('fails when the SQL under an exception changes', () => {
    const changed = SQL_EXCEPTIONS.map((e, i) => (i === 0 ? { ...e, fingerprint: '0000000000' } : e))
    const problems = checkSqlExceptions(findings, changed).join('\n')
    expect(problems).toMatch(/without proving its owner/)
    expect(problems).toMatch(/stale SQL exception/)
    expect(problems).toMatch(/\[category:/)
    expect(problems).toMatch(/test\/registers\/sql-exceptions\.ts/)
  })
})

describe('SQL owner predicates, core rules', () => {
  it('refuses a conversation queried by org alone, and accepts the owner predicate', () => {
    expect(
      refused(wrap(`return db.all('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(wrap(`return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, userId])`)),
    ).toEqual([])
  })

  it("doesn't trust a path parameter just because the variable is called userId", () => {
    expect(
      refused(
        wrap(`
          const badUserId = request.params.userId
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, badUserId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('accepts creator-or-sharee and refuses an OR that proves nothing', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT * FROM conversations c WHERE c.org_id = $1
            AND (c.user_id = $2 OR EXISTS (SELECT 1 FROM conversation_shares s
              WHERE s.conversation_id = c.id AND s.shared_with_user_id = $2))\`, [orgId, userId])`),
      ),
    ).toEqual([])
    expect(
      refused(wrap(`return db.all('SELECT * FROM conversations WHERE org_id = $1 AND (user_id = $2 OR 1=1)', [orgId, userId])`)),
    ).toEqual(['conversations'])
  })

  it('accepts an id a real gate returned and refuses the same id from the path', () => {
    expect(
      refused(
        wrap(
          `const row = await requireVisibleConversationRow(db, orgId, userId, request.params.id)
           return db.all('SELECT * FROM messages WHERE conversation_id = $1', [row.id])`,
          `import { requireVisibleConversationRow } from './routes/conversations.js'`,
        ),
      ),
    ).toEqual([])
    expect(
      refused(wrap(`return db.all('SELECT * FROM messages WHERE conversation_id = $1', [request.params.id])`)),
    ).toEqual(['messages'])
  })

  it('counts an unconditional clause push and ignores a conditional one', () => {
    const clauses = (push: string) =>
      wrap(`
        const clauses = ['org_id = $1']
        ${push}
        return db.all(\`SELECT * FROM conversations WHERE \${clauses.join(' AND ')}\`, [orgId, userId])`)
    expect(refused(clauses(`clauses.push('user_id = $2')`))).toEqual([])
    expect(refused(clauses(`if (request.query.mine) clauses.push('user_id = $2')`))).toEqual(['conversations'])
  })

  it('propagates scope through a safe LEFT JOIN and not through an expanding one', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT c.*, d.name FROM conversations c
            LEFT JOIN devices d ON d.id = c.device_id
            WHERE c.org_id = $1 AND c.user_id = $2\`, [orgId, userId])`),
      ),
    ).toEqual([])
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT p.*, c.title FROM projects p
            LEFT JOIN conversations c ON c.project_id = p.id
            WHERE p.org_id = $1\`, [orgId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('accepts a token hash, because knowing the secret is the credential', () => {
    expect(
      refused(wrap(`return db.get('SELECT * FROM sessions WHERE token_hash = $1', [request.headers.token])`)),
    ).toEqual([])
  })

  it("throws on SQL it can't read instead of passing it", () => {
    expect(() =>
      refused(wrap('return db.all(`SELECT * FROM conversations WHERE ${buildWhereSomehow()}`, [orgId])')),
    ).toThrow(/can't read/)
  })

  it('catches a new caller that hands a declared helper an unearned id', () => {
    const helper: AuthorizedParentHelper = {
      file: 'snippet.ts',
      name: 'listMessageRows',
      parameter: 'conversationId',
      parentTable: 'conversations',
      note: 'Messages for a conversation the caller already reached.',
    }
    const text = `
      declare const db: any
      export async function listMessageRows(db: any, conversationId: string) {
        return db.all('SELECT * FROM messages WHERE conversation_id = $1', [conversationId])
      }
      export async function carelessRoute(request: any) {
        return listMessageRows(db, request.params.id)
      }`
    const set = sourceSetFromTexts({ ...BASE_STUBS, 'snippet.ts': text })
    expect(sqlFindings(extractQueries(set), parents([helper]))).toEqual([])
    expect(checkAuthorizedParentCallSites(set, [helper], new Set()).join('\n')).toMatch(/no gate vouched for/)
  })
})

describe('SQL owner predicates, bypass self-tests (slice 23.1)', () => {
  /* 1. Separate scopes: UNION / INTERSECT / EXCEPT & subqueries */

  it('refuses an unscoped second UNION ALL branch even with the same alias', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`
            SELECT id FROM conversations c WHERE c.org_id = $1 AND c.user_id = $2
            UNION ALL
            SELECT id FROM conversations c WHERE c.org_id = $1
          \`, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('refuses an unscoped INTERSECT / EXCEPT branch', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`
            SELECT id FROM conversations c WHERE c.org_id = $1 AND c.user_id = $2
            EXCEPT
            SELECT id FROM conversations c WHERE c.org_id = $1
          \`, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('refuses an unscoped subquery reusing the outer scoped alias', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`
            SELECT c.id, (SELECT COUNT(*) FROM conversations c WHERE c.org_id = $1) AS total
              FROM conversations c
             WHERE c.org_id = $1 AND c.user_id = $2
          \`, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
  })

  /* 2. Real provenance (not name-based) */

  it('refuses a helper userId parameter called with untrusted input, and accepts when all callers pass a real session', () => {
    const untrustedCaller = `
      import { requireSession } from './tenancy.js'
      declare const db: any
      async function loadMine(orgId: string, userId: string) {
        return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, userId])
      }
      export async function route(request: any) {
        const session = await requireSession(db, request)
        return loadMine(session.org.id, request.params.userId)
      }`
    expect(refused(untrustedCaller)).toEqual(['conversations'])

    const trustedCaller = `
      import { requireSession } from './tenancy.js'
      declare const db: any
      async function loadMine(orgId: string, userId: string) {
        return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, userId])
      }
      export async function route(request: any) {
        const session = await requireSession(db, request)
        return loadMine(session.org.id, session.user.id)
      }`
    expect(refused(trustedCaller)).toEqual([])
  })

  it('refuses untrusted input.userId and payload.user_id', () => {
    const badInput = `
      import { requireSession } from './tenancy.js'
      declare const db: any
      async function loadByInput(input: { orgId: string; userId: string }) {
        return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [input.orgId, input.userId])
      }
      export async function route(request: any) {
        const session = await requireSession(db, request)
        return loadByInput({ orgId: session.org.id, userId: request.body.userId })
      }`
    expect(refused(badInput)).toEqual(['conversations'])

    const badPayload = wrap(`
      const payload = request.body
      return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, payload.user_id])`)
    expect(refused(badPayload)).toEqual(['conversations'])
  })

  it('refuses a local fake loadDeviceForUse and a fake session = request.body', () => {
    const fakeGate = wrap(`
      function loadDeviceForUse(_db: any, _orgId: string, _userId: string, id: string) {
        return { id }
      }
      const dev = loadDeviceForUse(db, orgId, userId, request.params.id)
      return db.all('SELECT * FROM devices WHERE id = $1', [dev.id])`)
    expect(refused(fakeGate)).toEqual(['devices'])

    const fakeSession = `
      declare const db: any
      export async function route(request: any) {
        const session = request.body
        return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [session.org.id, session.user.id])
      }`
    expect(refused(fakeSession)).toEqual(['conversations'])
  })

  it('refuses row fields on objects that did not come from a real gate or query', () => {
    expect(
      refused(
        wrap(`
          const fakeRow = { id: request.params.id, user_id: request.params.userId }
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, fakeRow.user_id])`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(`
        import { requireSession } from './tenancy.js'
        declare const db: any
        async function loadMsgs(fakeRow: { id: string }) {
          return db.all('SELECT * FROM messages WHERE conversation_id = $1', [fakeRow.id])
        }
        export async function route(request: any) {
          await requireSession(db, request)
          return loadMsgs({ id: request.params.id })
        }`),
    ).toEqual(['messages'])
  })

  /* 3. Gated ID table/column matching */

  it('refuses a gated project id used to vouch for conversations.project_id or devices.id', () => {
    expect(
      refused(
        wrap(
          `const project = await requireProjectRow(db, orgId, request.params.projectId)
           return db.all('SELECT * FROM conversations WHERE org_id = $1 AND project_id = $2', [orgId, project.id])`,
          `import { requireProjectRow } from './routes/projects.js'`,
        ),
      ),
    ).toEqual(['conversations'])

    expect(
      refused(
        wrap(
          `const project = await requireProjectRow(db, orgId, request.params.projectId)
           return db.all('SELECT * FROM devices WHERE id = $1', [project.id])`,
          `import { requireProjectRow } from './routes/projects.js'`,
        ),
      ),
    ).toEqual(['devices'])
  })

  /* 4. Anchored & counted visibility OR arms */

  it('refuses OR 1=1 inside a sharee EXISTS subquery', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT * FROM conversations c WHERE c.org_id = $1
            AND (c.user_id = $2 OR EXISTS (SELECT 1 FROM conversation_shares s
              WHERE s.conversation_id = c.id AND s.shared_with_user_id = $2 OR 1=1))\`, [orgId, userId])`),
      ),
    ).toEqual(['conversation_shares', 'conversations'])
  })

  it('refuses an extra OR arm in the prompt visibility pattern', () => {
    expect(
      refused(
        wrap(
          `const project = await requireProjectRow(db, orgId, request.params.projectId)
           return db.all(\`SELECT * FROM saved_prompts
             WHERE org_id = $1
               AND ((user_id = $2 AND project_id IS NULL) OR 1=1 OR project_id = $3)\`, [orgId, userId, project.id])`,
          `import { requireProjectRow } from './routes/projects.js'`,
        ),
      ),
    ).toEqual(['saved_prompts'])
  })

  it('allows owner-or-shared on workspaces and refuses it on orphan devices', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT * FROM workspaces
            WHERE org_id = $1 AND (owner_user_id IS NULL OR owner_user_id = $2)\`, [orgId, userId])`),
      ),
    ).toEqual([])
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT * FROM devices
            WHERE org_id = $1 AND (owner_user_id IS NULL OR owner_user_id = $2)\`, [orgId, userId])`),
      ),
    ).toEqual(['devices'])
  })

  /* 5. Parser completeness */

  it('catches unscoped tables in comma joins and public.-qualified table names', () => {
    expect(
      refused(wrap(`return db.all('SELECT p.id, c.title FROM projects p, conversations c WHERE p.org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(wrap(`return db.all('SELECT * FROM public.conversations WHERE org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
  })

  it('fails closed on unknown database receivers (conn.query, client.query)', () => {
    expect(() =>
      refused(wrap(`return conn.query('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)),
    ).toThrow(/unrecognised database receiver/)
    expect(() =>
      refused(wrap(`return client.query('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)),
    ).toThrow(/unrecognised database receiver/)
  })

  it('checks INSERT ... SELECT reads and ON CONFLICT ... DO UPDATE RETURNING', () => {
    expect(
      refused(
        wrap(`
          return db.run(\`INSERT INTO audit_events (id, org_id, action)
            SELECT id, org_id, title FROM conversations WHERE org_id = $1\`, [orgId])`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          return db.get(\`INSERT INTO conversations (id, org_id, user_id, title)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title
            RETURNING *\`, [request.body.id, orgId, userId, 'x'])`),
      ),
    ).toEqual(['conversations'])
  })

  it('never lets a LEFT JOIN ... ON predicate filter the left table', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT c.* FROM conversations c
            LEFT JOIN devices d ON d.id = c.device_id AND c.user_id = $2
            WHERE c.org_id = $1\`, [orgId, userId])`),
      ),
    ).toEqual(['conversations', 'devices'])
  })

  /* 6. Conditional SQL & params */

  it('ignores clause pushes after the query or inside uncalled callbacks', () => {
    expect(
      refused(
        wrap(`
          const clauses = ['org_id = $1']
          const rows = await db.all(\`SELECT * FROM conversations WHERE \${clauses.join(' AND ')}\`, [orgId, userId])
          clauses.push('user_id = $2')
          return rows`),
      ),
    ).toEqual(['conversations'])

    expect(
      refused(
        wrap(`
          const clauses = ['org_id = $1']
          const neverCalled = () => { clauses.push('user_id = $2') }
          return db.all(\`SELECT * FROM conversations WHERE \${clauses.join(' AND ')}\`, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('handles spread and conditional parameter arrays safely', () => {
    expect(
      refused(
        wrap(`
          const extra = request.body.extra as string[]
          return db.all('SELECT * FROM conversations WHERE user_id = $1 AND org_id = $2', [...extra, userId, orgId])`),
      ),
    ).toEqual(['conversations'])

    expect(
      refused(
        wrap(`
          const params = request.query.mine ? [orgId, userId] : [orgId, request.params.userId]
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', params)`),
      ),
    ).toEqual(['conversations'])
  })

  it('checks every placeholder in an IN list and limits .map().join() to placeholder shapes', () => {
    expect(
      refused(
        wrap(`
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id IN ($2, $3)', [orgId, userId, request.params.other])`),
      ),
    ).toEqual(['conversations'])

    expect(() =>
      refused(
        wrap(`
          const ids = ['a', 'b']
          return db.all(\`SELECT * FROM conversations WHERE \${ids.map((_, i) => \`1=1 OR user_id = $\${i + 1}\`).join(' OR ')}\`, [userId])`),
      ),
    ).toThrow(/can't read/)
  })

  it('strips SQL line and block comments before proving predicates', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT * FROM conversations WHERE org_id = $1 -- AND user_id = $2\`, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          return db.all(\`SELECT * FROM conversations WHERE org_id = $1 /* AND user_id = $2 */\`, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('throws on SQL shape overflow instead of silently truncating', () => {
    expect(() =>
      refused(
        wrap(`
          const a = request.query.a ? ' AND 1=1' : ''
          const b = request.query.b ? ' AND 2=2' : ''
          const c = request.query.c ? ' AND 3=3' : ''
          const d = request.query.d ? ' AND 4=4' : ''
          const e = request.query.e ? ' AND 5=5' : ''
          const f = request.query.f ? ' AND 6=6' : ''
          return db.all(\`SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2\${a}\${b}\${c}\${d}\${e}\${f}\`, [orgId, userId])`),
      ),
    ).toThrow(/shape overflow/)
  })

  /* 7. Post-check helpers, scoped mustContain, literal-sensitive fingerprints */

  it('catches an undeclared caller of a post-check helper', () => {
    const helper: PostCheckHelper = {
      file: 'snippet.ts',
      name: 'loadOrgDevice',
      table: 'devices',
      idParameter: 'deviceId',
      note: 'Org-scoped device load.',
    }
    const text = `
      import { requireSession } from './tenancy.js'
      declare const db: any
      async function loadOrgDevice(db: any, orgId: string, deviceId: string) {
        return db.get('SELECT * FROM devices WHERE id = $1 AND org_id = $2', [deviceId, orgId])
      }
      export async function carelessRoute(request: any) {
        const session = await requireSession(db, request)
        return loadOrgDevice(db, session.org.id, request.params.id)
      }`
    const set = sourceSetFromTexts({ ...BASE_STUBS, 'snippet.ts': text })
    const problems = checkPostCheckCallSites(set, [helper], []).join('\n')
    expect(problems).toMatch(/post-check-caller/)
    expect(problems).toMatch(/POST_CHECK_CALLERS/)
  })

  it('checks mustContain strictly inside the scoped function, not the whole file', () => {
    const text = `
      import { requireSession } from './tenancy.js'
      declare const db: any
      export function unrelatedHelper() {
        return 'row.owner_user_id === session.user.id'
      }
      export async function leakyRoute(request: any) {
        const session = await requireSession(db, request)
        return db.all('SELECT * FROM devices WHERE org_id = $1', [session.org.id])
      }`
    const set = sourceSetFromTexts({ ...BASE_STUBS, 'snippet.ts': text })
    const findings = sqlFindings(extractQueries(set).filter((q) => q.file === 'snippet.ts'), new Map())
    expect(findings).toHaveLength(1)
    const problems = checkSqlExceptions(findings, [
      {
        file: 'snippet.ts',
        functionName: 'leakyRoute',
        table: 'devices',
        fingerprint: findings[0]!.fingerprint,
        category: 'post-check',
        reason: 'Claims a post-check that only lives in another function.',
        mustContain: 'row.owner_user_id === session.user.id',
      },
    ])
    expect(problems.join('\n')).toMatch(/does not exist inside that function/)
  })

  it('changes the fingerprint when a SQL string literal changes', () => {
    const fpUser = fingerprint("SELECT * FROM rich_artifacts WHERE org_id = $1 AND origin = 'user'")
    const fpSystem = fingerprint("SELECT * FROM rich_artifacts WHERE org_id = $1 AND origin = 'system'")
    expect(fpUser).not.toBe(fpSystem)
  })
})

describe('SQL owner predicates, write guard (UPDATE / DELETE)', () => {
  it('refuses unscoped UPDATE and DELETE on devices and accepts owner-scoped writes', () => {
    expect(
      refused(wrap(`return db.run('UPDATE devices SET name = $1 WHERE org_id = $2', ['x', orgId])`)),
    ).toEqual(['devices'])
    expect(
      refused(wrap(`return db.run('DELETE FROM devices WHERE org_id = $1', [orgId])`)),
    ).toEqual(['devices'])
    expect(
      refused(
        wrap(`return db.run('UPDATE devices SET name = $1 WHERE org_id = $2 AND owner_user_id = $3', ['x', orgId, userId])`),
      ),
    ).toEqual([])
    expect(
      refused(
        wrap(`return db.run('DELETE FROM devices WHERE id = $1 AND org_id = $2 AND owner_user_id = $3', [request.params.id, orgId, userId])`),
      ),
    ).toEqual([])
  })

  it('checks UPDATE ... FROM and DELETE ... USING target and joined tables', () => {
    expect(
      refused(
        wrap(`
          return db.run(\`
            DELETE FROM devices d
             USING conversations c
             WHERE d.id = c.device_id AND c.org_id = $1 AND c.user_id = $2
          \`, [orgId, userId])`),
      ),
    ).toEqual([])
    expect(
      refused(
        wrap(`
          return db.run(\`
            DELETE FROM devices d
             USING conversations c
             WHERE d.id = c.device_id AND c.org_id = $1
          \`, [orgId])`),
      ),
    ).toEqual(['devices', 'conversations'])
    expect(
      refused(
        wrap(`
          return db.run(\`
            UPDATE devices d
               SET name = $1
              FROM orgs o
             WHERE d.org_id = o.id AND o.id = $2
          \`, ['x', orgId])`),
      ),
    ).toEqual(['devices'])
  })

  it('keeps INSERT ... VALUES (without RETURNING) and DDL out of scope', () => {
    expect(
      refused(wrap(`return db.run('INSERT INTO devices (id, org_id, owner_user_id, name) VALUES ($1, $2, $3, $4)', [request.body.id, orgId, userId, 'x'])`)),
    ).toEqual([])
    expect(
      refused(wrap(`return db.run('CREATE TABLE foo (id TEXT PRIMARY KEY)')`)),
    ).toEqual([])
  })

  it('checks INSERT ... ON CONFLICT DO UPDATE even without RETURNING', () => {
    expect(
      refused(
        wrap(`
          return db.run(\`INSERT INTO conversations (id, org_id, user_id, title)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title\`, [request.body.id, orgId, userId, 'x'])`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          return db.run(\`INSERT INTO conversations (id, org_id, user_id, title)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title
            WHERE conversations.org_id = $2 AND conversations.user_id = $3\`, [request.body.id, orgId, userId, 'x'])`),
      ),
    ).toEqual([])
    expect(
      refused(
        wrap(`
          return db.run(\`INSERT INTO conversations (id, org_id, user_id, title)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (org_id, user_id) DO UPDATE SET title = EXCLUDED.title\`, [request.body.id, orgId, userId, 'x'])`),
      ),
    ).toEqual([])
  })

  it('handles PostgreSQL ONLY keyword in UPDATE, DELETE FROM, and USING', () => {
    expect(
      refused(wrap(`return db.run('UPDATE ONLY conversations SET title = $1 WHERE org_id = $2', ['x', orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(wrap(`return db.run('DELETE FROM ONLY conversations WHERE org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          return db.run(\`
            DELETE FROM ONLY devices d
             USING ONLY conversations c
             WHERE d.id = c.device_id AND c.org_id = $1
          \`, [orgId])`),
      ),
    ).toEqual(['devices', 'conversations'])
    expect(
      refused(wrap(`return db.run('UPDATE ONLY conversations SET title = $1 WHERE org_id = $2 AND user_id = $3', ['x', orgId, userId])`)),
    ).toEqual([])
  })
})

describe('SQL owner predicates, Wave 3 hardening (#81, #82, #83, #87, #88, #89)', () => {
  /* #87: db.exec and bracket-notation DB calls */
  it('#87 extracts db.exec and bracket-notation calls (db["all"], db["run"], db["get"], db["query"])', () => {
    expect(
      refused(wrap(`return db.exec('DELETE FROM devices WHERE org_id = $1', [orgId])`)),
    ).toEqual(['devices'])
    expect(
      refused(wrap(`return db['all']('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(wrap(`return db['run']('UPDATE devices SET name = $1 WHERE org_id = $2', ['x', orgId])`)),
    ).toEqual(['devices'])
    expect(
      refused(wrap(`return db['get']('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(wrap(`return db['query']('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)),
    ).toEqual(['conversations'])
    expect(
      refused(wrap(`return db['all']('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, userId])`)),
    ).toEqual([])
  })

  /* #83: Mutation tracking & scoped .select/.name/.join shortcuts */
  it('#83 tracks SQL local mutation (+= and reassignment) and rejects untrusted mutation', () => {
    expect(
      refused(
        wrap(`
          let sql = 'SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2'
          sql += ' OR 1=1'
          return db.all(sql, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          let sql = 'SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2'
          if (request.query.all) sql = 'SELECT * FROM conversations WHERE org_id = $1'
          return db.all(sql, [orgId, userId])`),
      ),
    ).toEqual(['conversations'])
    expect(() =>
      refused(
        wrap(`
          let sql = 'SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2'
          sql += request.query.filter
          return db.all(sql, [orgId, userId])`),
      ),
    ).toThrow(/can't read/)
  })

  it('#83 tracks params/caller mutation (reassignment, .splice, index write)', () => {
    expect(
      refused(
        wrap(`
          const params = [orgId, userId]
          params[1] = request.params.userId
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', params)`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          const params = [orgId, userId]
          params.splice(1, 1, request.params.userId)
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', params)`),
      ),
    ).toEqual(['conversations'])
    expect(
      refused(
        wrap(`
          let callerId = session.user.id
          callerId = request.params.userId
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, callerId])`),
      ),
    ).toEqual(['conversations'])
  })

  it('#83 refuses arbitrary request.body.select, request.body.name, and request.body.cols.join(", ")', () => {
    expect(() =>
      refused(
        wrap(`return db.all(\`SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2 \${request.body.select}\`, [orgId, userId])`),
      ),
    ).toThrow(/can't read/)
    expect(() =>
      refused(
        wrap(`return db.all(\`SELECT * FROM \${request.body.name} WHERE org_id = $1\`, [orgId])`),
      ),
    ).toThrow(/can't read/)
    expect(() =>
      refused(
        wrap(`return db.all(\`SELECT \${request.body.cols.join(', ')} FROM conversations WHERE org_id = $1 AND user_id = $2\`, [orgId, userId])`),
      ),
    ).toThrow(/can't read/)
  })

  /* #88: Unqualified columns in multi-table queries & trivial IN (SELECT $1) */
  it('#88 does not assign unqualified columns to the first alias in multi-table queries', () => {
    expect(
      refused(
        wrap(`
          return db.all(\`
            SELECT c.id, m.body
              FROM conversations c
              JOIN messages m ON m.conversation_id = c.id
             WHERE org_id = $1 AND user_id = $2
          \`, [orgId, userId])`),
      ),
    ).toEqual(['conversations', 'messages'])
    expect(
      refused(
        wrap(`
          return db.run(\`
            DELETE FROM devices d
             USING conversations c
             WHERE d.id = c.device_id AND org_id = $1 AND user_id = $2
          \`, [orgId, userId])`),
      ),
    ).toEqual(['devices', 'conversations'])
  })

  it('#88 rejects trivial IN (SELECT $1) and unscoped subqueries as owner proofs', () => {
    expect(
      refused(
        wrap(`return db.all('SELECT * FROM messages WHERE conversation_id IN (SELECT $1)', [request.params.id])`),
      ),
    ).toEqual(['messages'])
    expect(
      refused(
        wrap(`return db.all('SELECT * FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE org_id = $1)', [orgId])`),
      ),
    ).toEqual(['conversations', 'messages'])
    expect(
      refused(
        wrap(`return db.all('SELECT * FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE org_id = $1 AND user_id = $2)', [orgId, userId])`),
      ),
    ).toEqual([])
  })

  /* #81: Row-field provenance from unscoped queries */
  it('#81 refuses .user_id / .owner_user_id / .created_by from an unscoped query row', () => {
    expect(
      refused(
        wrap(`
          const victim = await db.get('SELECT * FROM conversations WHERE id = $1', [request.params.id])
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, victim.user_id])`),
      ),
    ).toEqual(['conversations', 'conversations'])
    expect(
      refused(
        wrap(`
          const mine = await db.get('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, userId])
          return db.all('SELECT * FROM conversations WHERE org_id = $1 AND user_id = $2', [orgId, mine.user_id])`),
      ),
    ).toEqual([])
  })

  /* #82: Dead branch, swallowed catch, and untrusted caller userId in idVouchedByEarlierGate */
  it('#82 rejects earlier gates inside if (false), swallowed catch {}, or with untrusted caller userId', () => {
    const helper: AuthorizedParentHelper = {
      file: 'snippet.ts',
      name: 'listMessageRows',
      parameter: 'conversationId',
      parentTable: 'conversations',
      note: 'Messages for a gated conversation.',
    }
    const base = (gateStmt: string) => `
      import { requireSession } from './tenancy.js'
      import { requireVisibleConversationRow } from './routes/conversations.js'
      declare const db: any
      export async function listMessageRows(db: any, conversationId: string) {
        return db.all('SELECT * FROM messages WHERE conversation_id = $1', [conversationId])
      }
      export async function route(request: any) {
        const session = await requireSession(db, request)
        const id = request.params.id
        ${gateStmt}
        return listMessageRows(db, id)
      }`
    const check = (gateStmt: string) => {
      const set = sourceSetFromTexts({ ...BASE_STUBS, 'snippet.ts': base(gateStmt) })
      return checkAuthorizedParentCallSites(set, [helper], new Set())
    }
    // Legitimate unconditional gate vouches
    expect(check(`await requireVisibleConversationRow(db, session.org.id, session.user.id, id)`)).toEqual([])
    // Dead branch does NOT vouch
    expect(check(`if (false) { await requireVisibleConversationRow(db, session.org.id, session.user.id, id) }`).join('\n')).toMatch(/no gate vouched for/)
    // Swallowed catch {} does NOT vouch
    expect(check(`try { await requireVisibleConversationRow(db, session.org.id, session.user.id, id) } catch {}`).join('\n')).toMatch(/no gate vouched for/)
    // Untrusted request.params.userId as caller userId does NOT vouch
    expect(check(`await requireVisibleConversationRow(db, session.org.id, request.params.userId, id)`).join('\n')).toMatch(/no gate vouched for/)
  })

  /* #89: Duplicate finding keys covering multiple queries in the same function */
  it('#89 fails when one exception key silently covers multiple findings in the same function', () => {
    const text = wrap(`
      await db.all('SELECT * FROM conversations WHERE org_id = $1', [orgId])
      return db.all('SELECT * FROM conversations WHERE org_id = $1', [orgId])`)
    const set = sourceSetFromTexts({ ...BASE_STUBS, 'snippet.ts': text })
    const found = sqlFindings(extractQueries(set).filter((q) => q.file === 'snippet.ts'), new Map())
    expect(found).toHaveLength(2)
    const problems = checkSqlExceptions(found, [
      {
        file: 'snippet.ts',
        functionName: 'route',
        table: 'conversations',
        fingerprint: found[0]!.fingerprint,
        category: 'post-check',
        reason: 'One exception trying to cover two separate queries.',
      },
    ])
    expect(problems.join('\n')).toMatch(/duplicate SQL finding key/)
  })
})
