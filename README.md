# 9Drive

Self-hosted file manager with S3-compatible storage and Google Drive account integration. MySQL tracks accounts, quotas, virtual folders, shares and jobs. Direct file transfer requires a compatible S3 provider; unsupported providers do not fall back to the API.

[Demo](docs/media/9drive-trailer.mp4) · [Screenshots](docs/screenshots) · [Apache 2.0](LICENSE)

## Quick start

From the application checkout, with Docker Compose:

```sh
cp .env.docker.example .env
# Replace both MySQL passwords, JWT_ACCESS_SECRET and TOKEN_ENCRYPTION_KEY.
# For first-time setup only, use pending-enrollment for both required worker IDs.
docker compose up -d --build mysql backend frontend
```

Use independent random secrets. Back up the encryption key with the database: losing it makes stored provider credentials unreadable. Open <http://localhost:5173> and create the first account (admin) before exposing the site. Set `ALLOW_REGISTRATION=false` to block additional sign-ups.

Register [external workers](workers/README.md) from the owner account. Replace `TRUSTED_COMPRESSION_WORKER_ID` and `TRANSFER_REMOTE_WORKER_ID` with the approved compression and processing IDs. For the [loopback coordinator](docs/storage/transfers.md), provision `server.crt` and `server.key` under `TRANSFER_TLS_DIRECTORY` on Linux. Start the complete control stack with `docker compose up -d --build`. Start the matching worker services on a separate trusted host and check heartbeats and routes before accepting files.

The Compose control stack sets per-service CPU, memory and PID ceilings. Budget host headroom in addition to these limits. When sizing MySQL, keep `MYSQL_BUFFER_POOL_BYTES` below `MYSQL_MEMORY_LIMIT` and leave spare connections under `MYSQL_MAX_CONNECTIONS` for migrations, administration and health checks. `MYSQL_API_CONNECTIONS` and `MYSQL_WORKER_CONNECTIONS` cap each Prisma process's pool, not the total across replicas.

- **Storage:** Add an HTTPS S3 account in Settings with multipart upload, checksums and browser CORS support. Originals and general media bytes move directly between S3 and the browser or trusted workers. The default-off [verified thumbnail replica](docs/storage/thumbnail-replicas.md) is a narrow finished-WebP exception. Virtual moves do not reorganize provider folders. Test transfers and quota reporting before importing a library.
- **Google Drive account integration:** Enable the Drive API and configure a web OAuth client. Google Drive does not provide the required direct S3 transfer contract; uploads and downloads through the direct data plane are unsupported. Register `http://localhost:4000/connected-accounts/google/callback` or the exact public API equivalent. Save credentials in Settings or run `docker compose exec backend bun run seed:google-config` after configuring the Google variables. The app uses the encrypted database copy.
- **HTTPS:** Keep services on loopback behind a reverse proxy. Set `FRONTEND_URL`, `VITE_API_URL` and the Google redirect URI to match public routes. Rebuild after changing Vite variables. Do not log credentials or query strings.
- **Upgrades:** Back up MySQL, provider data and secrets. Backend startup applies migrations; investigate drift rather than resetting. Check `/health` (process), `/ready` (database) and admin-only `/system/health`. For legacy public Google permissions, inspect `docker compose exec backend bun run drive:revoke-public -- --dry-run` before removing access. Without `--dry-run`, the command revokes non-reader public permissions. `--all` includes reader links; preview that scope with `--dry-run --all` first.

### Browser sessions

Set `FRONTEND_URL` to the exact browser origin (scheme, host and port). Use
HTTPS in production and serve the API on the same site, preferably under
`/api`. Browser sign-in and refresh check the origin and use a host-only,
HttpOnly, SameSite=Strict refresh cookie. HTTPS uses a Secure `__Host-` cookie.
An access token lives only in memory; reloading verifies the session ID with
the cookie before opening private routes. Existing browser users must sign in
once after upgrading from local-storage tokens. Nonbrowser clients can still
use the original JSON refresh-token API.

## Development

Use Bun 1.5.0, MySQL 8 and recent FFmpeg/ffprobe with development headers, a C compiler and pkg-config. Run `bash setup.sh` or `./setup.ps1`, configure `backend/.env` and `frontend/.env`, then run `bun run prisma:migrate` in `backend/`. The setup scripts install dependencies with `bun install --frozen-lockfile`; use the same command from each service directory for manual installs. Start `bun run dev` in each service. Bun runs the backend TypeScript directly from `backend/src/`; it does not need emitted JavaScript. Build the native helper only for a separate trusted media worker host:

```sh
(cd backend && sh native/build.sh "$PWD/node_modules/.bin/9drive-video")
```

From the affected service, run `../scripts/safe-check.sh bun run lint` and `../scripts/safe-check.sh bun run typecheck`. For a focused test, run `../scripts/safe-check.sh bun run test -- tests/<name>.test.ts` in the backend or use the `.test.mjs` path in the frontend.

`scripts/verify.sh` reinstalls packages, verifies both services and builds the frontend. `e2e/run.sh` uses disposable Docker services. Append `ai` to either command for optional modules (Python 3.10+). See [coding rules](AGENTS.md), [UI conventions](DESIGN.md) and [media diagnostics](docs/media-metrics.md).

## Upload API

API keys with `files:upload` use the direct resumable S3 protocol. The API accepts metadata and coordinates multipart uploads; it does not accept file bodies. The older multipart form upload is not available.

1. Compute the full-file SHA-256. Call `POST /api/v1/uploads/resumable/init` with the file name, MIME type, size, digest and optional folder, target account and `allowDuplicate` choice. Pass a lowercase UUID `requestId` and reuse it with the same inputs when retrying an uncertain init. A replay returns the original session ID, part size and acknowledged offset. `UPLOAD_SESSION_BUSY` can be retried; `UPLOAD_REQUEST_CONFLICT` cannot.
2. For each aligned part, compute its SHA-256 and call `POST /api/v1/uploads/resumable/part/:id` with `{offset, bytes, sha256}`. Upload those exact bytes directly to the returned short-lived HTTPS S3 URL with its required headers; never forward the API key to S3.
3. Call `POST /api/v1/uploads/resumable/ack/:id` with the same part metadata. The API verifies S3's acknowledgement and advances the offset. The final acknowledgement completes the multipart upload. Use `GET /api/v1/uploads/resumable/status/:id` to resume from the acknowledged offset, or `DELETE /api/v1/uploads/resumable/:id` to cancel. If init did not return a session ID, use `DELETE /api/v1/uploads/resumable/request/:requestId`. A missing record is not confirmation of cancellation. For 48 hours, replays of a canceled keyed session return `410`; use a new key for a new logical upload.

A trusted external verification worker reads the completed object directly from S3 and reports the digest and metadata. The backend compares those results without reading the object. Duplicate admission can return `DUPLICATE_FILE` or `UPLOAD_IN_PROGRESS`; pending matches are shown for review, never automatically skipped. The authenticated duplicate lookup compares SHA-256 values against the owner’s active files across folders and accounts. Compression retains the verified original hash separately from the verified output hash. Presigned URLs are short-lived credentials: do not log, persist or share them. If a URL expires, request a new one after the API rechecks authorization. A provider without the required signed operations is unsupported; there is no byte relay fallback.

## File listing

`GET /files?limit=100&sort=newest` returns `{ files, total, nextCursor }`. Use a limit of 1–200 and `newest`, `oldest` or `name`. Pass `nextCursor` as `cursor` with the same filters and sort until it is null. Restart from the first page on `INVALID_CURSOR`. Omitting both `limit` and `cursor` retains the unpaged response.

- `starred=1` restricts results to favorites. `fileId` looks up a single file within the current filters. `idsOnly=1` returns `{ ids }` across all matching pages for explicit bulk selection. `folderCounts=1` adds active file counts by folder on the first root page.
- `startDate` is inclusive and `endDate` exclusive. The UI converts local calendar days to ISO timestamps, ending at midnight after the last selected day.
- Google sync respects explicit virtual moves, including moves to root. A file sent to Trash stays hidden from enabled shares until restored. Only deletions recorded by sync as provider absences can reactivate automatically on rediscovery. Existing Google placements and deletions are preserved on migration.

## Workers

Thumbnails and compression run independently of [optional AI](docs/core-and-ai.md). Only enroll trusted workers: media and compression leases grant access to originals. AI workers receive bounded previews. See [SDK setup](worker/README.md) and the [worker contract](contracts/worker/v2/PROTOCOL.md).

Face analysis and image embeddings use exact model profiles. Choose a default per task for new uploads without replacing earlier results. See the [profile catalog](contracts/ai/profiles.json), [optional similarity index](docs/vector-index.md) and [private People groups](docs/people.md). AI uses schema 4 on worker transport v2. Build the inference images from this repository root with `docker build -f worker/Dockerfile .` or `docker build -f worker/Dockerfile.real .` for the real-model image.

### Worker platform and off-host execution

Start with [installation and container targets](workers/README.md), [v2 transport](contracts/worker/v2/PROTOCOL.md), the [Python SDK](sdk/python/README.md) or [TypeScript SDK](sdk/typescript/README.md). **Workers → All** lists the owner’s workers, recent activity, measurements, failures and processing settings. Use the family tabs for thumbnail, compression and inference grants. Worker transport uses strict v2 only.

The six additional tasks are `image.rendition`, `video.rendition`, `video.frame`, `ai.preview`, `people.thumbnail` and `people.grouping`. The last three are hidden when AI is off. Routing defaults to external-only; an owner can select a specific eligible external worker. Register trusted workers and grant only their required tasks. Rendition, manual-frame and preview processing workers may receive direct, lease-scoped access to originals; inference workers receive bounded previews. People crop workers receive bounded preview artifacts and grouping workers receive metadata evidence. Inference credentials cannot claim processing jobs.

The API and coordinators authenticate and schedule work, sign short-lived HTTPS S3 operations, verify provider metadata and worker receipts, and recheck source, consent and leases before publication. They do not decode or render media, stage originals or proxy general media bytes. Workers read and write S3 directly. The default-off [thumbnail replica](docs/storage/thumbnail-replicas.md) permits verified finished WebP copies and authorized local delivery. Missing worker capacity delays work; signing, authorization or unsupported provider failures do not trigger local rendering or relay. ZIP archives are also assembled by a trusted worker and delivered from S3.

Use [host admission budgets](docs/worker-budgets.md) alongside container resource limits. For vector synchronization, use `compose.indexing.yml` with `compose.ai-qdrant.yml`; see [vector synchronization](docs/vector-index.md). Queue history is operational metadata, not proof of publication. Worker progress and ETA appear only when reported.

### File compression workers

See [v2 discovery and transport](contracts/worker/v2/PROTOCOL.md). Compression workers can run 1–4 independent jobs (`COMPRESSION_CONCURRENCY`, default 1); size CPU, memory and private scratch for each slot. Image and video routing are independent and external-only, with an optional specific-worker route.

A trusted, explicitly allowed compression worker reads the source and uploads its output directly to S3. It verifies the source and result and submits a lease-bound proof; the API checks that proof, object metadata, current authorization and source generation before publication. An encode alone is not proof. Failed or rejected jobs keep the original. Verified replacement publishes the output before retiring the original.

Automatic compression is opt-in. Jobs set to keep a copy and jobs that recover damaged media preserve the original and publish a separate verified copy. An ordinary healthy result in review mode still requires the owner’s explicit decision to replace the active version. Presets and encoder availability are local to each worker. Store worker credentials in private files, grant the minimum tasks, use HTTPS and size scratch for input, output and encoding overhead.

For the standalone image and container examples, see the [external worker guide](workers/README.md). Set the compression API endpoint in the worker environment before starting it.
