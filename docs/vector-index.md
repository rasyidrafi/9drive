# Optional similarity index

MySQL remains authoritative. A private, self-hosted Qdrant instance holds only derived points. Storage, worker enrollment and Phase 2 completion do not wait for it. The index itself does not predict identity, group faces, search text or integrate with Gallery. [People](people.md) is a separate opt-in consumer.

## Enable

Use a dedicated Qdrant volume per 9Drive database. Do **not** share the service or `nine_vector_` namespace between deployments. All API replicas must use the same spaces and database. In the private Compose env file set `AI_ENABLED=true`, a random `AI_QDRANT_API_KEY` (e.g. generate with `openssl rand -hex 32`), and `AI_VECTOR_SPACES` as in [the example](../.env.docker.example). Then, from the app root, using the same environment file as the base stack:

```sh
docker compose --env-file .env -f docker-compose.yml -f compose.ai-qdrant.yml up -d --build
```

The overlay supplies `AI_VECTOR_ENABLED=true`, `AI_QDRANT_URL=http://qdrant:6333`, and `AI_VECTOR_INTERVAL_MS=5000` (allowed 1000–300000). It publishes no Qdrant ports and does not gate API startup. Redis is independent; include `-f compose.ai-redis.yml` if needed. A separately managed API must set the variables itself; use HTTPS outside an isolated network. No Qdrant key goes to the browser or inference worker. Protect the volume, database and backups as biometric data. From the deployment repository, use `-f docker-compose.yml -f 9drive/compose.ai-qdrant.yml` instead. The release script does not apply this overlay automatically.

`AI_VECTOR_SPACES` is a JSON array of 1–32 profiles, e.g.:

```json
[
  {"task":"image.embedding","modelId":"xenova/clip-vit-base-patch32","modelRevision":"quantized-6b7c52","dimension":512},
  {"task":"face.analysis","modelId":"opencv-zoo/yunet-sface","modelRevision":"2023mar-2021dec","dimension":128}
]
```

Each exact, case-sensitive task/model/revision has one allowed dimension (1–2048 for images, 1–512 for faces). Different tuples including dimension use separate cosine collections. Never reuse a revision for a different model. Unknown profiles remain in MySQL only. A missing key or invalid configuration disables this optional module and logs `ai_vector_invalid_configuration` without configuration values.

Under **Settings → Administration → Machine learning → Similarity indexing**, each owner-admin must separately enable image and/or biometric face indexing. Both default off. This permission covers existing and future completed results, **not** permission to run inference. Withdrawing it blocks search immediately and schedules cleanup. Trash, permanent deletion, job reprocessing, deletion of results and loss of owner eligibility likewise make stale points ineligible even before physical deletion. To remove copies before disabling the module, withdraw both choices for all participating owners while the service is running, wait for healthy status and zero pending jobs, then stop the overlay. Disabling without cleanup pauses reconciliation and does not erase the volume.

## Internal API

Prefix `/system/ai/vector` (`/api/system/ai/vector` through nginx). Human administrator JWT only, private/no-store. The owner is derived from the session, not a request parameter. No worker or public endpoints accept vector queries.

- `GET /policy`, `PUT /policy`: `{ "image": true, "face": false }`. Both booleans are mandatory on write.
- `GET /status`: `{healthy,policy,indexed,pending,failed,points,lastSyncAt}` for this owner. Health checks authenticated collection availability. Counts are last acknowledged jobs (including jobs with zero faces), outstanding jobs including cleanup, jobs with invalid vectors, and valid points respectively. A partially invalid face job counts as failed but its valid slots are retained. `lastSyncAt` is the most recent acknowledged timestamp among current entries, or null. A down index can still have previously acknowledged counts. Transport failures leave pending work retryable and emit `ai_vector_sync_unavailable`.
- `POST /search`: `{ "jobId": "<completed job UUID>", "slot": 0, "limit": 10 }`. Choose an owned job from `/system/ai/files/:fileId/tasks`. Image slot is 0; face slots are zero-based in the original result (0–15). Limit 1–100. Returns `{matches:[{fileId,jobId,slot,score}]}` sorted by descending cosine similarity, excluding the reference point. Another face in the same file is a separate candidate. A score is **not** an identity probability. Missing, unauthorized or invalid references return 404; an unavailable index returns 503. Searches can return fewer results during catch-up. They page through at most 20,000 hits and recheck each retained candidate and the reference against MySQL after every round trip.

## Reconciliation and recovery

A short MySQL lease serializes background writes. The scanner compares authorized completed jobs against `ai_vector_entries`, in batches of 32. The ledger contains no vectors, survives file cascades, and records pending intent before Qdrant writes. Stable job/slot IDs make upserts replayable; surplus slots are removed on replacement. Source timestamps detect Phase 2 changes; daily rechecks also refresh unchanged rows. A fingerprint of the full validated result, source and space prevents stale scores being reused after reprocessing. Invalid dimensions, non-finite or zero vectors are never sent. Payloads contain only owner/file/job IDs, slot and fingerprint. No names, paths, face boxes, originals or provider credentials are copied.

If Qdrant stops, restore it and let the scanner catch up. For a complete rebuild, stop all index writers, point the dedicated Qdrant service at a **fresh empty volume** and restart the writers with the same settings and MySQL database. Missing collections invalidate their checkpoints before recreation. Do not delete the MySQL volume or use project-wide `down -v`. No download or inference is required. Replacing a collection in-place with an empty collection under the same name does not trigger missing-collection detection. Removing a profile retires its managed collection on the next sync; keep replicas consistent during configuration changes.

## Reproduce in disposable stacks

- `bash e2e/run.sh core`: core-only migrations and storage.
- `bash e2e/run.sh vector`: Phase 2 while Qdrant is absent, separate consent, two owners, authenticated worker completions, exact scores and limits, zero/multiple faces, invalid dimensions, deletion, outage, recovery and a clean-volume rebuild. Checks Qdrant directly as well as owner APIs.
- `NINE_DRIVE_REAL_MODELS_DIR=/absolute/path/to/models bash e2e/run.sh vector-real`: prepare the [optional model assets](../worker/examples/real_models/README.md#isolated-upload-to-mysql-test). Runs the six CPU models over TLS, indexes existing CLIP/SFace outputs, then processes duplicate image and face fixtures and checks their nearest neighbors. Weights are not part of the app.
