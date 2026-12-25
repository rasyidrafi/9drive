# Storage core and optional image workers

The default application includes MySQL, the API, a provisioned media worker and the web app. Multiple Google Drive and S3 accounts, upload routing, file and folder operations, sharing, Trash, thumbnails, dates, albums and favorites all belong to core. The media worker uses FFmpeg and Sharp; trusted external media credentials are issued in Settings → Workers and allow lease-scoped access to original content. Media jobs never enter AI queues. No classifier, broker, Python worker, enrollment or AI credentials are needed.

## Compose and upgrades

Both the deployment checkout and the standalone application support the same settings. Use the Compose directory for your installation, not both projects.

| Mode | Compose `.env` | Start or rebuild |
| --- | --- | --- |
| Core | `AI_ENABLED=false` or unset | `docker compose up -d --build` |
| Image workers v1, MySQL only | `AI_ENABLED=true`, leave `AI_REDIS_HOST` blank | `docker compose up -d --build` |
| Image workers v1 with private Redis | `AI_ENABLED=true` | `docker compose -f docker-compose.yml -f compose.ai-redis.yml up -d --build` |

Only the literal `true` opts in. Compose passes it to **both builds** and the running API. Changing it requires rebuilding both images; a restart alone cannot replace the frontend bundle or add missing server code. Enabling the API on a core-only image fails startup. A stale `AI_REDIS_HOST` does not enable AI. The Redis override replaces the old `--profile ai`, connects only the backend to a private network and publishes no broker ports. Use the same `-f` arguments when managing that stack. The deployment release script uses the base file only; use MySQL alone or a separately managed, reachable `AI_REDIS_HOST` there.

To disable deliberately, stop external workers, stop the optional `ai-redis` service using the override if applicable, clear `AI_REDIS_HOST`, set `AI_ENABLED=false` and rebuild using the base file. Refresh open web clients. Do not drop tables, roll back migrations or delete volumes. Existing credentials, policies, queued jobs and results persist. Revoke unwanted workers and withdraw ongoing consent before disabling if processing should not resume on re-enable. [Enroll trusted workers](../worker/README.md) separately.

Each AI credential is bound to 1–32 explicit [task/model/revision grants](../contracts/worker/v1/PROTOCOL.md). File details shows read-only summaries to the owner-admin, never raw biometric or embedding vectors. The separate [opt-in Qdrant module](vector-index.md) can return similarity references and scores. The separate [People module](people.md) supports owner-managed face groups and corrections. It neither determines real-world identities nor changes Gallery. Upgrade the worker SDK before enabling OCR or face analysis: these tasks use a private WebP up to 1536 px; other tasks use 384 px. Both are metadata-stripped and limited to 2 MiB. Classification completions use the versioned depth-2 taxonomy pinned on each job at creation; the admin can read `GET /api/system/ai/taxonomy[?version=]` and workers read the current catalogue from `GET /api/worker/v1/taxonomy`. Flat classification labels are no longer accepted.

With AI enabled, Drive and Gallery search also match completed classification labels (including children) and detected object labels on the active admin’s own images. Filename and date matching remain available. The file list includes `matchedTasks` for label matches. Search does not require Qdrant, combine confidence scores, or search biometric data. File details can overlay face, object and OCR boxes for still results. Multi-frame results suppress overlays rather than applying coordinates from different moments to the poster.

## Upload processing and consent

Under **Settings → Administration → Machine learning**, opt in for your own future uploads. For OCR, captioning, classification and object detection, just enable the task. Any of your active workers approved for it can claim the job, including work queued before this upgrade. The worker supplies its model ID and revision at registration. The server records the selected model on each lease and validates the same task-specific result format regardless of model. If you previously relied on model IDs to isolate previews, pause or revoke untrusted workers before upgrading.

For image embeddings and face analysis, choose an exact model ID and revision so vectors remain comparable. Face analysis requires separate consent to store face locations and biometric vectors. Registration, manual enqueue, backfill, retry and reprocessing never grant ongoing permission. A job waits if no matching worker is online.

Animated GIF and WebP use the image task policy with up to four distinct frames per job. Captioning and managed cloud classification select one representative frame. Deploy the backend and workers together: workers must accept both raw WebP and multi-frame JSON and identify the source frame for every face, object and OCR line.

Video is limited to `face.analysis` for formats on the server's code allowlist. Set `VIDEO_FACE_ANALYSIS_ENABLED=true` on the API to make it available (default off). This does not grant consent. Automatic processing requires the enabled face task and all three consent flags. Manual video enqueue, retry, reprocessing and each face backfill batch including videos require both `faceConsent:true` and `videoFaceConsent:true`. Workers receive sampled WebPs, not the video.

`GET /system/ai/policy` returns the owner's policy and read-only `videoFaceEnabled` switch. `PUT` replaces the whole policy: send `consent`, `faceConsent`, `videoFaceConsent` and `tasks` with one `task`, `enabled`, `modelId`, `modelRevision` row per task. Defaults are off. MySQL records the publication time in the same transaction as a successful upload when the module is enabled. Provider sync, core-only uploads and historical files have no marker. Every five seconds the API scans eligible owners in batches, committing jobs and a per-file checkpoint together. Interruptions roll back both. No inference, Redis call or queue insert runs inside an upload request.

Task-only rows have empty model fields. For pinned tasks, model changes apply only to later uploads. Unprocessed uploads retain their original model window; an upload in the same millisecond as a change never gains new permission. Disabling a task or withdrawing consent removes pending permission and cancels queued automatic work in scope. An image lease with input already delivered may finish but cannot be retried automatically. Revoking automatic video access cancels affected video leases immediately. Manual jobs and completed outputs remain. Use explicit backfill to process older files with a new pinned model.

**File details → Image tasks** (`GET /system/ai/files/:fileId/tasks`) reports all six statuses and model histories without results. `POST /system/ai/jobs/:id/cancel` cancels queued work. `DELETE /system/ai/jobs/:id/result` erases a completed result, not the original. Both retain a status row to prevent accidental recreation. `POST /system/ai/jobs/:id/reprocess` replaces a terminal job's result with a fresh run under the same routing rules; send `{ "consent": true }` and also `"faceConsent": true` for faces. Trash does not erase stored results; permanent file deletion cascades them.

## Local development and builds

Use the [standard setup](../README.md) for core. For v1, additionally run from the application root:

```sh
(cd backend && npm ci --prefix src/modules/ai && npm run build:ai)
(cd frontend && npm run build:ai)
```

Set `AI_ENABLED=true` for the backend process (`npm run dev` or `npm run start:deploy`). For the frontend dev server use `npm run dev -- --mode ai`. Return to regular `npm run build` in each service and unset the backend flag to switch back. The core API build removes stale compiled AI modules.

## Dependency direction

- `backend/src/modules/uploads/routing-policy.ts` is pure pool selection. Upload routes coordinate quota refresh, reservations, database policy and cursor persistence. Storage, file and Gallery modules never call the classifier.
- `backend/src/app.ts` is the only API composition point. It conditionally loads `backend/src/modules/ai/index.ts`, which owns the private parsers, `/worker/v1`, `/system/ai` and scheduler lifecycle. AI can use core authentication, Prisma and bounded preview services, not the reverse. BullMQ has a separate manifest and lock inside that directory and loads only with a broker host.
- `frontend/src/pages/settings-administration.tsx` renders `@admin-extension`. Vite and TypeScript resolve it to `frontend/src/admin-extension.ts` (empty) or `frontend/src/modules/ai/` (v1). Keep worker clients and components there, not in Gallery or shared API helpers.
- `backend/prisma` retains **one** schema and ordered migration history, including `20261226000000_worker_protocol`. Worker identities are shared by the core media plane and the optional AI plane; AI-specific job tables are unused in core mode. This preserves checksums, relations and existing data across switches. `contracts/worker/v1` and `worker/` are external protocol and SDK files, not app build inputs.

`scripts/verify.sh` checks core imports, installed dependencies, bundles and unit tests. `e2e/run.sh` uses disposable browser, MySQL and emulated S3 containers. The `ai` argument selects optional verification or the extended E2E stack, including lease recovery after broker loss. Application CI offers these additional runs via **Run workflow → include_ai**.
