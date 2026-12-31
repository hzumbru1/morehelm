# Pre-Release Adversarial Audit Prompt

Use this prompt verbatim before cutting any `v0.X.0` release (or after a large multi-PR feature wave). It is strictly **read-only**: it investigates a clean checkout against ephemeral temp storage and produces a prioritized remediation report without modifying source files or touching any live hub.

---

## Prompt (Copy & Run Verbatim)

```text
You are performing a strictly READ-ONLY pre-release adversarial security, reliability,
and live-UI audit of MoreHelm at `/path/to/morehelm`.

OPERATING RULES:
- Do NOT edit, commit, push, or modify any tracked files in the repository.
- Do NOT touch any running local hub, live Postgres database, or user config directory
  (never read or write `~/.morehelm` or live `.env` files).
- For any runtime or browser checks, use ONLY an ephemeral temp directory (e.g.
  `/tmp/morehelm-audit-<pid>`), an in-memory / temp PGlite database, and an ephemeral
  loopback port (`127.0.0.1:0` or an unused random port). Tear down all child processes
  and temp directories when done.
- Use `codebase-memory-mcp` (if available) for structural call-graph discovery, route
  enumeration, and cross-module tracing; fall back to direct file reads for config,
  shell scripts, CSS, and exact line verification.
- Keep your report strictly privacy-clean: use only synthetic placeholders
  (`alice@example.com`, `https://hub.example.com`, `100.64.0.1`, `/path/to/morehelm`).
  Never include personal usernames, real hostnames, real tailnet names, or real secrets.

AUDIT SCOPE (inspect every domain systematically):

1. Security, Auth & Tenant Isolation
   - Verify authentication, session cookie attributes (especially per-request `Secure`
     behavior on plain-HTTP loopback/LAN vs HTTPS/tunnel origins), CSRF double-submit
     enforcement, and OIDC/TOTP/fresh-reauth gates.
   - Verify public-exposure MFA/SSO gates cannot be bypassed by partial or org-only
     config rows.
   - Verify multi-tenant SQL queries enforce `org_id` + owner predicates and that
     `apps/server/test/sql-owner-predicates.test.ts` covers all new tables/helpers.
   - Verify SSRF/origin validation rejects loopback, RFC1918, CGNAT, link-local, IMDS,
     RFC 5737 TEST-NET, IPv4-mapped IPv6, and credential-bearing URLs.
   - Audit every `node:child_process` call site for `shell: false`, strict runtime
     argument allowlists (no inline eval / flag-value smuggling / remote package URLs),
     minimal scrubbed child environments, and secret redaction in error/audit output.

2. Concurrency, Lifecycle & Resource Cleanup
   - Check async `start()` / `stop()` / `dispose()` paths for stale-generation races
     (e.g., spawning a child or enabling external ingress after a concurrent `stop()`).
   - Check concurrent spawn/connect paths for duplicate-worker leaks and non-atomic
     capacity checks (`maxUserProcesses` / `maxGlobalProcesses`).
   - Verify every stateful runtime manager/pool/tunnel is torn down cleanly in:
     (a) Fastify `onClose`,
     (b) BOTH drain passes of backup `beforeRestore`, and
     (c) `offboardLiveMemberWork` (manual member removal, recovery hold, and SCIM).
   - Check `SIGTERM` -> `SIGKILL` escalation timers never rely on `!child.killed`.
   - Check rate limiting on all `/api/admin/*` mutations and cache-bypassing probes
     (`?fresh=1`, `?refresh=1`, `?force=1`).

3. Error Recovery & State-Machine Correctness
   - Verify failed config-apply / start routes roll back persisted enabled flags and
     emit secret-free failure audit events.
   - Verify client reconnection / health probes terminate cleanly on HTTP 401/403
     instead of looping indefinitely, and never mount duplicate heartbeat timers.
   - Verify optimistic UI retries handle unpersisted client IDs cleanly and role-gate
     admin-only recovery actions for non-admin members.

4. Parsing, Import & Sandboxing Boundaries
   - Verify JSON/JSONC/config/URL/regex parsers run in strictly linear O(N) time
     (zero nested-quantifier / polynomial ReDoS risk).
   - Verify redacted/placeholder secrets (e.g., `[REDACTED]`) can never be submitted
     and saved as live CLI arguments or credentials.
   - Verify file/path/bundle extraction enforces canonical root containment and rejects
     symlink or traversal escapes.

5. Live Interactive Chrome UI & Responsive/Theme Audit
   - Build `apps/web` and launch headless Chrome against an ephemeral hub instance.
   - Run `npm run test:ui:layout` and `npm run test:smoke:ui` (solo, never concurrently).
   - Interactively exercise key forms, modals, settings search, plugin installer, and
     error paths across desktop (`1440x900`), narrow desktop (`1024x768`), tablet
     (`820x1180`), and mobile (`390x844` and `375x667`), across `dark`, `oled`, and
     `light` themes:
     - Confirm zero horizontal tab/button clipping or off-screen validation alerts.
     - Confirm WCAG AA contrast (>= 4.5:1 normal / >= 3.0:1 large text).
     - Confirm zero uncaught `pageerror` or `console.error` events.

6. Packaging, Hygiene & Release Integrity
   - Run `npm run typecheck`, `node --test tests/*.test.ts` (including
     `public-hygiene.test.ts`, `web-layout-css.test.ts`, and `file-size-budget.test.ts`),
     `apps/server` Vitest (`lifecycle-hooks`, `safe-spawn-guard`, `rate-limit-coverage`,
     `sql-owner-predicates`, `route-manifest`), and `gitleaks`.
   - Verify version parity across manifests, lockfiles, desktop config, and deploy files.

OUTPUT FORMAT:
Return a concise, evidence-backed report ordered by severity (`P0` -> `P1` -> `P2`):
- **Finding ID & Severity** (`P0` critical security/data-loss, `P1` high functional/
  security bug, `P2` UX/hardening/maintainability defect)
- **Exact Location** (`relative/path.ts:line-range`)
- **Root Cause & Concrete Repro / Exploit** (exact input, race interleaving, or UI step)
- **Recommended Fix & Failing-First Test** (specific assertion to add before fixing)
- **Summary Table** of automated checks run and pass/fail counts.
```
