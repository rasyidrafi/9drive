# Optional AI

Core storage, thumbnails, compression and Gallery do not require AI, Redis or Python. Use one Compose project, either standalone or deployment.

## Compose and upgrades

| Mode | Compose `.env` | Start or rebuild |
| --- | --- | --- |
| Core | `AI_ENABLED=false` or unset | `docker compose up -d --build` |
| Image workers, MySQL only | `AI_ENABLED=true`, leave `AI_REDIS_HOST` blank | `docker compose up -d --build` |
| Image workers with private Redis | `AI_ENABLED=true` | `docker compose -f docker-compose.yml -f compose.ai-redis.yml up -d --build` |

Changing `AI_ENABLED` requires rebuilding both services. MySQL owns jobs and results. Redis only coordinates work. Keep the same Compose files for subsequent commands; automated deployment uses the base file only.

To disable, revoke unwanted workers and consent first. Stop external workers and optional Redis, clear `AI_REDIS_HOST`, set `AI_ENABLED=false`, rebuild and refresh clients. **Disabling does not erase credentials, policies, jobs or results.** Never drop tables or rewind migrations.

[Enroll a worker](../worker/README.md) · [Protocol](../contracts/worker/v2/AI.md) · [Similarity index](vector-index.md) · [People](people.md)

## Configure profiles and deploy matching workers

The built-in pinned descriptors are in [`contracts/ai/profiles.json`](../contracts/ai/profiles.json). Operators can append reviewed descriptors with `AI_PROFILES` (a JSON array, default `[]`). A worker cannot introduce a profile just by advertising a tuple. Apply the application migrations and keep the API, provisioning tools and dedicated indexer on the same configuration. The active catalog controls new work; stored historical descriptors remain available for reading results. See [descriptor and index configuration](vector-index.md#profile-descriptors).

Build inference images from the application root (`9drive/` if using the deployment checkout). Select the real-model target only when you have prepared the model artifacts for that adapter:

```sh
docker build -f worker/Dockerfile -t nine-drive-ai-worker .
docker build -f worker/Dockerfile.real -t nine-drive-ai-real .
```

Roll the AI API and workers together (see [EdgeFace cutover](#edgeface-cutover)): shared transport stays v2, but AI registration and heartbeat require `aiSchemaVersion: 4`, and claims and completions use `schemaVersion: 4`. Configure the same reviewed `AI_PROFILES` descriptors on SDK workers that use those extras. Reuse only credentials and grants that are still valid, and confirm workers have handlers for the exact tuples they are granted. Do not treat a matching grant as verification of external weights.

## Upload processing and consent

Only owner-admins can opt in for their own future uploads. Manual jobs, backfill, retry and registration do not grant ongoing consent. Register workers in **Settings → Workers → AI**. Configure automatic tasks in **Settings → Processing → AI features**:

- OCR, captions, classification and object detection can use any approved worker for that task and retain one published result per file and task. Image embeddings and Face analysis each use one chosen profile for new automatic uploads. Historical profiles can coexist on the same file. A Face profile without a People policy can analyze faces but does not populate [People](people.md).
- Face analysis requires biometric consent. Video supports only `face.analysis` and requires `VIDEO_FACE_ANALYSIS_ENABLED=true` plus separate video consent. Manual video requests, retries, reprocessing and each backfill batch require both `faceConsent` and `videoFaceConsent`. Automatic work is authorized by enabling the individual task and saving the settings. Face analysis still requires separate biometric consent.
- GIF/WebP and eligible videos use bounded sampled frames, not exhaustive coverage. Non-adaptive tasks use up to four frames, captions use one, and the adaptive Face profile can use up to twelve. Deploy the API, trusted external preview worker and inference SDK together. Inference workers receive bounded WebP previews through short-lived direct S3 tickets, never originals; the trusted preview processor may access the original to create them.
- In the private viewer, open **File details → AI results** to load sampled detections. A marker or **Show** pauses the player at that sample. Boxes use the sample’s own coordinates and appear only on its presented frame; gaps are not interpolated. The timeline is not an exhaustive record. Videos show consented faces only. GIF/WebP can also show object detections. Low-confidence objects stay collapsed until requested.
- **Use current frame as thumbnail** saves a frame from the original, without overlays. Animated GIF/WebP use browser decoding or a portable decoder when unavailable. Native playback retains at most 240 frames and 160 million pixels; larger eligible clips use bounded, on-demand decoding with seeking and may pause while frames decode. Limits include a 16 MiB source, 16 million pixels per frame, 10,000 frames and two minutes; unsupported or over-limit animations use ordinary image playback without timeline controls. Static images use the image viewer.
- Changing the default applies after the server's upload-time boundary. An upload scheduled later still uses the profile effective at upload time. If no worker can run that profile, the backlog waits for an exact worker or explicit cancellation; it does not fall through to the new default. The switch does not backfill, erase data, or change consent. Choose a target profile explicitly when backfilling historical media.
- Stopping automatic work or withdrawing consent can revoke affected jobs; a revoked job cannot deliver inputs or publish a late result. Revocation is not an erase operation. Video permission and biometric indexing permission are separate controls.
- File details shows each job and its published result, with `multiFrame` on that job rather than a task-wide flag. Select a single result for overlays. Completed labels and objects can match owner searches without Qdrant. Trash retains results; delete results explicitly or permanently delete the file. A replacement attempt does not itself remove the previous eligible result. Replacing a published result can invalidate its dependent People observations.

## Archive or erase a profile

Switching a default, uninstalling a worker, archiving a profile, releasing its index, resetting People and erasing results are separate operations. An absent worker does not erase anything. Check the owner-scoped `GET /system/ai/profiles` and `GET /system/ai/profiles/:id/status` (`/api` prefix through nginx) for disposition and result, backlog and index counts.

The detail endpoint also returns a read-only `diagnostics` object:

- `registered`, `online`, `routable`: enrolled workers (including paused workers) with an exact grant for the owner and profile, the subset with a fresh active heartbeat, and workers that can currently take routed work. Routability checks the profile disposition, active session, concurrency configuration and external-only or specific-worker routing. It does not promise a free slot or permit local fallback.
- `queued`, `leased`, `failed`: separate job-state counts. `activeFiles` counts distinct current files with an eligible published result; `activeResults` counts those results. Deleted, trashed, outdated or no-longer-consented media are not active.
- `pendingIndex`, `failedIndex`, `cleanup`: result-level checkpoint counts, not a Qdrant health check. Cleanup includes orphaned checkpoints whose source or permission no longer exists.
- `faces`, `identities`, `peopleEnabled`: live People observations, distinct linked identities, and whether automatic grouping is enabled for this profile. Counts are zero when People or face-index consent is off, and permitted historical counts remain readable after archive.
- `blockedReason`: `profile_erasing`, `profile_archived`, `profile_retired`, `no_registered_worker`, `no_available_worker`, `routing_blocked`, or `null` when inference routing is available.

- To archive, first change or stop the default and finish or cancel remaining jobs. Archiving suppresses older automatic upload windows for that profile; reopening does not resume them. `PUT /system/ai/profiles/:id` uses `{disposition,scopeEpoch,retainIndex}` with the last read epoch. Choose whether to retain the index separately from the decision to archive. Archiving does not delete published results or eligible curated People data.
- To erase, stop using the profile as a default and request `POST /system/ai/profiles/:id/erase-preview` with `{}`. Review the `results`, `clusters`, `queued` and `leased` counts before submitting the short-lived token as `{token}` to `POST /system/ai/profiles/:id/erase`. If the snapshot changes, obtain a fresh preview. Erase removes that profile's results and affected People data and cancels work; it does not remove originals or other profiles' results. Treat `erasing` as incomplete until physical index cleanup is acknowledged. Backups have a separate retention policy.

## Local development and builds

Use the [standard setup](../README.md) for core. For AI, additionally run from the application root:

```sh
(cd backend/src/modules/ai && bun install --frozen-lockfile)
(cd backend && ../scripts/safe-check.sh bun run typecheck:ai)
(cd frontend && ../scripts/safe-check.sh bun run build:ai)
```

Set `AI_ENABLED=true` for the backend process (`bun run dev` or `bun run start:deploy`). Bun runs the backend directly from `src/`. For the frontend dev server use `bun run dev -- --mode ai`. To switch back, unset the backend flag and restart the backend; run the frontend dev server without `--mode ai` or rebuild with `../scripts/safe-check.sh bun run build`. Use a clean frontend build directory when switching modes.

## Build boundary

Load backend AI only from `src/app.ts`; keep the optional broker dependencies under `src/modules/ai`. The frontend selects `@admin-extension` at build time. Core must build without either AI directory or the SDK. Keep the shared Prisma schema and migration history intact.

## EdgeFace cutover

Use the current backend and compatible external preview and inference workers together; the native helper belongs on the trusted worker host. There is no dual-read or dual-write phase. The only EdgeFace revision is `yunet23mar-edgeface-s-gamma-v2`. AI transport remains v2; registration and heartbeat require AI schema 4, and every request using a bearer credential or session must include `X-AI-Schema-Version: 4`. Re-enroll workers with retired grants. Install the [trusted V2 lock](../worker/examples/real_models/FACE_MODELS.md) before enabling face work. This change does not turn on recognition or grant consent.

Before upgrading an existing installation, use a SELECT-only account and an isolated MySQL 8 copy of the previous database. From `backend/`:

```sh
mysql --login-path=isolated-copy --database=ai_cutover_copy < scripts/edgeface-backfill-dry-run.sql
```

This is a read-only inventory, not an apply command. It counts prior sources by disposition, existing V2 jobs, grants, indexes and People data requiring review. Categories overlap across tables. It neither reads media nor predicts successful detection. The old sampler is also unsupported for external profiles; review those separately rather than substituting EdgeFace automatically.

**Stop if `blocking_profiles` is nonzero.** Referenced unsupported descriptors block AI startup. Unused catalog rows need no conversion. Preserve a backup and resolve old references, automation defaults and People edits offline before proceeding; this release does not delete them, copy consent, or silently transfer identities. Apply the additive `retired_at` migration. Only an explicit offline cutover may mark a profile retired: first drain its jobs, close its grant window and archive its owner scopes. Retired records are not executable profiles, searchable results or active People sources. They retain original provenance and do not prevent deletion or consent cleanup. Use the regular owner-authorized V2 backfill for eligible originals only after cutover. Video requires separate opt-in. Recompute frame manifests, results and vector points; never change an old result's profile ID to make it appear current.

### Prepared AI input pilot

Leave `AI_PREPARED_PREVIEWS_AFTER` unset until the migration and new API are installed. Set it on the API to a UTC ISO 8601 timestamp (e.g. `2027-01-01T12:00:00Z`) to enroll **new automatic WebP uploads** after that time, for classification, object detection, OCR and captioning. Classification and object detection share sampled compact frames. OCR and captioning have different sampling or size requirements and do not share that bundle. Face analysis, embeddings, existing jobs, new manual requests and verified compression replacements stay on the existing path. Retrying an enrolled job on the same generation retains preparation; a manual reprocess starts fresh on the legacy path.

The API background scheduler uses the existing external `ai.preview` renderer. The queue, lease, retry state and validated receipt references are in MySQL. No inference lease is issued until the input is ready, and the input request only verifies and signs existing artifacts. Preview failures have their own three-attempt budget. There is no new service and no worker protocol change. The scheduler runs one preparation at a time per API process and stops prefetching at eight ready bundles per owner and pending task. Unused receipts are retired through the existing private-artifact cleanup.

Watch the age and count of `pending`/`preparing` rows, the count of `failed` preparations, and the worker API's input `502` rate before widening the rollout. Clearing the setting stops enrollment but does not interrupt existing preparations. Do not reset or replay the old queue wholesale; backlog enrollment and face previews need a separate rollout.

### Event-aware face sampling pilot

Leave `AI_FACE_EVENTS_NOT_BEFORE` unset (or empty) to keep adaptive face jobs on `face-adaptive-v2` (`face-v2`). Set it on every API replica to a strict UTC ISO 8601 timestamp (e.g. `2027-01-01T12:00:00Z`; offsets such as `+00:00` and date-only values are rejected). Invalid values fail AI startup. The cutoff enrolls only jobs whose immutable `AiJob.createdAt` is at or after that instant; attempts, retries, reprocessing and the current date never change the choice. Only the exact pinned adaptive face profile (`yunet23mar-edgeface-s-gamma-v2`, `face-adaptive-v2`, `yunet-edgeface-s-gamma-v1`, release `edgeface-release-v2`, 12 frames, video), multi-frame `face.analysis`, detailed 1536 edge, and GIF/WebP animation or allowlisted video with video face analysis enabled use `events-v1`. Stills, single-frame profiles and other tasks remain on `face-v2`, which stays available for historical digest reconstruction. Keep the same cutoff on all API replicas; a mixed rollout may fail closed on retries whose bound manifest differs.

Deploy compatible API and trusted external preview processing engine before setting the cutoff. The API passes the private processing parameter `adaptiveFace: "events-v1"` to the existing `ai.preview` task; the compatible engine maps it to adaptive face mode with `events-v1`. An older engine rejects the token instead of silently running `face-v2`; it may stage or read the source before rejecting, and no fallback or second full provider sampling budget is attempted. Roll out a compatible preview worker before enabling the cutoff. Worker-facing requests, result manifests and receipt keys are unchanged: at most 12 chronological frames, 2 MiB per frame and 8.5 MiB aggregate, with signed preview descriptors only. Inference workers never receive originals or URLs, and video remains range metadata only within the existing 8 MiB / 12 request / 1 MiB range limits.

To roll back, unset the cutoff or raise it above existing job creation times, then drain or cancel event-enrolled jobs that may need regeneration. Unset or raised cutoffs stop enrolling new jobs and leave existing bound digest/timestamp manifests in force: exact cached canonical receipts can still be served, but a refreshed `face-v2` render that does not match the stored ordered manifest fails closed before signing or canonical publication. Do not move the cutoff earlier while bound jobs exist. Keep canonical receipts for published results; People thumbnail reconstruction keeps its exact digest/canvas check and stored canonical read, and a new event crop whose canonical receipt is missing fails closed when a legacy rerender cannot reproduce that digest instead of relabeling a different canvas or running a second render.
