# Private People groups

People groups observations for one owner-admin. It does not infer names or expose groups on shares.

## Enable and use

1. Set up [image workers](core-and-ai.md) and the [Qdrant overlay](vector-index.md) with a valid `face.analysis` space. Keep all replicas on the same database, spaces, calibration configuration, and release. Run the shared Prisma migrations as usual.
2. Set `AI_PEOPLE_ENABLED=true` in the private Compose environment and recreate the backend using the overlay. Build the API and frontend with `AI_ENABLED=true`. `AI_PEOPLE_CALIBRATIONS='[]'` is the safe default. There are **no approved production thresholds** bundled with this release.
3. As the owner-admin, grant the face worker permission and consent to analysis for the chosen jobs. In **Settings → Administration → Machine learning**, enable biometric face indexing under Similarity indexing and separately enable People. Permission to process future uploads is not required for existing results. None of these choices enables the other permissions.

Without calibration, organize faces manually under **Unassigned**. Review suggestions before confirming. Rejection blocks one face/group pair; moving rejects the old group. Merge preserves the destination and refuses conflicting rejections. Hide does not stop matching. Edits cover up to 100 faces. Undo reverses only the latest manual edit. Refresh after a 409.

## Decisions and calibration

`AI_PEOPLE_CALIBRATIONS` is a JSON array of objects with exactly `modelId`, `modelRevision`, `dimension`, `accept`, `review` and `margin`. Each must refer to one configured face space. Scores are cosine similarities, **not probabilities**. The decision gates require `0 < review < accept ≤ 1` and `0 < margin ≤ 1`. An absent rule disables automatic placement in that space. Duplicate, unknown or malformed rules disable all automatic placement and emit `ai_people_invalid_calibration`. Manual decisions remain available. Do not reuse synthetic fixture thresholds for a real model. See [evaluation protocol](people-evaluation.md) before supplying any real gates. An environment setting is an operator assertion, not evidence of calibration.

Confirmed examples take precedence. Ambiguous matches go to Review; groups never merge automatically. Reprocessed observations require a fresh evaluation. MySQL stores decisions, not duplicate embeddings or crops. Benchmark large libraries before enabling: projections load assignment metadata in memory.

## Recovery

- Retry schedules evaluation, not inference. During [Qdrant recovery](vector-index.md#reconciliation-and-recovery) manual edits still work. Recover decisions from MySQL, not the index.
- Trash excludes faces until restore. Reprocessing or erasing results invalidates previous observations. Permanent deletion removes the source.
- Withdrawing indexing blocks reads and grouping; disabling grouping preserves decisions. **Delete People data** clears groups, decisions, undo and progress, not originals, analysis results, the vector index or backups. Erase separately before removing the overlay.

## Internal API

Authenticated active owner-admin only. Prefix `/system/ai/people` (`/api/system/ai/people` via nginx). Private, no-store. All writes require the last read integer `revision`, return `{revision}`, and never accept an owner ID. No result vectors, raw boxes or worker credentials are returned.

| Method | Path | Input / result |
|---|---|---|
| GET | `/availability` | Installation probe for navigation; 404 if not mounted. |
| GET | `/status` | Consent, revision, health, progress, undo availability, calibration coverage. |
| PUT | `/policy` | `{enabled,revision}`. Both permissions must be in effect for normal operations. |
| POST | `/retry`, `/reset` | `{revision}`. Reset also works when blocked by indexing withdrawal. |
| GET | `/people` | `hidden=0\|1`, `offset`, `limit` (1–100). Returns `{items,total,revision}`. |
| POST | `/people/search` | Same paging parameters, with `{q}` in the body to keep names out of URLs. |
| GET | `/faces` | `view=unassigned\|review\|person`, `personId` for person, `offset`, `limit`. Person paging counts distinct files and returns their grouped observations. |
| GET | `/faces/:id/thumbnail` | Private in-memory WebP crop, with eligibility checked before and after rendering. |
| POST | `/actions` | `{revision,action}`. See [action types](../backend/src/modules/ai/people/types.ts) and [strict validation](../backend/src/modules/ai/people/actions.ts). |

## Reproduction

Run from the app directory, never against live resources:

```sh
bash e2e/run.sh core
bash e2e/run.sh people
NINE_DRIVE_REAL_MODELS_DIR=/absolute/path/to/models bash e2e/run.sh people-real
```
