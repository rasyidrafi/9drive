# Private People groups

People groups observations for one owner-admin. A **cluster** is local to one face profile; an **identity** is an owner-curated link across clusters. People does not infer names, compare embeddings across profiles or expose groups on shares.

## Fresh installation

1. Start with empty storage. Apply the application's Prisma migrations and use a fresh private [Qdrant overlay](vector-index.md). Use the same application release and profile descriptors on all replicas.
2. Build the frontend and API with `AI_ENABLED=true`. Enable the vector overlay and `AI_PEOPLE_ENABLED=true`. Use a Face profile with an approved People policy. A Face profile without that policy does not enter grouping or block another profile's work. The overlay sets 2 GiB ceilings for Qdrant and the backend; check that these limits fit the host and other API work.
3. Prepare the [verified CPU worker](../worker/examples/real_models/FACE_MODELS.md) and the exact [protocol grant](../contracts/worker/v2/AI.md). The release needs a trusted, reproducible export and an approved fixture comparison. Do not install weights from an arbitrary ONNX mirror. Run one face job at a time with two intra-op threads, one inter-op thread, and a 2 GiB memory limit.
4. The owner-admin must authorize a worker, consent to face analysis, enable biometric indexing and turn on People separately. For ongoing discovery, opt into automatic analysis on new uploads. Videos require `VIDEO_FACE_ANALYSIS_ENABLED=true` and their own explicit consent. Image embeddings are independent and optional.

## Decisions and corrections

- **All** (`mode=unified`) shows linked identities plus unlinked clusters. If one cluster contains files 1, 2, 3 and another contains 3, 4, linking both to the same identity yields four unique files. The overlapping file retains both observations and their profile provenance. **By profile** (`mode=byProfile`) shows the source clusters separately.
- Link a cluster explicitly to an existing identity or create a new one. Equal names do not imply a link. Unlinking detaches the whole cluster, not its observations or local decisions. A link attaches the live cluster, so later eligible members appear under the linked identity. Name, visibility and manual cover belong to the identity, not to each profile.
- Links are not positive evidence. Matching, local merge, split, move and keep-separate decisions are profile-scoped. Do not use a link to bypass a local veto. Moving or merging observations must not silently join different identities.

One isolated observation waits under **Unassigned**. A pair of independent sources can appear as a candidate. Three independent, mutually consistent sources can establish an unnamed album. Multiple frames of one file are not independent. Preview digests and capture times suppress copies and short bursts; without provenance, independent crops or edited copies can still be mistaken for different sources. Co-visible tracks cannot automatically represent one person. Names are optional.

**People Engine V3.** For scopes of up to 2,048 observations the processing worker groups unassigned EdgeFace observations using agglomerative average linkage (mean cross-pair cosine ≥0.42). No vector profile or inference revision changes. Scores are not probabilities. The worker starts with anonymous nodes, computes an exact pair matrix and returns ordered joins. Fixed nodes represent pre-existing albums via independent core or confirmed representatives. A join cannot bridge two existing albums or combine co-visible observations. Rejected, skipped, confirmed and very low quality (<0.25) unassigned faces are excluded. Published groups require independent evidence. Two independent sources remain provisional until a third joins. Ambiguous unmatched observations near two full albums (both ≥0.36, difference <0.06) can appear in Review. The coordinator validates the snapshot, join indices, score, constraints and current index before publication. Existing album merge work remains separately guarded. Larger scopes use the previous bounded retrieval matcher instead of truncating the gallery.

The [built-in policy](../backend/src/modules/ai/people/policy.ts) uses heuristic cosine gates: 0.62 for plausible competition, 0.76 for placement, 0.82 for core creation, 0.85 for stronger low-quality support, 0.90 for merging, 0.94 for provisional pairing, and a 0.06 margin. These are **not** measured probabilities. The exact pipeline revision binds YuNet 2023mar, the pinned EdgeFace-S GAMMA checkpoint and export contract, stripped WebP previews up to 1536 px, temporal selection of up to four frames, five-point non-reflective alignment, RGB 112×112 FP32 normalization, tracking and 512-D L2 output. Change the revision and collection if any of these change. Policy and matcher versions instead schedule reevaluation without inference.

Manual decisions take precedence. Only eligible confirmations and automatic cores supply positive evidence. Suggestions and peripheral assignments never extend a core. Each local cluster uses at most 12 diverse positive and 12 sampled negative references, with all explicit vetoes enforced separately. A move confirms the destination and rejects the prior assignment. Split removes selected members and rejects the former association. Dismissal does not erase rejections. Hiding an identity suppresses it in ordinary views and Review; it does not erase examples. **Review** compares plausible local cluster assignments or asks about otherwise mergeable clusters. **Keep separate** records a local veto. Edits cover up to 100 selected faces.

Automatic merging requires independent, coherent support in both directions and no contradictory decisions. The latest operation, including an automatic merge, can be undone if it still has a safe inverse. History retains up to 20 operations, not vectors or crops. Undo separates restored albums, preserves newer manual decisions and detaches later automatic additions for reevaluation. A 409 means refresh before acting. An unavailable inverse does not permit overwriting a newer edit.

In **File details → AI results**, **Ignore face** detaches just that sampled appearance and excludes it from grouping. **Restore** returns it to Unassigned, not to the old person. **Assign Face** edits the selected appearance only. Historical tracks store an embedding for just the original representative. If that observation is isolated, the other appearances keep their current assignments and remain manually editable; they do not borrow its embedding for future matching.

MySQL published results and People decisions are authoritative. Observations reference a result generation and a profile, not a mutable job attempt. Qdrant holds derived vectors. Background work is bounded and scoped to one owner and profile. A failed or offline profile is not similarity evidence for another profile.

If peripheral members fill four 64-hit search pages, the matcher checks a bounded set of canonical references instead (up to 24 local clusters and 128 other decision-bearing observations). It checks competing clusters from both sets of representatives before merging. An incomplete search or exhausted observation cache defers the decision rather than assuming no competition. More independent evidence or a correction can trigger another pass.

## Recovery

- Retry schedules grouping evaluation, not inference. Changing the upload default or uninstalling its worker does not erase historical groups, names or links. Read eligible decisions from MySQL, not the index; grouping work that needs vectors waits during [Qdrant recovery](vector-index.md#reconciliation-and-recovery).
- Trash excludes faces until restore. Reprocessing or erasing results invalidates previous observations. Permanent deletion removes the source.
- Withdrawing indexing blocks People reads and grouping; disabling People preserves decisions. Resetting one profile affects its observations, clusters and associated links/decisions, not its inference results or unrelated profiles. **Delete People data** clears identities, clusters, decisions, undo and progress, not originals, analysis results, the vector index or backups. Erase separately before removing the overlay.

## Internal API

Authenticated active owner-admin only. Prefix `/system/ai/people` (`/api/system/ai/people` via nginx). Private, no-store. All writes require the last read integer `revision`, return `{revision}`, and never accept an owner ID. No result vectors, raw boxes or worker credentials are returned. For a consistent paged view, use the first page’s `revision` on subsequent requests. On `409`, restart paging from the first page.

| Method | Path | Input / result |
|---|---|---|
| GET | `/availability` | Installation probe for navigation; 404 if not mounted. |
| GET | `/status` | Consent, revision, worker and index health, progress, review count, named-album questions, history and actual undo availability or conflict. |
| PUT | `/policy` | `{enabled,revision}`. Both permissions must be in effect for normal operations. |
| POST | `/retry`, `/reset` | `{revision,scope:"profile",profileId}` or an explicit all-profile scope. Reset also works when blocked by indexing withdrawal. |
| GET | `/people` | `mode=unified\|byProfile` (default `unified`), `profileId` (required for `byProfile`), `hidden=0\|1`, `offset`, `limit` (1–100), optional `revision`. Returns `{items,total,revision}`. Cards distinguish `kind: "identity"` from `kind: "cluster"`. |
| POST | `/people/search` | Same paging parameters, with `{q}` in the body to keep names out of URLs. |
| GET | `/faces` | `view=person\|identity\|review\|unassigned`, `offset`, `limit`, optional `profileId` and `revision`. Supply `personId` as the cluster ID for `person` or the identity ID for `identity`. Albums default to distinct-file paging: `total` counts media and all matching observations for each page file are returned. With `frames=1`, albums page individual observations instead and `total` counts observations. Both album modes include `frameTotal` (the full matching observation count); `person.photoCount` remains the full distinct media count. Frame observations include `fileIndex`, the zero-based position of their file in the complete distinct media ordering, and may include `timestampMs` when trustworthy saved detection and frame timing are available. The `files` array contains one gallery metadata row per distinct file represented on the page, in observation order. Each observation's `personId` is its owning cluster ID. Queue responses omit `files` and do not accept `frames`; clients must tolerate optional fields being absent from older servers. |
| GET | `/faces/:id/thumbnail` | Private WebP crop, with eligibility checked before and after. See the thumbnail cache notes below. |
| POST | `/actions` | `{revision,action}`. Link with `{type:"link",clusterId,identityId}`; unlink with `{type:"unlink",clusterId}` (`revealHidden:true` explicitly allows revealing a hidden cluster). See the [action contract](../backend/src/modules/ai/people/identity-contract.ts). |
| POST | `/link-preview` | `{revision,clusterId,identityId}` previews a visible cluster linking to a visible identity (including a detached one). Returns `{revision,sourceFiles,targetFiles,overlap,uniqueFiles,conflict}` for distinct live files; `conflict` includes existing links, same-profile vetoes, and co-visible faces. Hidden or unavailable selections are not disclosed. Preview does not write anything; `/actions` rechecks the link. |
| POST | `/detached/search` | `{q,offset,limit,revision?}` lists identities with no linked cluster, including hidden or unnamed ones. A cluster with only trashed photos still counts as linked. Returns `{revision,total,items:[{id,name,hidden}]}`. |
| POST | `/faces/:id/frame-action` | Edit one saved appearance by zero-based `frameIndex` and People `revision`: `ignore`, `restore`, `unassign`, `move` with `personId`, or `create` with optional `name`. Returns the new revision. |
| POST | `/detached/delete` | `{revision,identityId}` permanently deletes an identity only while it is still detached, and discards its undo history. Returns the new `{revision}`; refresh on a 409. A detached, nonhidden identity can instead be linked by ID through `/actions`. |

### Face thumbnail delivery

When People is enabled, the API prepares missing crops in background batches of four, including existing observations. Interactive requests can join the same work or generate a missing crop immediately. Concurrent faces on the same source generation share frame reconstruction; each face uses its exact saved frame digest and box. Drawer requests may specify `?frame=N`; when that frame is not the stored crop for the row, it is rendered without replacing that crop. The API limits concurrent source and crop work to 32 flights each (`429 THUMBNAIL_BUSY` on overload).

`ai_people_thumbnails` holds one WebP (up to 192 × 192, at most 256 KiB) per owner and observation, separate from list and matching queries. Deleting the observation cascades to the thumbnail. Include these bytes in database storage and backup planning. A restart does not discard completed thumbnails. The API checks eligibility before and after retrieval and verifies the local active file, connected account, source version and crop identity. A valid persisted hit makes no provider request. External deletion or replacement can therefore leave a stale thumbnail until local synchronization or invalidation updates its state. Opening detail detects missing files but does not mutate lists or detect every replacement. New persistent crops normally require matching provider generation proofs before and after rendering (strong S3 ETag, size and optional VersionId, or Google Drive version, size, MIME and trash state). For S3 objects up to 16 MiB with a stored SHA-256, the API can instead verify the complete object against that digest. Split video observations use this check directly. When compression has changed the pixels, only the exact unexpired WebP matching the authorized observation’s saved digest can substitute for reconstructing that frame. The file version, source digest and observation are checked again before persistence. Unverifiable sources are not persisted.

The browser prioritizes visible tiles, prefetches nearby tiles and reuses up to 100 versioned observations within a 16 MiB memory budget. Session changes, library invalidation, People reset/disable and face-index withdrawal clear resident URLs. HTTP responses remain private and no-store.

## Reproduction

Run from the app directory, never against live resources:

```sh
bash e2e/run.sh core
bash e2e/run.sh people
```


### Canonical face frames

The API retains only digest-bound, validated face-analysis WebP frames when the provider supplies a stable revision proof. The private cache is scoped to owner, file, source version, provider proof and frame digest. Its limits are 24 hours and 64 MiB per owner, with oldest-first eviction. Source invalidation, erasure, reprocessing and consent revocation purge affected entries. Expired entries are unreadable before the next sweep. A missing or unprovable entry can be reconstructed only if its exact digest matches. No new original copy or provider credentials are shared with inference workers.

`people.grouping` returns a scoped linkage trace or merge proposal, not a decision. Upgrade processing workers alongside the API. It receives no names or cross-profile identity links. If dispatch fails, assigned targets are deferred for five minutes; a failed linkage batch keeps its pending work for retry. A valid null pairing is not a failure. The trusted writer rechecks the snapshot, assignment and evidence before committing.
