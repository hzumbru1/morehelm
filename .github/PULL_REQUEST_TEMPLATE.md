## Summary

<!-- Describe what this pull request changes and why. Keep PRs focused and single-purpose. -->

Closes #

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] UI / Design System change
- [ ] Documentation
- [ ] CI / Security / Maintenance

## Testing & Verification

Run the applicable verification commands from the repository root and check each completed box:

- [ ] Failing-first unit or integration test(s) added/updated for each fix or behavior change
- [ ] `npm run typecheck`
- [ ] `npm run build -w apps/web`
- [ ] `node --test tests/*.test.ts` (CSS, file-size ratchet, public hygiene, theme engine, UI primitive contract, and update script guards)
- [ ] `cd apps/server && npx vitest run --configLoader native` (or `npm test -w apps/server`, incl. `lifecycle-hooks`, `safe-spawn-guard`, `rate-limit-coverage`)
- [ ] *(Desktop / Rust changes)* `cd apps/desktop/src-tauri && cargo test`
- [ ] *(Frontend / `apps/web` changes)* `npm run test:ui:layout` (WCAG AA contrast + layout audit across `dark`, `oled`, and `light`)
- [ ] *(Frontend / `apps/web` changes)* `npm run test:smoke:ui` and visual verification across desktop (`1440x900`), tablet (`820x1180`), and mobile (`390x844` & `375x667`)

## Security, Architecture & Design Guardrails

- [ ] No secrets, `.env` files, private keys, personal paths, or real hostnames/IPs are committed or logged in `audit_events` (`gitleaks` clean).
- [ ] New source modules under `apps/server/src`, `apps/web/src`, and `packages/shared/src` are `<= 600` lines, and legacy files remain within their ratchet ceilings.
- [ ] Any new stateful runtime manager/pool is wired into `onClose`, both `beforeRestore` passes, and `offboardLiveMemberWork` (`lifecycle-hooks.test.ts`).
- [ ] Any new `/api/admin/*` mutating route or cache-bypassing read probe (`?fresh=1`/`?refresh=1`/`?force=1`) enforces rate limiting (`rate-limit-coverage.test.ts`).
- [ ] Any new `node:child_process` usage passes `shell: false`, validates arguments strictly, scrubs env, and escalates `SIGKILL` safely (`safe-spawn-guard.test.ts`).
- [ ] *(UI changes)* All new UI composes primitives from `apps/web/src/ui/` following `docs/DESIGN.md`, with zero external font/CDN URLs or raw inline hex/zIndex/borderRadius overrides.
- [ ] Backlog hygiene: PR links its GitHub Issue (`Closes #` / `Refs #`) and updates `docs/ROADMAP.md` if it adds, advances, or completes a roadmap item.
- [ ] Changes are submitted under the repository's Apache License 2.0 (`LICENSE`).
