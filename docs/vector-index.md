# Optional similarity index

MySQL owns results. Private Qdrant collections hold derived vectors for similarity search and optionally [People](people.md). Protect volumes and backups as biometric data. Never share a service or namespace between deployments.

## Enable

Set `AI_ENABLED=true`, a random `AI_QDRANT_API_KEY` and `AI_VECTOR_SPACES` in the private Compose environment. All replicas must use the same database and profiles. From the application root:

```sh
docker compose --env-file .env -f docker-compose.yml -f compose.ai-qdrant.yml up -d --build
```

From the deployment root use `-f 9drive/compose.ai-qdrant.yml` for the overlay. The release script does not apply it. Keep Qdrant private; outside isolated networks require HTTPS. Do not share the key with browsers or workers. Redis is independent.

By default the backend runs the Qdrant sync loop inline (`AI_VECTOR_INDEXING_MODE=embedded`). To isolate sync in a trusted internal process, add `compose.indexing.yml` too:

```sh
docker compose --env-file .env -f docker-compose.yml -f compose.ai-qdrant.yml -f compose.indexing.yml up -d --build
```

From the deployment root add `-f 9drive/compose.indexing.yml` after the Qdrant overlay. The overlay sets the backend to `AI_VECTOR_INDEXING_MODE=dedicated` and starts `vector-indexer` from the same AI-enabled backend image. The indexer only synchronizes MySQL-derived vectors into Qdrant: it exposes no HTTP or worker API, publishes no ports, and attaches only to private internal networks for MySQL and Qdrant. It needs database and Qdrant credentials; never distribute it to external worker hosts or expose it outside the project. Keep `AI_ENABLED=true`, the vector profile variables and `VIDEO_FACE_ANALYSIS_ENABLED` consistent between backend and indexer. If the indexer stops, pending writes remain in MySQL; restore it or remove the overlay and restart the backend to resume inline sync. Keep the backend in `dedicated` mode while the indexer runs so only one process performs sync.

`AI_VECTOR_SPACES` is a JSON array of 1–32 profiles, e.g.:

```json
[
  {"task":"image.embedding","modelId":"xenova/clip-vit-base-patch32","modelRevision":"quantized-6b7c52","dimension":512},
  {"task":"face.analysis","modelId":"nine-drive/yunet-edgeface-s-gamma","modelRevision":"yunet23mar-edgeface-s-gamma-v1","dimension":512}
]
```

Each exact, case-sensitive task/model/revision has one allowed dimension (1–2048 for images, exactly 512 for the face grant above). Different tuples including dimension use separate cosine collections. Never reuse a revision for a different pipeline. Unconfigured image profiles remain in MySQL only. Invalid face grants and malformed face results are rejected, not partially indexed. `AI_VECTOR_INDEXING_MODE` accepts `embedded` (default, inline in the backend) or `dedicated` (backend routes only; run the indexer overlay). A missing key, unknown mode or invalid vector configuration disables this optional backend module and logs `ai_vector_invalid_configuration` without configuration values; the dedicated indexer fails to start until configuration is valid.

Each owner-admin separately opts into image and face indexing. This covers existing and future results, not inference. Revocation blocks search immediately. To erase derived copies, withdraw both permissions for all owners, wait for healthy status and zero pending jobs, then stop the overlay. Stopping alone does not erase the volume.

## Internal API

Use an owner-admin JWT at `/system/ai/vector` (`/api/system/ai/vector` through nginx). Responses are private and no-store.

- `GET /policy`, `PUT /policy`: send both flags, e.g. `{"image":true,"face":false}`.
- `GET /status`: inspect health, pending cleanup, failed jobs, acknowledged jobs and points. Counts can outlive connectivity.
- `POST /search`: `{"jobId":"<owned job UUID>","slot":0,"limit":10}`. Use slot 0 for images or 0–15 for faces. Limit 1–100. Scores are descending cosine similarity, not identity probabilities. Invalid or inaccessible references return 404; unavailable index returns 503.

## Reconciliation and recovery

MySQL tracks pending writes and revalidates results before returning matches. Trash, deleted results and lost permissions exclude stale points even before cleanup. After an outage allow the scanner to catch up.

To rebuild, stop all writers, switch Qdrant to a **fresh empty volume** and restart writers with unchanged settings and MySQL. Missing collections reset checkpoints; emptying a collection in place does not. Removing a profile retires its collection. Never delete MySQL or use `down -v`.

Test in an isolated stack with `bash e2e/run.sh vector` or `bash e2e/run.sh people`. These use synthetic vectors and do not run a recognizer.
