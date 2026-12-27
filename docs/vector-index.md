# Optional similarity index

MySQL owns results. Private Qdrant collections hold derived vectors for similarity search and optionally [People](people.md). Protect volumes and backups as biometric data. Never share a service or namespace between deployments.

## Enable

Set `AI_ENABLED=true` and a random `AI_QDRANT_API_KEY` in the private Compose environment. All replicas must use the same database and profile configuration. From the application root:

```sh
docker compose --env-file .env -f docker-compose.yml -f compose.ai-qdrant.yml up -d --build
```

From the deployment root use `-f 9drive/compose.ai-qdrant.yml` for the overlay. The release script does not apply it. Keep Qdrant private; outside isolated networks require HTTPS. Do not share the key with browsers or workers. Redis is independent.

By default the backend runs the Qdrant sync loop inline (`AI_VECTOR_INDEXING_MODE=embedded`). To isolate sync in a trusted internal process, add `compose.indexing.yml` too:

```sh
docker compose --env-file .env -f docker-compose.yml -f compose.ai-qdrant.yml -f compose.indexing.yml up -d --build
```

From the deployment root add `-f 9drive/compose.indexing.yml` after the Qdrant overlay. The overlay sets the backend to `AI_VECTOR_INDEXING_MODE=dedicated` and starts `vector-indexer` from the same AI-enabled backend image. The indexer only synchronizes MySQL-derived vectors into Qdrant: it exposes no HTTP or worker API, publishes no ports, and attaches only to private internal networks for MySQL and Qdrant. It needs database and Qdrant credentials; never distribute it to external worker hosts or expose it outside the project. Keep `AI_ENABLED=true`, `AI_PROFILES` and `VIDEO_FACE_ANALYSIS_ENABLED` consistent between backend and indexer. If the indexer stops, pending writes remain in MySQL; restore it or remove the overlay and restart the backend to resume inline sync. Keep the backend in `dedicated` mode while the indexer runs.

## Profile descriptors

[`contracts/ai/profiles.json`](../contracts/ai/profiles.json) contains the built-ins and shows full descriptors. `AI_PROFILES` is a JSON array of extra descriptors, not an override or a per-owner default. At most 32 profiles may be active, including the built-ins. Omit `id`: the server derives it from the exact case-sensitive `(task, modelId, modelRevision)` tuple. Define the result contract, rendition, sampling, frame and representative bounds, exact dimension (1–2048), norm, cosine metric, supported media, adapter and artifact SHA-256 values. Use only supported adapter and contract keys; this setting never fetches weights or loads a plugin from a URL or path. See the [descriptor validator](../backend/src/modules/ai/profile-spec.ts) for the accepted fields and combinations. An external Face profile without an approved People policy must use `peoplePolicy: null`.

Provisioning persists each descriptor. Do not overwrite a stored tuple with a changed specification: give changed pipelines a new revision. Each indexed profile has its own cosine collection, shared across owners with owner filtering. Equal dimensions do not make vectors comparable. An owner switching defaults or an operator removing a descriptor from the active catalog does not drop a collection. Qdrant is optional for inference.

Each owner-admin separately opts into image and face indexing. This covers existing and future results, not inference. Revocation blocks search immediately. To erase derived copies, withdraw both permissions for all owners, wait for healthy status and zero pending jobs, then stop the overlay. Stopping alone does not erase the volume.

## Internal API

Use an owner-admin JWT at `/system/ai/vector` (`/api/system/ai/vector` through nginx). Responses are private and no-store.

- `GET /policy`, `PUT /policy`: send both flags, e.g. `{"image":true,"face":false}`.
- `GET /status`: inspect health, pending cleanup, failed jobs, acknowledged jobs and points. Counts can outlive connectivity.
- `POST /search`: `{"resultId":"<owned published result UUID>","slot":0,"limit":10}`. Use slot 0 for single image embeddings or a representative slot from that Face result. Limit 1–100. The search uses only that result's profile. An inference worker need not be online, but the result, index and permissions must be eligible. Scores are descending cosine similarity within one profile, not identity probabilities. Invalid or inaccessible references return 404; unavailable index returns 503.

## Reconciliation and recovery

MySQL tracks pending writes by `resultId` and revalidates results before returning matches. Point slots are local to a result. Trash, deleted results and lost permissions exclude stale points even before cleanup. After an outage allow the scanner to catch up. An unavailable index is not a successful search with zero matches.

To rebuild from eligible published results without inference, stop all index writers, switch Qdrant to a **fresh empty volume** and restart writers with matching profile settings and unchanged MySQL. A collection that still exists but has lost points is not equivalent to a missing collection. Confirm index progress and coverage before considering recovery complete. Never delete MySQL or use `down -v`. Do not interpret a missing profile configuration or an offline Qdrant service as proof of erasure.

Test in an isolated stack with `bash e2e/run.sh vector` or `bash e2e/run.sh people`. These use synthetic vectors and do not run a recognizer.
