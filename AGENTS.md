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
