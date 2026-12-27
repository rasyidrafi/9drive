---
name: react-doctor
description: Check 9Drive React changes before finishing a feature, bug fix, or commit, or when asked to run /doctor or review frontend diagnostics.
---

# React Doctor for 9Drive

Run from `frontend/` using the project's native Bun lint configuration.
Run one wrapped check at a time:

```sh
# Working changes relative to HEAD (including after React edits)
../scripts/safe-check.sh bun run doctor:local
# Full frontend source scan for /doctor or a requested audit
../scripts/safe-check.sh bun run doctor
```

For report-only requests, list findings by severity and file without editing.
When asked to fix findings, start with security and correctness, verify behavior
with focused wrapped tests, then repeat the same scan. Do not disable rules or
upload source or reports. AI-specific tests or builds are only needed when the
change affects optional AI behavior. See `docs/linting.md` for the other checks
and `AGENTS.md` for resource budgets and stopping criteria.
