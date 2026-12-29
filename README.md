# 9Drive

Self-hosted file manager for Google Drive and S3-compatible storage. MySQL tracks accounts, quotas, virtual folders, shares and jobs. Originals stay with the provider.

[Demo](docs/media/9drive-trailer.mp4) · [Screenshots](docs/screenshots) · [Apache 2.0](LICENSE)

## Quick start

From the application checkout, with Docker Compose:

```sh
cp .env.docker.example .env
# Replace both MySQL passwords, JWT_ACCESS_SECRET and TOKEN_ENCRYPTION_KEY.
docker compose up -d --build
```

Use independent random secrets. Back up the encryption key with the database: losing it makes stored provider credentials unreadable. Open <http://localhost:5173> and create the first account (admin) before exposing the site. Set `ALLOW_REGISTRATION=false` to block additional sign-ups.

- **Storage:** Add an S3 account in Settings or configure Google below. Virtual moves do not reorganize provider folders. Test upload, download and quota reporting before importing a library.
- **Google Drive:** Enable the Drive API and configure a web OAuth client. Register `http://localhost:4000/connected-accounts/google/callback` or the exact public API equivalent. Save credentials in Settings or run `docker compose exec backend bun run seed:google-config` after configuring the Google variables. The app uses the encrypted database copy.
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

Use Bun 1.5.0, MySQL 8 and recent FFmpeg/ffprobe with development headers, a C compiler and pkg-config. Run `bash setup.sh` or `./setup.ps1`, configure `backend/.env` and `frontend/.env`, then run `bun run prisma:migrate` in `backend/`. The setup scripts install dependencies with `bun install --frozen-lockfile`; use the same command from each service directory for manual installs. Start `bun run dev` in each service. Bun runs the backend TypeScript directly from `backend/src/`; it does not need emitted JavaScript. For local media jobs build the native helper after installing dependencies:

```sh
(cd backend && sh native/build.sh "$PWD/node_modules/.bin/9drive-video")
```

From the affected service, run `../scripts/safe-check.sh bun run lint` and `../scripts/safe-check.sh bun run typecheck`. For a focused test, run `../scripts/safe-check.sh bun run test -- tests/<name>.test.ts` in the backend or use the `.test.mjs` path in the frontend.

`scripts/verify.sh` reinstalls packages, verifies both services and builds the frontend. `e2e/run.sh` uses disposable Docker services. Append `ai` to either command for optional modules (Python 3.10+). See [coding rules](AGENTS.md), [UI conventions](DESIGN.md) and [media diagnostics](docs/media-metrics.md).

## Upload API

Create a key under **API Keys** in the app, then send files as `multipart/form-data`. Each upload is routed using the same rules as the dashboard.

```bash
# Save your key in NINE_DRIVE_API_KEY on this machine.
bytes=$(wc -c < hello.txt | tr -d '[:space:]')
sha256=$(sha256sum < hello.txt | cut -d ' ' -f 1)
metadata=$(printf '[{"fieldName":"file-0","fileName":"hello.txt","mimeType":"text/plain","sizeBytes":"%s","sha256":"%s"}]' "$bytes" "$sha256")
printf 'Authorization: Bearer %s\n' "${NINE_DRIVE_API_KEY:?Set your API key}" | \
curl --fail-with-body "http://localhost:4000/api/v1/uploads" --header @- \
  --form-string "filesMeta=$metadata" \
  -F 'file-0=@hello.txt;type=text/plain'
```

Send `filesMeta` **before** all file fields. It is a required JSON array with one entry per file: `{ fieldName, fileName, mimeType, sizeBytes, sha256, folderId?, allowDuplicate? }`. Each `fieldName` must match its multipart file field (`file-0`, `file-1`, …). Compute `sha256` over the exact file bytes and encode it as 64 lowercase hexadecimal characters. `allowDuplicate` is an optional JSON boolean that defaults to `false`; set it to `true` only when intentionally uploading a duplicate.

For resumable uploads, `POST /uploads/resumable/init` also requires `sha256` in the JSON body. Hash the entire file before starting the session, not each chunk. The optional JSON boolean `allowDuplicate` also defaults to `false`. Duplicate admission returns HTTP 409 (`DUPLICATE_FILE` or `UPLOAD_IN_PROGRESS`); a partially successful multipart request returns HTTP 201 with `files` and `failed` arrays.

The browser hashes each selection in a worker, groups identical bytes, then calls the authenticated `POST /uploads/duplicates` with up to 100 `{ sha256 }` entries in `files`. Lookup is limited to the owner's active files across folders and accounts. Only identical SHA-256 digests count as duplicates. A renamed copy matches; a file with different bytes uploads normally, regardless of appearance.

Form uploads verify the incoming stream. Resumable uploads publish a pending claim, then the backend reads the stored object to verify its contents. This adds provider read traffic. Pending matches are shown for review, never automatically skipped. Compression preserves the verified original SHA-256 and size, and records the verified compressed SHA-256 separately.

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

The six additional tasks are `image.rendition`, `video.rendition`, `video.frame`, `ai.preview`, `people.thumbnail` and `people.grouping`. The last three are hidden when AI is off. They default to built-in only. Register only trusted processing workers, grant the minimum task set, then choose routing for each task. Renditions, manual frames and preview generation may receive original media. People workers receive bounded previews or grouping evidence. Inference credentials cannot claim processing jobs. The backend rechecks consent, leases and source eligibility, validates outputs and retains the final People merge.

For external rendering, configure external-only or specific routes **before** adding `compose.external.yml` to `docker-compose.yml` (Compose 2.24.4+). This disables local thumbnail, compression and processing workers by default. These coordinators still stage sources and publish validated artifacts; they need the shared private `RENDITION_ROOT` and must not be distributed. Built-in-only work is blocked, never sent to a worker without permission. Disable managed AI inference separately and configure approved external inference profiles. All rendering goes through worker leases. Strict jobs can time out or retry when external capacity is missing; they never silently render locally.

Use [host admission budgets](docs/worker-budgets.md) alongside container resource limits. For internal services, use `compose.validation.yml` for trusted validation and `compose.indexing.yml` with `compose.ai-qdrant.yml` for [vector synchronization](docs/vector-index.md). Neither service is an external worker. Queue history is operational metadata, not proof of publication. Worker progress and ETA appear only when reported.

### File compression workers

See [v2 discovery and transport](contracts/worker/v2/PROTOCOL.md). Owners can read their worker inventory at `GET /me/workers`; administrators may also use `GET /system/workers`. Compression workers can run 1–4 independent jobs (`COMPRESSION_CONCURRENCY`, default 1). Size CPU, memory and scratch space for **each** slot. Image and video routing are independent. The default prefers eligible external workers and permits built-in fallback. Use external-only to wait instead.

Completion hands the output to a durable validation queue. It does not approve replacement. By default the backend runs the trusted validator separately from maintenance. To isolate it, include `compose.validation.yml` alongside this repository's `docker-compose.yml`. This switches the backend to `COMPRESSION_VALIDATION_MODE=dedicated` and runs a restricted internal service using the same project-local core worker build. It needs database and provider decryption access; never distribute it to external worker hosts. If it stops, finished encodes wait in `validating`. Restore the service or switch back to `embedded` to resume.

Automatic compression is opt-in. Replacement permanently retires the original and changes existing links. Back up first. Built-in and external compressors use the same `/worker/v2/compression` API. The built-in compressor handles images by default. Its Compose service selects SVT-AV1 for enabled video tasks; standalone workers also default to SVT and can select libaom or NVENC. Presets and encoder availability are local to each worker, not part of the job grant. For external video jobs, grant video only and store the one-time token in a private file readable by UID 10001. Use HTTPS and size scratch space for input, output and encoding overhead.

```sh
docker build --build-arg AI_ENABLED=false -t nine-compressor ./backend
docker run --rm --read-only --user 10001:10001 --cap-drop ALL \
  --security-opt no-new-privileges --pids-limit 128 --cpus 2 --memory 6g \
  --tmpfs /tmp:size=4g,uid=10001,gid=10001,mode=0700 \
  --mount type=bind,src="$PWD/compressor.token",dst=/run/secrets/compressor,readonly \
  -e COMPRESSION_WORKER_TOKEN_FILE=/run/secrets/compressor \
  -e COMPRESSION_API_URL=https://drive.example.com/api/worker/v2/compression \
  -e COMPRESSION_IMAGE_ENABLED=false -e COMPRESSION_VIDEO_ENABLED=true \
  --entrypoint bun nine-compressor run src/scripts/compression-worker.ts
```
