# Video Compression and playback policy

Compression replaces the active video. Playback uses that file directly or creates separate renditions. This page describes the agreed policy, not the deployment or backfill status.

## Compression of the active file

Normal Compression runs once per source version. It accepts inputs up to 10 GiB and 3 hours. The output fits within 3840×2160 for landscape or 2160×3840 for portrait, without upscaling, and runs at up to 30 fps without increasing a lower source rate.

Normalized video uses a 2.4 Mbps video-only encoder ceiling with quality-based rate control, not a fixed target, a per-frame limit, or a measured peak acceptance test. Audio and container overhead are separate. Bitstream-preserving operations do not change the video bitrate.

The output must be non-empty and no larger than the active source. Equal size is allowed; there is no minimum percentage saving. Validate duration, frame timing/count, audio, format, and SHA-256; visual similarity is not an acceptance gate. A failed result does not replace the active file. A successful replacement keeps the file ID and marks the new active version as compressed. Do not recompress an active file just to make a rendition.

## Playback cases

Inspect the active object, not its filename or a fixed file-size threshold. **At or below 720p** means the source fits within 1280×720 (landscape) or 720×1280 (portrait). The **1.75 Mbps** cutoff below is the source's measured average **total** bitrate. The **1.55 and 2.4 Mbps** rendition values are **video-only encoder settings**.

| Case | Active source | Who processes it | What 9Drive produces | What the browser plays |
| --- | --- | --- | --- | --- |
| **1. Direct** | At or below 720p; compatible video/audio codecs; fast-start MP4; average total bitrate ≤1.75 Mbps. | No worker serves playback. The Preview worker may inspect the source to confirm direct playback is safe. | No playback file. | The active file directly from S3, using byte ranges as needed. |
| **2. Remux** | At or below 720p; compatible video/audio codecs; average total bitrate ≤1.75 Mbps; the container is not a suitable MP4 or it lacks fast start. | Preview worker on soy-wb. | One fast-start MP4 preview in S3. Copy the tracks without re-encoding; remuxing does not lower the track bitrate. | The remuxed MP4 directly from S3. |
| **3. Encode MP4** | At or below 720p; incompatible video/audio codec **or** average total bitrate >1.75 Mbps. | Preview worker on soy-wb. | One fast-start H.264/AAC MP4 preview in S3, with a 1.55 Mbps video encoder ceiling. **No HLS.** | The encoded MP4 directly from S3. |
| **4. HLS with top-track copy** | Above 720p; Compression result is published; the eligible top track needs no downscale and passes the compatibility, segment-size, keyframe-spacing, and tier-alignment checks. | Preview worker on soy-wb. | Encode the 720p tier with a 1.55 Mbps video ceiling. Package the top track without re-encoding it. Store the HLS playlists and segments in S3. | HLS segments for the selected tier directly from S3. |
| **5. HLS with both tiers encoded** | Above 720p; Compression result is published; the top track cannot be copied. | Preview worker on soy-wb. | Encode the 720p tier with a 1.55 Mbps video ceiling and the top tier up to 1080p with a 2.4 Mbps video ceiling. Store the HLS playlists and segments in S3. | HLS segments for the selected tier directly from S3. |

No source within the 720p box gets HLS. Above that box, publishing the Compression result makes it eligible for HLS, without another source bitrate threshold. The copy checks decide **how** to build the top tier, not **whether** to build HLS. Keep the source dimensions for the top tier if they fit the 1080p box; otherwise downscale to fit. Do not upscale. Encoded renditions cap video at 30 fps without raising lower rates, use 128 kbps AAC when audio is encoded, and use aligned, nominal four-second fMP4 segments for HLS.

## Storage and player behavior

MP4 previews, playlists, and segments are ordinary private S3 objects managed by 9Drive. They do not appear as separate Drive files and never replace the active video. 9Drive authorizes the request and issues short-lived S3 access; the browser reads the media bytes from Filen S3, not through Ono. For private HLS, the player starts verified reads of the selected tier’s initialization file and starting segment while the HLS engine loads. After startup, the player can read one upcoming segment in parallel with the current request. Prefetch is bounded, reuses verified bytes, and abandons unused reads on a seek, tier change, or close. A failed demanded signed read can use the checked redirect for the same rendition. A slow transfer is not restarted just because its speculative deadline passed.

## Playback readiness

A video is playable in Preview only when it has a usable source for its case:

- **Case 1:** the active file is confirmed safe for direct playback.
- **Cases 2–3:** the required MP4 preview is published and usable.
- **Cases 4–5:** at least one HLS tier is published and playable. A job in progress or unpublished segments are not enough.

Until then, block playback for every quality, **including manual Original**. The player must not request the active file's video bytes as a fallback. Show **“Video is preparing”** while the job is queued or running, and a clear failed or unavailable state if preparation cannot finish. This is a Preview rule, not a change to separate file download permissions.

Once eligible, start at the highest available tier up to 1080p. 720p and Original are manual selections when available; there is no Auto mode. Preserve the playback position when switching. **Original** means the active stored file, not a backup from before Compression.

## Workers and job triggers

- **Compression worker:** processes the active file for replacement. It does not make MP4 previews or HLS.
- **Preview worker:** the direct transfer worker on soy-wb (`9drive-ono-transfer.service`) executes `video.rendition` jobs. It inspects the source, remuxes, packages or encodes as needed, and transfers media directly between its scratch space and S3. A published rendition does not get regenerated on every Play.
- **Ono:** queues and dispatches jobs, coordinates publication, and authorizes playback. It neither encodes nor relays video bytes.

A **Preview job** triggers processing, not an audit note or the compressed marker by itself. Once this policy is enabled, normal Compression publication attempts to queue a Preview job at background priority after commit. When a user opens Preview for a video that is not ready, promote its existing queued job to the highest foreground preview priority. If there is no job and the source can be processed, enqueue exactly one job at that priority. Leave an already running job running; do not restart or duplicate it. Starting a worker does not automatically scan the old library. Renditions are bound to the current source version and playback policy; old ladders are not reused for the new policy. No bulk migration or automatic recompression is required.
