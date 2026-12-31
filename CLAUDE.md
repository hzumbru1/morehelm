@AGENTS.md

## Engineering Guardrails Quick Reference
- Follow the **Engineering Quality & Reliability Contract** in `AGENTS.md`: write failing-first tests, keep new source modules `<= 600` lines (`tests/file-size-budget.test.ts`), wire lifecycle/rate-limit/spawn contracts (`lifecycle-hooks`, `safe-spawn-guard`, `rate-limit-coverage`), keep deferred work tracked in GitHub Issues + [`docs/ROADMAP.md`](docs/ROADMAP.md) (`Closes #<number>` on PRs), and run [`docs/RELEASE-AUDIT-PROMPT.md`](docs/RELEASE-AUDIT-PROMPT.md) before cutting releases.

## Attribution
- Never credit Claude, Anthropic, or any AI tool as an author, co-author, or contributor in code, comments, docs, commit messages, or pull requests.
- Before committing, check `git config user.name` and `git config user.email`. Never commit with an AI tool's identity; use the identity of the person you are working for.
- This covers authorship credit only. Mentions of Claude or Anthropic as a product, model, or provider are fine.
