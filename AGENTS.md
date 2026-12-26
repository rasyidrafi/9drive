# Coding rules

- Keep changes focused. Reuse existing modules and controls. Add dependencies only when necessary. Never edit generated files, build output or `node_modules`.
- Put API handlers in `backend/src/modules/<feature>/*.routes.ts` and mount in `app.ts`. Validate with Zod, use shared Prisma, serialize bigints as strings, return stable `{code, message}` errors and forward unexpected errors to `next`.
- Require authentication and check ownership before reads, writes, streams and cache hits. Add `requireAdmin` for `/system`. Revalidate public capabilities, expiry and revocation on every request.
- Never commit secrets or log raw URLs, credentials, media, provider errors or AI results. Preserve token hashing, provider encryption, one-time OAuth handoff and restricted CORS.
- Stream uploads to the provider, never local disk. Preserve reservations, leases and acknowledged offsets. Keep virtual placement independent of provider sync.
- Change Prisma schema and migrations together. Keep one migration history compatible with the previous release; regenerate the client and test against a disposable database.
- Keep [AI optional](docs/core-and-ai.md). Enforce owner, grant, consent and lease checks. AI workers receive bounded previews only. Keep the [protocol](contracts/worker/v1/PROTOCOL.md) and SDK compatible.
- Keep `pages/` for route components and their styles, `modules/` for feature logic and UI, `components/` for shared controls. Follow [Folio](DESIGN.md). Use `@/` imports, shared `apiFetch`/`apiBlob` and centralized auth. Register protected routes under `DriveLayout`. Preserve URL state, permissions, confirmations, recovery and keyboard access.
- Put regression tests in each service’s `tests/` or `tests/ai/`, named by behavior, not project phase. Build and test affected services; use `scripts/verify.sh` in a clean checkout and `e2e/run.sh` for integration. Never target live resources. Report skipped checks.

## Local memory safety

- Test only the behavior affected by the change. From the affected service run `../scripts/safe-check.sh npm test -- tests/<name>.test.<ext>` (backend: `ts`, frontend: `mjs`; AI: `tests/ai/`). Bare `npm test` fails intentionally. Do not use globs, all shards or full suites unless explicitly requested or running CI.

- On this host, T3 agents use `app-t3code-agents.slice`. Wrapped checks run separately in `app-9drive.slice` so the shared agent memory cap does not reduce the check budget. The wrapper sets limits on the validation service.
- Work solo unless explicitly asked otherwise. Run one check at a time. From `frontend` or `backend`, prefix local tests, lint, builds and diagnostics with `../scripts/safe-check.sh` (Linux user systemd + cgroup v2). Example: `../scripts/safe-check.sh node --test --test-concurrency=1 tests/ai/people-header-layout.test.mjs` in the frontend.
- Budget: 2 GiB soft, 3 GiB hard, no swap, two CPUs, 128 tasks, 300 seconds per check. After a timeout or OOM, diagnose the failure and retry with a fix or narrower scope. If controls are missing, report the issue and restore them before running checks. Node heap flags are not a memory cap. Use smaller targeted checks, not parallel suites. The wrapper cannot constrain jobs launched by a separate daemon (e.g. Docker); do not use that as a fallback.
- Never pass DOM nodes to equality assertions. Use `assert.ok(actual === expected)` or compare scalar properties. Check with `../scripts/safe-check.sh npm run lint:dom` in the frontend.

## Architecture

- Start with the feature entry point, its contract, and behavior tests. Keep one change understandable from a few adjacent files. `backend/src/modules/<feature>` owns handlers, validation, policies and services. `frontend/src/modules/<feature>` owns feature state, UI and requests. `contracts/` defines cross-service protocols; `worker/` implements the Python SDK. Do not import another service's implementation.
- Keep routes thin. Separate parsing, permissions, I/O and pure decisions when they change independently. Put shared code in `lib/`, `utils/` or shared UI only once it has independent consumers. No catch-all helper or constants files. Keep bootstrap one-way: inject dependencies; never import `app`, `server` or `main` from a feature. Use type-only imports and dependency-free contracts to break cycles.
- Keep related logic together. ESLint limits ordinary functions to two parameters and cognitive complexity to 15. Use named option objects, descriptive predicates (`is…`, `has…`), PascalCase components/types and feature-local constants with units for limits and timeouts. Preserve framework callback signatures. Never split code mechanically or hide literals behind meaningless constants.
- Use existing string error codes and `HttpError` for safe expected API failures. Narrow unknown exceptions, preserve causes internally, and never send provider diagnostics to clients. Validate inputs and environment values at boundaries; parse booleans explicitly and bound numeric settings. No sync filesystem work or starting timers/network at module import. Start and stop resources explicitly, including abort and cleanup paths.
- Keep optional and heavy features lazy. Prefer explicit feature registration at startup to growing switches. Cache only measured expensive work, with bounds, invalidation and owner/session isolation. Preserve migrations and public contracts; add compatibility tests when formats change. Check for secrets before exporting diagnostics or sharing changes.
- Prefer clear code over narration. Keep only necessary constraints or cycle rationale (`WHY:` or `DESIGN:`), licenses and preservation notices. Put detailed rationale in `docs/`. Never discard a security invariant to silence lint.

## Guardrail workflow

- From each affected service install dev dependencies with `npm ci --include=dev`. Generate Prisma and install `backend/src/modules/ai` dependencies for a full backend lint. Run `npm run lint` (Biome then typed ESLint), `npm run typecheck:tests` in the backend, service tests and builds. Run `npm run doctor -- --scope changed --verbose` in `frontend` after React changes. See [linting](docs/linting.md) for focused checks, hooks and the full audit.
- Check edits early. Inspect fixes and run the same checks again; do not blanket-autofix, skip failure paths, add inline disables, change rule severity or edit the lint policy just to clear findings. If the same file fails three repair attempts, stop and report the specific blocker. Report remaining findings and any unverified behavior, not just successful tests.
