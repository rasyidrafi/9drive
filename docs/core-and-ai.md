# Optional AI

Core storage, thumbnails, compression and Gallery do not require AI, Redis or Python. Use one Compose project, either standalone or deployment.

## Compose and upgrades

| Mode | Compose `.env` | Start or rebuild |
| --- | --- | --- |
| Core | `AI_ENABLED=false` or unset | `docker compose up -d --build` |
| Image workers v1, MySQL only | `AI_ENABLED=true`, leave `AI_REDIS_HOST` blank | `docker compose up -d --build` |
| Image workers v1 with private Redis | `AI_ENABLED=true` | `docker compose -f docker-compose.yml -f compose.ai-redis.yml up -d --build` |

Changing `AI_ENABLED` requires rebuilding both services. MySQL owns jobs and results. Redis only coordinates work. Keep the same Compose files for subsequent commands; automated deployment uses the base file only.

To disable, revoke unwanted workers and consent first. Stop external workers and optional Redis, clear `AI_REDIS_HOST`, set `AI_ENABLED=false`, rebuild and refresh clients. **Disabling does not erase credentials, policies, jobs or results.** Never drop tables or rewind migrations.

[Enroll a worker](../worker/README.md) · [Protocol](../contracts/worker/v1/PROTOCOL.md) · [Similarity index](vector-index.md) · [People](people.md)

## Upload processing and consent

Only owner-admins can opt in for their own future uploads. Manual jobs, backfill, retry and registration do not grant ongoing consent. Register workers in **Settings → Workers → AI**. Configure automatic tasks in **Settings → Processing → AI features**:

- OCR, captions, classification and object detection can use any approved worker for that task. Revoke untrusted workers before enabling. Pin the exact model and revision for embeddings. Face analysis automatically selects the one supported [People pipeline](people.md).
- Face analysis requires biometric consent. Video supports only `face.analysis` and requires `VIDEO_FACE_ANALYSIS_ENABLED=true` plus separate video consent. Manual video requests, retries, reprocessing and each backfill batch require both `faceConsent` and `videoFaceConsent`. Automatic work also requires general consent and the enabled task.
- GIF/WebP and eligible videos use up to four sampled frames, not exhaustive coverage. Captioning and managed cloud classification use one. Deploy API, native helper and SDK together. AI workers receive stripped WebP previews, never originals.
- In the private viewer, open **File details → AI results** to load sampled detections. A marker or **Show** pauses the player at that sample. Boxes use the sample’s own coordinates and appear only on its presented frame; gaps are not interpolated. The timeline is not an exhaustive record. Videos show consented faces only. GIF/WebP can also show object detections. Low-confidence objects stay collapsed until requested.
- **Use current frame as thumbnail** saves a frame from the original, without overlays. The player uses browser image decoding for animated GIF/WebP; unsupported or oversized animations retain ordinary image playback without timeline controls. Static images use the image viewer.
- Changing a pinned model applies to future uploads. Sync and historical files need explicit backfill. Withdrawing permission cancels queued automatic work and affected video leases. Already delivered image jobs can finish. Manual jobs and prior results remain.
- File details shows status and model history. Completed labels and objects can match owner searches without Qdrant. Trash retains results; delete results explicitly or permanently delete the file. Reprocessing replaces prior results.

## Local development and builds

Use the [standard setup](../README.md) for core. For v1, additionally run from the application root:

```sh
(cd backend && npm ci --prefix src/modules/ai && npm run build:ai)
(cd frontend && npm run build:ai)
```

Set `AI_ENABLED=true` for the backend process (`npm run dev` or `npm run start:deploy`). For the frontend dev server use `npm run dev -- --mode ai`. Return to regular `npm run build` in each service and unset the backend flag to switch back. Use a clean build directory when switching modes.

## Build boundary

Load backend AI only from `src/app.ts`; keep the optional broker dependencies under `src/modules/ai`. The frontend selects `@admin-extension` at build time. Core must build without either AI directory or the SDK. Keep the shared Prisma schema and migration history intact.
