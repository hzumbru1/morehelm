## Summary

<!-- Describe what this pull request changes and why. -->

Closes #

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] UI / Design System change
- [ ] Documentation
- [ ] CI / Security / Maintenance

## Testing & Verification

Run the applicable verification commands from the repository root and check each completed box:

- [ ] `npm run typecheck`
- [ ] `npm run build -w apps/web`
- [ ] `node --test tests/*.test.ts` (CSS, theme engine, UI primitive contract, and update script guards)
- [ ] `cd apps/server && npx vitest run --configLoader native` (or `npm test -w apps/server`)
- [ ] *(Desktop / Rust changes)* `cd apps/desktop/src-tauri && cargo test`
- [ ] *(Frontend / `apps/web` changes)* `npm run test:ui:layout` (WCAG AA contrast + layout audit across `dark`, `oled`, and `light`)
- [ ] *(Frontend / `apps/web` changes)* `npm run test:smoke:ui` and visual screenshot verification across desktop, tablet, and mobile

## Security & Design Guardrails

- [ ] No secrets, `.env` files, private keys, or credentials are committed or logged in `audit_events`.
- [ ] *(UI changes)* All new UI composes primitives from `apps/web/src/ui/` following `docs/DESIGN.md`, with zero external font/CDN URLs or raw inline hex/zIndex/borderRadius overrides.
- [ ] Changes are submitted under the repository's Apache License 2.0 (`LICENSE`).
