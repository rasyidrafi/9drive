# Private People groups

People is an optional owner-admin feature in the AI build. It organizes **face observations** in an owner's photos. It does not infer names, identify people from external sources, train a model, or share groups with invitees. Treat all outputs, corrections, crops, names and backups as sensitive biometric data.

## Enable and use

1. Set up [image workers](core-and-ai.md) and the [Qdrant overlay](vector-index.md) with a valid `face.analysis` space. Keep all replicas on the same database, spaces, calibration configuration, and release. Run the shared Prisma migrations as usual.
2. Set `AI_PEOPLE_ENABLED=true` in the private Compose environment and recreate the backend using the overlay. Build the API and frontend with `AI_ENABLED=true`. `AI_PEOPLE_CALIBRATIONS='[]'` is the safe default. There are **no approved production thresholds** bundled with this release.
3. As the owner-admin, grant the face worker permission and consent to analysis for the chosen jobs. In **Settings → Administration → Machine learning**, enable biometric face indexing under Similarity indexing and separately enable People. Permission to process future uploads is not required for existing results. None of these choices enables the other permissions.
4. Open **People**. With no calibration, face observations appear under **Unassigned** for manual organization. Select faces, then **Create person** or **Move faces**. Names are optional, need not be unique, and are never matching keys. In a group, open a photo to see the full preview and the individual members in that photo. The timeline counts distinct files, not detections. A photo can belong to several groups.
5. **Review** contains ambiguous suggestions. Confirm, reject, choose another person, create a group, or skip. A rejection blocks that exact face–Person combination; it does not identify another person. A move records a rejection of the old group and a confirmation of the destination. A split to Unassigned also prevents the previous automatic assignment from returning. Select up to 100 observations in an edit.
6. Merge keeps the destination ID, name, visibility and valid manual cover. It preserves automatic vs confirmed membership and refuses conflicting rejections, including observations in Trash. Resolve conflicting feedback explicitly before retrying. Hide removes a Person from normal lists and name search, not from matching. Use the hidden view to restore it.
7. **Undo** reverses the last manual change, including bulk changes, split or merge. It is one level, not an audit log. A later manual edit replaces this inverse. Missing or inaccessible source faces can make undo unavailable; never restore a deleted source to resolve a conflict. A stale request returns 409; refresh before deciding again.

## Decisions and calibration

`AI_PEOPLE_CALIBRATIONS` is a JSON array of objects with exactly `modelId`, `modelRevision`, `dimension`, `accept`, `review` and `margin`. Each must refer to one configured face space. Scores are cosine similarities, **not probabilities**. The decision gates require `0 < review < accept ≤ 1` and `0 < margin ≤ 1`. An absent rule disables automatic placement in that space. Duplicate, unknown or malformed rules disable all automatic placement and emit `ai_people_invalid_calibration`. Manual decisions remain available. Do not reuse synthetic fixture thresholds for a real model. See [evaluation protocol](people-evaluation.md) before supplying any real gates. An environment setting is an operator assertion, not evidence of calibration.

The scanner ingests up to 32 completed jobs at a time. Each observation is scoped to its owner, file, job, validated result fingerprint, version, slot, and space. Changed results are treated as new observations, never mapped by slot alone. A repeated detection after analysis may need manual review even if the picture looks identical. A valid new result with no faces is recorded without creating an empty group.

Automatic processing uses up to eight targets per pass and the Phase 3 authenticated, source-revalidated top 100 neighbors. It adds at most 64 directly relevant profile examples from MySQL. The nearest confirmed positive takes precedence over automatic members. Without confirmed references, a candidate must match the weakest member of a fully represented automatic group to avoid transitive chains. A nearby negative reference can block or reduce confidence in automatic placement. Similar negative examples are not a blanket exclusion. A clear winner must beat alternatives and negative evidence by the configured margin. Same-photo conflicts are not silently assigned; weaker evidence may lead to Review. Strong unassigned pairs from different files can bootstrap an unnamed group. Existing groups are not automatically merged. A retained automatic assignment uses the review threshold for stability. Predictions do not become confirmations.

MySQL stores group metadata, assignments, rejection IDs, one inverse edit and progress. Embeddings are read from Phase 2; People does not persist a second set of vectors or crops. The profile is derived on demand from active observations. The background scanner runs at `AI_VECTOR_INTERVAL_MS`, including without Redis. A cursor and per-observation pending flags cover new arrivals; manual feedback, source removal and calibration changes trigger re-evaluation. The writer serializes changes per owner, then checks revision and active inputs again after remote search. No remote call holds a database transaction. Page responses are bounded, but grouping and list projections currently load the owner's assignment metadata in memory, not a precomputed SQL aggregate. Benchmark large collections before enabling broadly.

## Controls and recovery

- The People settings panel reports current grouping and indexing permission, service health, last sync, processed observations, outstanding source jobs plus evaluation targets, review count, and a failed-pass indicator (0 or 1). A pending job can yield zero or multiple observations. **Retry** schedules a fresh evaluation pass; it does not rerun inference or reset feedback.
- While Qdrant is offline, automatic searches retry later. Manual edits, private previews, and existing groups use MySQL and the photo provider. A worker outage only delays results not yet produced. For a lost index follow the [Phase 3 rebuild](vector-index.md#reconciliation-and-recovery); retain the MySQL database. Rebuilding Qdrant cannot recover lost MySQL decisions.
- Moving a file to Trash immediately excludes its faces from active membership, covers and references. Restore can recover still-valid decisions. Reprocessing or deleting results invalidates older observations. Permanent deletion cascades the source row. Cleanup of obsolete undo data is asynchronous. An empty named group may remain. A hidden group is not a deletion.
- Withdrawing indexing blocks People reads and grouping. Withdrawing grouping pauses the feature and preserves saved decisions. Re-enabling the prerequisites resumes eligible work. **Delete People data** deletes the owner's groups, decisions, inverse, and progress and switches grouping off. It does not remove photos, Phase 2 results, or the Phase 3 index. Use the independent controls for those. Erase data before removing the overlay if required. Deletion does not modify prior backups.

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

The synthetic stack includes the Phase 2/3 suite, two admins and an ordinary user, direct HTTP checks and injected geometry in a disposable fixture space. The [real worker setup](../worker/examples/real_models/README.md) exercises existing and new SFace results, authenticated crops and browser editing on desktop and mobile. It deliberately does not calibrate SFace from duplicate fixtures. Neither run establishes real-world false merge, false split or learning improvement.
