# Job output durability audit

A deployment, renderer build, worker lease, retry, queue priority or timestamp must not invalidate a published output. Keep three concepts separate: an owner/file-scoped input snapshot, the execution contract pinned to a job, and the published reference to immutable output bytes. Only replacement of the underlying source, an explicit output replacement or a lifecycle action such as deletion or consent withdrawal should remove a valid reference. Do not use completed job records as the only durable reference to a published asset.

| Path | What is already durable | Recompute or loss trigger to remove |
| --- | --- | --- |
| People crops (`ai/people-thumbnail-cache.ts`, `ai/people-crop-transfer.ts`) | Current crop key uses owner, file, source, frame digest and exact geometry. Matching stored crops survive the replacement transaction. Reads recheck live observation, source and consent. | An observation can be published before its pixels are durable. The exact canvases in `ai/canonical-preview.ts` are now staged even without a provider validator. The 24-hour expiry and cache quota apply only to unreferenced frames. The bound manifest and exact WebPs commit together. Retryable jobs and nonretired publications retain them, including alternate observations; the original crop format is unchanged. Existing sources with no surviving frame may still need targeted recovery. |
| Automatic thumbnails (`media/delivery.ts`, `media/storage.ts`) | Completion records atomically publish a blob reference. Source identity excludes filename, path, ordinary timestamps and deployment revision. | Delivery and backfill reuse an existing completion for the same owner, source and output role, independently of execution `profileVersion`. Delivery checks available completed blobs before repairing; the active execution status still governs terminal failure. Physical blob loss uses the existing guarded repair flow. |
| Playback renditions (`renditions/queue.ts`, `renditions/cleanup.ts`) | Artifacts are atomically published with fsync. Exact in-flight work coalesces. | Tiers and storyboard settings apply only to new renders; neither changes the published slot. This preserves the standard existing output identity. Disk-pressure and retention eviction remain a separate capacity policy; retaining all encodes would require durable storage provisioned for their full volume. |
| AI results, vector index and compression (`ai/result-publication.ts`, `ai/profiles.ts`, `compression/publication.ts`) | AI results have durable rows and pinned execution provenance. Compression publishes the verified new object transactionally. | Retirement excludes previous AI results and vector scope by policy; it is not an ordinary deployment invalidation. Keep searchable/published data or run a separately authorized migration when intentionally changing that policy; don't re-label old outputs to match a new model. |
| Upload hash (`uploads/content-verification.ts`) | A verified SHA-256 is persisted on the file and gates subsequent content identity. | A blank gateway ETag must not block a valid upload with a matching pending SHA-256, or be treated as proof of any bytes. Independently verify the claimed full content and retain owner/version publication checks. |

## Regression scenarios

- Restart all services and deploy the same contracts: the same authorized ready references return the same output without dispatching a worker.
- Change a scheduler policy or a renderer configuration: an already published artifact still serves; only explicitly requested new work uses the new settings.
- Stop workers and expire temporary caches between inference and crop generation: the exact frames or completed crops still serve without downloading, decoding or running inference again.
- Retry an interrupted publication: one reference becomes visible; no second job can overwrite a newer result or publish for a removed source.
- Change source bytes, withdraw consent, move ownership or delete a file: old data never leaks via a ready read. Verify that cleanup deletes the right data and does not queue regeneration of a revoked asset.

Corrupt, unsupported, revoked or unowned inputs must not be published as successful. Process valid inputs with missing incidental metadata using an independent proof of their bytes; report permanent failures separately from retryable infrastructure failures.

## Operational limits

- Referenced People canvases are retained outside the transient owner quota. Monitor their size together with published results. A version that predates reference-aware cleanup can evict them; do not treat downgrade as a canvas-preserving rollback.
- A retry of a valid face manifest can replay verified bytes without contacting the provider. Concurrent initial requests to the same API process share a render, and the database lease fence prevents another attempt from replacing the manifest.
- Rendition eviction still applies to actual age, owner quota and disk pressure. The production rollout reuses the existing default `720,1080` / no-storyboard slot; a prior deployment with nonstandard settings may have different on-disk keys.
