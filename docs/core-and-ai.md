# Storage core and optional image workers

The default application is MySQL, the API and the web app. Multiple Google Drive and S3 accounts, upload routing, file and folder operations, sharing, Trash, thumbnails, dates, albums and favorites all belong to core. Local preview decoding still needs FFmpeg. No classifier, broker, Python worker, enrollment or AI credentials are needed.

## Compose and upgrades

Both the deployment checkout and the standalone application support the same settings. Use the Compose directory for your installation, not both projects.

| Mode | Compose `.env` | Start or rebuild |
| --- | --- | --- |
| Core | `AI_ENABLED=false` or unset | `docker compose up -d --build` |
| Image workers v1, MySQL only | `AI_ENABLED=true`, leave `AI_REDIS_HOST` blank | `docker compose up -d --build` |
| Image workers v1 with private Redis | `AI_ENABLED=true` | `docker compose -f docker-compose.yml -f compose.ai-redis.yml up -d --build` |

Only the literal `true` opts in. Compose passes it to **both builds** and the running API. Changing it requires rebuilding both images; a restart alone cannot replace the frontend bundle or add missing server code. Enabling the API on a core-only image fails startup. A stale `AI_REDIS_HOST` does not enable AI. The Redis override replaces the old `--profile ai`, connects only the backend to a private network and publishes no broker ports. Use the same `-f` arguments when managing that stack. The deployment release script uses the base file only; use MySQL alone or a separately managed, reachable `AI_REDIS_HOST` there.

To disable deliberately, stop external workers, stop the optional `ai-redis` service using the override if applicable, clear `AI_REDIS_HOST`, set `AI_ENABLED=false` and rebuild using the base file. Refresh open web clients. Do not drop tables, roll back migrations or delete volumes. Existing credentials, queued jobs and results remain subject to their normal expiry and deletion rules; existing workers may resume on re-enable. Revoke unwanted workers before disabling. [Enroll trusted workers](../worker/README.md) separately. Enabling the module does not enqueue uploads.

Each credential is bound to 1–32 explicit [task/model/revision grants](../contracts/worker/v1/PROTOCOL.md). Select one exact grant when enqueueing files or requesting a backfill. All six outputs are stored privately in MySQL until permanent file deletion. Only classification labels are returned to the owner-admin. Face analysis requires separate consent for storing face locations and biometric vectors. No identity matching, search or Gallery integration is provided.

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
- `backend/prisma` retains **one** schema and ordered migration history, including `20261226000000_worker_protocol`. Even fresh core databases have the inert tables. This preserves checksums, relations and existing data across switches. `contracts/worker/v1` and `worker/` are external protocol and SDK files, not app build inputs.

`scripts/verify.sh` checks core imports, installed dependencies, bundles and unit tests. `e2e/run.sh` uses disposable browser, MySQL and emulated S3 containers. The `ai` argument selects optional verification or the extended E2E stack, including lease recovery after broker loss. Application CI offers these additional runs via **Run workflow → include_ai**.
