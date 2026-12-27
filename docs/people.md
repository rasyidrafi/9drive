# Private People groups

People groups observations for one owner-admin. It does not infer names or expose groups on shares.

## Fresh installation

1. Start with empty storage. Apply the application's Prisma migrations and use a fresh private [Qdrant overlay](vector-index.md). The migration refuses to overwrite existing People decisions. There is no face-data importer. Use the same application release and vector profiles on all replicas.
2. Build the frontend and API with `AI_ENABLED=true`. Enable the vector overlay and `AI_PEOPLE_ENABLED=true`. Configure exactly the face tuple in the vector example. The overlay sets 2 GiB ceilings for Qdrant and the backend; check that these limits fit the host and other API work.
3. Prepare the [verified CPU worker](../worker/examples/real_models/FACE_MODELS.md) and the exact [protocol grant](../contracts/worker/v2/AI.md). The release needs a trusted, reproducible export and an approved fixture comparison. Do not install weights from an arbitrary ONNX mirror. Run one face job at a time with two intra-op threads, one inter-op thread, and a 2 GiB memory limit.
4. The owner-admin must authorize a worker, consent to face analysis, enable biometric indexing and turn on People separately. For ongoing discovery, opt into automatic analysis on new uploads. Videos require `VIDEO_FACE_ANALYSIS_ENABLED=true` and their own explicit consent. Image embeddings are independent and optional.

## Decisions and corrections

One isolated observation waits under **Unassigned**. An exceptional reciprocal pair can appear as a candidate. Three independent, mutually consistent sources can establish an unnamed album. Multiple frames of one file are not independent. Preview digests and capture times suppress copies and short bursts; without provenance, independent crops or edited copies can still be mistaken for different sources. Co-visible tracks cannot automatically represent one person. Names are optional.

The [built-in policy](../backend/src/modules/ai/people/policy.ts) uses heuristic cosine gates: 0.62 for plausible competition, 0.76 for placement, 0.82 for core creation, 0.85 for stronger low-quality support, 0.90 for merging, 0.94 for provisional pairing, and a 0.06 margin. These are **not** measured probabilities. The exact pipeline revision binds YuNet 2023mar, the pinned EdgeFace-S GAMMA checkpoint and export contract, stripped WebP previews up to 1536 px, temporal selection of up to four frames, five-point non-reflective alignment, RGB 112×112 FP32 normalization, tracking and 512-D L2 output. Change the revision and collection if any of these change. Policy and matcher versions instead schedule reevaluation without inference.

Manual decisions take precedence. Only eligible confirmations and automatic cores supply positive evidence. Suggestions and peripheral assignments never extend a core. Each identity uses at most 12 diverse positive and 12 sampled negative references, with all explicit vetoes enforced separately. A move confirms the destination and rejects the prior assignment. Split removes selected members and rejects the former association. Dismissal does not erase rejections. Hiding an album suppresses it in ordinary views and Review; it does not erase examples. **Review** compares two plausible identities or asks about otherwise mergeable albums with conflicting names. **Keep separate** records a veto. Edits cover up to 100 selected faces.

Automatic merging requires independent, coherent support in both directions and no contradictory decisions. The latest operation, including an automatic merge, can be undone if it still has a safe inverse. History retains up to 20 operations, not vectors or crops. Undo separates restored albums, preserves newer manual decisions and detaches later automatic additions for reevaluation. A 409 means refresh before acting. An unavailable inverse does not permit overwriting a newer edit.

MySQL `ai_jobs.result` is authoritative. The normalized People tables reference source generations, memberships, vetoes, questions, operation history and queue items. Qdrant holds derived vectors. Background work ingests up to 32 jobs, reconciles up to 128 face IDs or matches up to eight targets per owner batch. Each follow-up is bounded to 32 neighbors and two passes. Large edits schedule a paged sweep. Interactive views and whole-merge validation still load owner metadata, not all embeddings.

If peripheral members fill four 64-hit search pages, the matcher checks a bounded set of canonical references instead (up to 24 identities and 128 other decision-bearing observations). It checks competing identities from both albums’ representatives before merging. An incomplete search or exhausted observation cache defers the decision rather than assuming no competition. More independent evidence or a correction can trigger another pass.

## Recovery

- Retry schedules evaluation, not inference. During [Qdrant recovery](vector-index.md#reconciliation-and-recovery) manual edits still work. Recover decisions from MySQL, not the index.
- Trash excludes faces until restore. Reprocessing or erasing results invalidates previous observations. Permanent deletion removes the source.
- Withdrawing indexing blocks reads and grouping; disabling grouping preserves decisions. **Delete People data** clears groups, decisions, undo and progress, not originals, analysis results, the vector index or backups. Erase separately before removing the overlay.
- A cutover is a separate operation. First confirm the environment, owner, writers, database, index volumes, originals, other AI results and backups. Obtain explicit authorization for the exact scope. Prefer derived face data only; never assume a reupload is possible. Stop writers before an authorized cutover and start only a coherent release on clean matching state. No deployment or destructive command is part of these checks.

## Internal API

Authenticated active owner-admin only. Prefix `/system/ai/people` (`/api/system/ai/people` via nginx). Private, no-store. All writes require the last read integer `revision`, return `{revision}`, and never accept an owner ID. No result vectors, raw boxes or worker credentials are returned.

| Method | Path | Input / result |
|---|---|---|
| GET | `/availability` | Installation probe for navigation; 404 if not mounted. |
| GET | `/status` | Consent, revision, worker and index health, progress, review count, named-album questions, history and actual undo availability or conflict. |
| PUT | `/policy` | `{enabled,revision}`. Both permissions must be in effect for normal operations. |
| POST | `/retry`, `/reset` | `{revision}`. Reset also works when blocked by indexing withdrawal. |
| GET | `/people` | `hidden=0\|1`, `offset`, `limit` (1–100). Returns `{items,total,revision}`. |
| POST | `/people/search` | Same paging parameters, with `{q}` in the body to keep names out of URLs. |
| GET | `/faces` | `view=unassigned\|review\|person`, `personId` for person, `offset`, `limit`. Person paging counts distinct files and returns their grouped observations. |
| GET | `/faces/:id/thumbnail` | Private WebP crop, with eligibility checked before and after. See the thumbnail cache notes below. |
| POST | `/actions` | `{revision,action}`. See [action types](../backend/src/modules/ai/people/types.ts) and [strict validation](../backend/src/modules/ai/people/actions.ts). |

### Face thumbnail delivery

When People is enabled, the API prepares missing crops in background batches of four, including existing observations. Interactive requests can join the same work or generate a missing crop immediately. Concurrent faces on the same source generation share frame reconstruction; each face uses its exact saved frame digest and box. The API limits concurrent source and crop work to 32 flights each (`429 THUMBNAIL_BUSY` on overload).

`ai_people_thumbnails` holds one WebP (up to 192 × 192, at most 256 KiB) per owner and observation, separate from list and matching queries. Deleting the observation cascades to the thumbnail. Include these bytes in database storage and backup planning. A restart does not discard completed thumbnails. The API checks eligibility before and after retrieval, verifies the active file and connected account, and checks the provider generation (strong S3 ETag, size and optional VersionId, or Google Drive version, size, MIME and trash state). A valid hit needs metadata but not the original media. Unverifiable sources are not persisted.

The browser prioritizes visible tiles, prefetches nearby tiles and reuses up to 100 versioned observations within a 16 MiB memory budget. Session changes, library invalidation, People reset/disable and face-index withdrawal clear resident URLs. HTTP responses remain private and no-store.

## Reproduction

Run from the app directory, never against live resources:

```sh
bash e2e/run.sh core
bash e2e/run.sh people
```


### Canonical face frames

The API retains only digest-bound, validated face-analysis WebP frames when the provider supplies a stable revision proof. The private cache is scoped to owner, file, source version, provider proof and frame digest. Its limits are 24 hours and 64 MiB per owner, with oldest-first eviction. Source invalidation, erasure, reprocessing and consent revocation purge affected entries. Expired entries are unreadable before the next sweep. A missing or unprovable entry can be reconstructed only if its exact digest matches. No new original copy or provider credentials are shared with inference workers.

`people.grouping` returns a merge proposal, not a decision. If dispatch fails, assigned targets are deferred for five minutes; unassigned targets can still proceed. A valid null result is not a failure. The trusted writer rechecks revision, assignment and evidence before committing.
