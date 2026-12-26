---
name: react-doctor
description: Check 9Drive React changes before finishing a feature, bug fix, or commit, or when asked to run /doctor or review frontend diagnostics.
---

# React Doctor for 9Drive

Run from the application’s `frontend/` directory. Use the CLI locked in
`package-lock.json`, not a global install. If it is absent, install the dev
dependencies with `npm ci --include=dev`.

```sh
npm run lint
npm run doctor -- --scope changed --base HEAD --include-untracked --verbose --no-score --no-supply-chain
```

For branch review, replace `HEAD` with the PR base or `origin/main`. For an
audit or `/doctor`, use `--scope full` without `--base` or `--include-untracked`.
The local-only flags skip hosted scoring and dependency checks. Do not upload
source, reports or credentials. The CLI covers project checks beyond the
recommended ESLint preset.

For report-only requests, list findings by severity and file and stop. For
fixes, address security and correctness first, check behavior with focused
tests, then repeat the same scan. Do not disable rules or alter thresholds.
Follow the application’s `AGENTS.md` and `docs/linting.md` for builds, the
backend checks, and when to stop and report a blocker.
