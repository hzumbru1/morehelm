# The registers: data owners, routes, and SQL owner predicates

Three mechanical declarations and their test guards hold the server codebase
to its isolation invariants.
They exist because an isolation bug is often not a wrong
check but an absent one — devices queried by org alone, in code that
looked perfectly reasonable — and a test is a cheaper place to catch the
next absent check than an audit months later.

- `apps/server/src/data-owners.ts` declares every table: whose data it
  holds, who may read it, how long rows live, and what offboarding
  does. A test reads the real migrated schema, so a new table that
  doesn't declare itself fails, and the register has to agree with
  backup's transient list, the cold archiver's table list, and the
  tables member cleanup actually touches. A column tripwire also checks
  every identity (`user_id`, `*_user_id`, `created_by`, `*_by`),
  tenancy/device scope (`org_id`, `device_id`), and credential column
  (`*_ciphertext`, `token_hash`, `code_hash`, `password_hash`,
  `code_verifier`, `*_token`, etc.): each matching column must be
  declared as an owner column or explicitly explained in
  `explainedColumns`, and `instance`/`org` entries cannot accept
  scope-breaking columns (so a grants-shaped table holding
  `grantee_user_id` and `device_id` cannot pass as `instance` or `org`
  data).
- `apps/server/test/registers/route-manifest.ts` declares every route's
  principal, object rule, and modifiers. The test builds the real app,
  so Fastify's own list and the static AST reader have to agree with the
  manifest. Handler evidence is control-flow-aware: auth and role gates
  (`requireSession`, `requireAuth`, `requireScimAuth`,
  `requireInstanceAdmin`, `requireFreshReauthentication`, and org-admin
  gates) behind `if (false)`, after an unconditional `return`/`throw`,
  or inside uncalled or conditional helpers do not count. Role checks
  must be real AST calls or terminating guard statements — never
  comments or ignored return values — and every check (`session`,
  `scim-bearer`, `org-admin`, `instance-admin`, `fresh-reauth`, and
  `legal-exempt`) runs in both directions so undeclared gates fail too.
  Static web serving is out of scope on purpose; the test file says why.
- `apps/server/test/registers/sql.ts` judges the reads and writes the
  server issues (`SELECT`, `WITH`, `INSERT ... SELECT`, `UPDATE`,
  `DELETE`, and statements with `RETURNING`) against the data-owners
  register. A sensitive table needs a mechanical owner proof — a
  predicate, a safe join, a recognised visibility shape, a declared
  helper whose call sites get checked — or a fingerprinted exception in
  `sql-exceptions.ts` with a reason a reviewer can argue with. Editing
  the query invalidates its exception, which is the point.

## What these guards don't prove

Read this part before leaning on them: these guards narrow the surface
where an absent check can hide, but they are not a complete proof of
authorization.

- **`INSERT ... VALUES` without `RETURNING` and DDL remain out of
  scope.** The SQL guard checks `SELECT`, `WITH`, `INSERT ... SELECT`,
  `UPDATE`, `DELETE` (including PostgreSQL `USING` clauses), and
  `RETURNING` clauses. Plain `INSERT ... VALUES` (without `RETURNING`
  or `SELECT`) and DDL (`CREATE`, `ALTER`, `DROP`) are not checked.
- **No generated authorization matrix.** The route manifest does not
  generate or execute an authorization matrix. Its `object` field is
  reviewed prose stating whose object a route touches; the guard
  mechanically verifies route completeness, WebSocket kind, principal,
  and admin/reauth/legal modifiers, while object-level authorization
  rests on the SQL owner-predicate guard and the adversarial isolation
  test suites.
- **In-memory state never reaches SQL.** Ephemeral conversations,
  pending screenshots, and live WebSocket relays are guarded by the
  route manifest and adversarial tests rather than the SQL checker.
- **Bounded static reachability.** Route call reachability inspects
  direct calls, Fastify pre-handler hooks (`onRequest`, `preParsing`,
  `preValidation`, `preHandler`), and one helper hop, and allows a
  direct live conditional `requireFreshReauthentication` call in a
  handler (as on `PUT /api/admin/settings`, which requires fresh
  re-authentication only when changing email settings). It does not
  perform full interprocedural data-flow analysis across arbitrary call
  depths.

## When a guard fails you

Don't widen an exception to make it stop. Add the predicate, route the
id through a gate, or declare the new table, column explanation, route,
or helper where the failure message points, with the reason the shape is
safe. If the reader can't understand a query's construction or route
shape, rewrite it in a shape it knows or teach the reader the new one
with a self-test — unreadable SQL or routes don't get a pass, and
neither should a guard change nobody watched fail.
