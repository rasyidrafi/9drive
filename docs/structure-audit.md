# 9Drive structure and lint audit

> Historical audit: implementation and test descriptions below record the state at the time of the audit, not the current deployment contract. In particular, form upload and earlier provider transfer paths have been superseded by direct S3 transfers. See the [current overview](../README.md) and [recovery operations](storage/media-recovery.md).

Scope: application TypeScript under `backend/src` and `frontend/src`, including
optional AI code. Starting revision: `1e86ffa5`. The initial 674-file
snapshot below is historical, not a baseline that filters or waives future findings. See [linting](linting.md)
for repeatable commands. This is not a penetration test or a live deployment audit.

## Structure

- **Feature ownership:** backend modules are generally organized by capability.
  System administration now has separate update, provider configuration and
  database routes under one authenticated, admin-only router. Google login and
  connection endpoints share a callback implementation, with login-only flow
  checks before token exchange. Google client and synchronization logic, and S3
  pooling and object operations, have separate implementation files behind the
  existing service exports. Rendition job execution, cancellation, publication
  and worker scheduling now have distinct owners. The worker rechecks its lock
  before removing a job, including after a stale source read. Compression
  cancellation retains the execution slot and working directory while its
  encoder reaps the subprocess. Google compression now cancels unused response
  bodies before retries and reconciliation. Multipart upload parsing captures
  metadata synchronously when each file arrives; later fields cannot retroactively
  authorize earlier files. Failed uploads no longer persist raw provider errors.
  Missing Drive file IDs prevent publication. Initialization, status, streaming
  chunks and cancellation now have separate handlers. Drive upload requests
  validate the destination and prevent redirects before sending credentials.
  Account selection honors an empty result after a quota refresh. A shared
  private-response middleware sets cache headers before authentication and
  preserves earlier `Vary` values such as `Origin`.
- **Boundaries:** `app.ts` is the optional backend extension composition point.
  Both build variants passed. The core import and build-output check passed;
  no unresolved imports, cycles, synchronous filesystem calls, bootstrap imports
  from features or raw environment reads outside the configured boundaries were
  reported by the enabled rules. These are static checks, not proof about all
  dynamic imports or side effects. Media and worker configuration is read lazily
  so unrelated processes do not require credentials for features they do not run.
  AI routes, database-backed services and HTTP error boundaries sit at the
  feature root. Nested folders hold domain-specific matching, taxonomy, vector
  and transport logic without deep imports into core. AI worker identity is
  attached only after session verification, not declared on every Express
  request. A missing guard now fails closed. People undo validates persisted
  identifiers and active face sources before applying any changes.
- **Frontend:** settings now loads at the route boundary. Cloud schedule form
  logic and shared worker-registration UI have separate owners. Upload progress,
  thumbnail editing, playback, compression review, People and AI settings now
  separate rendering from state and event handling. Gallery now separates feed
  transitions and virtualized timeline controls. The file browser now composes
  listing, folders, operations, menus and dialogs. Compression settings separates
  owner history and policy from worker and job administration. Document previews
  discard access when file or viewer identity changes. Leaving login or storage
  before a Google authorization URL arrives cancels that pending redirect.
- **Size:** 332 of 369 frontend and 242 of 305 backend source files have at most
  200 physical lines. The combined share (574 of 674) exceeds the guide's 64%
  reference. There are 37 files over 250 physical lines and none over 500.
  The initial lint policy excluded blank lines from its now-removed file and
  function length limits. New modules increase
  the denominator, so the percentage alone does not establish improvement.
  Formatting was applied to 120 new modules after comparing their parsed
  TypeScript, checking file and function limits, and excluding JSX changes
  that altered text nodes. The remaining formatting differences include large
  modules where reflow alone would have exceeded the former line limits.

## Follow-up verification

These results predate the Bun migration. For current commands and tooling, see
[Linting](linting.md).

The staged update passes both services' Biome and ESLint checks, the staged
gate, backend test typechecking, and core and AI builds. Full and changed-file
React Doctor scans reported no findings with hosted scoring and supply-chain
checks disabled. The isolated local run passed 585 backend and 389 frontend
core tests, 226 backend and 84 frontend AI tests, and 93 architecture tests.
Eight backend core tests and one backend AI test were skipped.

Browser sign-in now keeps access tokens in memory and uses an HttpOnly cookie
for refresh. The client checks the stored session ID before displaying private
routes after a reload. Private Office previews run without same-origin access
and offer a separate viewer link. Native PDF previews use a PDF object instead
of a sandboxed frame. Live Office rendering and provider integration were not
tested. Callback adapters retain framework arities; cancellation preserves the
signal's original reason. The original audit results follow for comparison.

## Initial verification and findings

Both Node 24 Alpine checks passed on the **same archive**, using fixtures and
no live accounts. Core: 581 backend and 384 frontend passes, 8 backend skips;
core imports, dependencies and output isolation passed. AI: 226 backend and 83
frontend passes, one backend skip. In total, 1,274 JavaScript/TypeScript tests
passed and 9 were skipped. Python: 47 passed, 9 skipped. Both services passed
AI-inclusive source type checks. The backend test typecheck also checks
mocked and skipped test paths. It caught stale positional arguments in two
compression engine doubles that the runtime tests never called. The archive
exercises the wired form upload, file browser, gallery, quota and settings entry
points. Import reachability from both sets of extension aliases and worker
entry points found no disconnected source candidates; it cannot establish coverage of every branch or dynamic load.

Mocked regressions cover off-provider session locations, redirect refusal,
ignored response cleanup, stale account selection, same-chunk multipart field
ordering and late Google authorization responses. These do not exercise live
provider behavior, destructive operations or a production database.

| Check | Frontend | Backend |
| --- | ---: | ---: |
| Biome lint errors | 0 | 0 |
| Files not in Biome format | 194 | 140 |
| ESLint errors | 5 | 27 |
| ESLint warnings | 23 | 35 |
| Functions above cognitive complexity 15 | 0 | 0 |
| ESLint errors in the staged gate | 4 | 16 |
| ESLint warnings in the staged gate | 13 | 35 |

ESLint reported 9,729 diagnostics initially and 90 on this snapshot. The 32
errors are 22 framework callbacks, six short protocol or coordinate keys,
three promise rejection reasons and one `Window` augmentation. The 58 warnings
are 47 computed property accesses and 11 React Doctor plugin findings. The scan
found no unsafe assignments, calls or returns, floating or misused promises, or
unsafe regexes. Running the staged gate against `1e86ffa5` in an isolated Git
index **failed with 20 errors and 48 warnings**. The 20 blocking findings are
11 callback signatures, six short keys, and three promise rejection reasons.
The gate checks each file’s patch separately, so moved files may have more
changed lines than in a single rename-aware diff. No findings are waived by this audit.

React Doctor 0.9.23, full local code-only scan: 0 errors and 10 warnings, down
from 4 errors and 174 warnings. The file browser now dispatches move shortcuts
through an Effect Event. A rendered regression test verifies that a suspended
render cannot replace the committed callback. Compression comparison tests now
exercise abort, stale previews, media controls and permanent replacement through
the rendered dialog. React Doctor and ESLint overlap; do not add the two totals.
The working-tree scan against `HEAD`, including untracked files, reported 0
errors and 6 warnings. Both scans excluded hosted scoring and supply-chain
checks.

## Initial review priorities

1. **Session and preview safety.** `frontend/src/lib/auth.ts` persists access and
   refresh tokens in web storage. Replacing them requires a coordinated session,
   CSRF, CORS, logout and cross-tab migration, not dropping a storage call.
   Check the iframe warnings against actual PDF and Office viewer requirements
   in an isolated browser. Confirm object URL revocation on replacement, abort and
   unmount before changing preview ownership.
2. **Uploads and file lifecycle.** Keep admission, authorization, provider
   cleanup and publication ordering covered by streaming and failure tests.
   Busboy must capture the fields known at the time of the file event. Keep
   tests for ambiguous completion, late cancellation and redirected requests.
3. **Media pipelines.** Image and video validation now have format-specific
   parsers. GIF and WebP share bounds and cancellation guards. APNG and AVIF
   have separate timing parsers. Preserve decoder fixtures and limits. Review
   computed-property warnings against actual input ownership rather than
   replacing indexing indiscriminately.
4. **Settings and jobs.** Recheck token hiding on page exit and keep bulk
   actions sequential. Trash batches stop on ambiguous acknowledgments;
   compression history records individual failures and continues. Keep
   consent, pending work and cancellation explicit. Cloud
   classification now separates endpoint validation, transport and taxonomy
   parsing; keep provider errors redacted and DNS checks at connection time.
5. **Policy and formatting.** Keep protocol keys and framework callback contracts
   stable. Convert required rationale to concise documentation and delete only
   redundant narration. Review formatting separately from logic changes, then
   rerun both build modes and source-sensitive tests. Do not hide remaining
   findings with disables, baselines or threshold changes.

### Reviewing rule conflicts

- Express uses `next` to continue middleware and the four-argument signature
  to recognize error handlers. Busboy, Node streams and DNS lookups also
  prescribe callback positions. Internal APIs use named options instead.
  A shorter signature in `media/worker.routes.ts` could bypass error handling;
  deferring Busboy's file callback in `uploads/upload-route-form.ts` previously
  allowed later metadata to authorize an earlier file.
- Short wire keys such as Google’s `q` and thumbnail `x`/`y` cannot simply be
  renamed. The `Window` metrics API uses interface declaration merging.
- Indexed access includes bounded media buffer offsets, gallery array positions
  and typed configuration keys. Check the origin and bounds
  of each key before treating it as safe; keep warnings visible.
- Cancellation can propagate an existing non-`Error` reason by identity. Do not
  wrap it just to satisfy the promise-rejection rule in
  `backend/src/modules/media-frames/abortable.ts`.
