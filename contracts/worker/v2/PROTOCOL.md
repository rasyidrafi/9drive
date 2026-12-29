# Worker protocol v2

The OpenAPI contract is [`openapi.json`](./openapi.json). The AI enrollment, task result and consent contract is in [`AI.md`](./AI.md).

## Trusted external recovery (separate coordinator)

The internal Bun recovery client speaks a distinct, pinned-worker protocol, described by [`recovery-openapi.json`](./recovery-openapi.json) and the [recovery operations guide](../../../docs/storage/media-recovery.md). It is not a public v2 namespace, is absent from discovery, and does not add recovery to the processing tasks below or confer an AI grant or generic SDK entitlement. Its dedicated TLS coordinator runs separately from the public API. The configured URL supplies the base path; the coordinator itself mounts `/claim`, `/input`, `/renew`, and `/complete` at its root. A tunnel or proxy may supply a prefix.

Every request carries a pinned processing-worker bearer. All but claim also carry `X-Recovery-Lease`; neither belongs in a URL or log. Claim accepts strict bounded capability descriptors for `image.recovery` and/or `video.recovery`, version 1, profiles and positive safe-integer byte ceilings. It returns 204 when no matching work is pending, otherwise a 200 claim containing `lease`, `task`, `profile`, `recoveryVersion`, numeric `inputBytes`, lowercase SHA-256 `inputDigest`, `maxOutputBytes`, and optionally `mimeType`. There is no heartbeat or job ID. The bridge admits one pending render, waits 15 seconds for a claim, and issues a 60-second renewable lease; the Bun client renews every 10 seconds and aborts on loss.

`GET /input` streams exact source bytes; the client checks length and digest before processing. `POST /renew` returns 204. `POST /complete` sends raw octets with `Content-Type: application/octet-stream` and `X-Recovery-Result`: unpadded base64url JSON `{result, proof?}`. Results are `UNCHANGED`, `UNAVAILABLE` or `NOT_MEDIA` (with a stable uppercase `reason`), `NORMAL` or `REPAIRED` (with `mime`), or `PARTIAL` GIF (with verified coverage). Output-bearing results require `proof` with positive `bytes` and lowercase SHA-256 `digest`; others have an empty body and no proof. Output is capped at input size plus 12 bytes. A 204 completion is not a general publication entitlement: the coordinator checks lease, worker authorization, exact length and digest, source identity and independently computed repair, and the publication transaction rechecks authorization. Remote partial GIF output currently fails independent verification even when partial GIFs are enabled locally. Rejected or stale work must be discarded; do not log media, metadata, tokens or leases.

## Namespaces and discovery

| Namespace | Internal mount | Authentication | Lease header |
|---|---|---|---|
| Media | `/worker/v2/media` | Media worker bearer | `X-Worker-Lease` |
| Compression | `/worker/v2/compression` | Compression worker bearer | `X-Worker-Lease` |
| Processing | `/worker/v2/processing` | Processing worker bearer | `X-Worker-Lease` |
| AI | `/worker/v2/ai` | AI worker session | `X-Worker-Lease` |

Externally prefix these paths with `/api`. Credential planes are separate: worker credentials cannot access another namespace or human admin routes, and human admin credentials cannot access worker routes. AI is optional and unavailable when disabled.

`GET /worker/v2` and `GET /worker/v2/tasks` provide unauthenticated static discovery: `protocolVersion: 2`, namespace entries (`mount`, `auth`, `leaseHeader`, `optional`, `available`), and currently available `{task, namespace}` entries. `namespaces.ai.aiSchemaVersion` is `4`, including when AI is unavailable. This is the AI payload revision, not a transport version. No credentials, owner data or queue state are included. Responses are private and non-cacheable.

All namespaces use `POST /claim` and the lease token returned as `leaseToken` in the `X-Worker-Lease` header on job requests. Do not place proofs in URLs, bodies or logs. Never reuse a lease across attempts.

Every AI bearer request, including session exchange, requires `X-AI-Schema-Version: 4`. Heartbeats use `{"protocolVersion":2,"capabilities":{...}}`, with one additional required top-level field, `"aiSchemaVersion":4`, in the AI namespace only. Capabilities are namespace-specific: media uses `formats` and `concurrency`; compression uses `tasks` and `concurrency`; processing uses the fields below; AI accepts optional `resources` (see [AI.md](AI.md)); enrollment binds its grants. Capabilities cannot add grants. Legacy worker mounts and legacy heartbeat shapes are not supported.

`POST /jobs/{id}/cancel` and `POST /jobs/{id}/retry` require a current lease and `{}`. Both surrender the current attempt, not the owner's job; the backend determines requeue or terminal state. Stop work and discard unpublished outputs when the lease is stale or revoked.

## Processing worker protocol (`/worker/v2/processing`)

Processing workers are native v2 workers. They receive only task-specific parameters and lease-scoped input, and upload raw individual output files into a private per-job workspace. The backend remains the authority for routing, grants, leases, output limits and completion.

### Transport and security

- Base path: `/worker/v2/processing` internally or `/api/worker/v2/processing` through the frontend/nginx. Never configure credentials or leases in a URL, query string, fragment, JSON body or log.
- Production traffic must use HTTPS with certificate/hostname verification. Never follow redirects with a bearer credential; treat a redirect as an error. Disable environment proxies for worker traffic.
- Every request sends `Authorization: Bearer <token>`. Every `/jobs/:id/*` request also sends `X-Worker-Lease: <leaseToken>` from `/claim`. Credentials and leases belong only in these headers. Never log tokens, leases, input bytes, params, results or provider diagnostics.
- JSON requests use `Content-Type: application/json` and are strict, bounded JSON objects (the backend applies a 1 MiB JSON body limit). Successful mutation responses are exactly `{}` with status `200`; errors use stable `{ "code": "...", "message": "..." }` and clients should branch on status/code, never on `message` or raw server diagnostics.
- The processing worker token is a separate credential plane (`processing-worker-bearer`). It is issued by the authenticated owner during trusted registration; it is not a media, compression or AI credential. Revoke a leaked token immediately.
- Processing namespace responses are private and non-cacheable. Output files are raw streams, never multipart, JSON envelopes, archives, local paths or symlinks.

### Owner self service

These are human-authenticated endpoints, not worker-token endpoints. Externally prefix them with `/api`. `GET /me/workers` returns the caller's registry; `?activity=recent` includes recent activity. `GET /me/workers/processing` returns the caller's processing overview and available tasks. `POST /me/workers/processing` accepts `{"name":"trusted renderer","tasks":["image.rendition"],"trusted":true}` and returns `201 {"token":"..."}`; the token is shown once. Names are trimmed and limited to 80 characters; tasks must be unique, available, and nonempty. Store the token securely. `PATCH /me/workers/processing/routing` accepts `{"routing":{"image.rendition":{"mode":"external-only"}}}` and returns the merged routing map. A `specific` rule requires an owned external `workerId`; other modes must omit it. `POST /me/workers/processing/{id}/revoke` accepts `{}` and returns 204; it revokes the credential and cancels affected active processing jobs. `/system/workers` exposes the same owner-scoped registry to administrators. Neither route grants access to another owner's workers.

### Tasks

The processing namespace supports six tasks:

| Task | Notes |
|---|---|
| `image.rendition` | Render image rendition files from the leased input. |
| `video.rendition` | Render video rendition files from the leased input. |
| `video.frame` | Extract the requested frame(s) from the leased video input. |
| `ai.preview` | Generate bounded AI preview files; available only when AI is enabled. |
| `people.thumbnail` | Generate people thumbnail files; available only when AI is enabled. |
| `people.grouping` | Propose scoped People linkage or a merge (not authoritative clustering); available only when AI is enabled. |

Task-specific parameters live in the claimed job's `params` object. Do not put credentials, owner identifiers, raw URLs or unbounded diagnostics in `params`, `resources`, `capabilities` or `result`.

### `POST /heartbeat`

Advertises the worker's available tasks and concurrency and refreshes its freshness window.

Request body:

```json
{
  "protocolVersion": 2,
  "capabilities": {
    "tasks": ["image.rendition"],
    "concurrency": 2,
    "resources": { "cpuPercent": 12.5, "memoryBytes": 536870912, "activeJobs": 1, "hostId": "worker-host" },
    "capabilities": { "tasks": [{ "task": "image.rendition", "inputFormats": ["image/jpeg"], "outputFormats": ["webp"], "maxInputBytes": "67108864" }] }
  }
}
```

- `tasks`: non-empty array of 1–6 unique task names from the list above. Every advertised task must be granted to the worker and currently available (the three AI/people tasks require `AI_ENABLED=true`).
- `concurrency`: integer from `1` through `8`. The worker must not run more than this many leased jobs simultaneously.
- `resources` (optional): JSON object with only these optional fields: `cpuPercent` (finite number 0–100), `memoryBytes`, `memoryLimitBytes`, `gpuMemoryBytes`, `activeJobs` (non-negative integers), and `hostId` (non-empty, at most 128 characters, no whitespace/control characters).
- `capabilities` (optional): Object with a `tasks` array of task descriptors. A descriptor names `task` and can constrain `inputFormats`, `outputFormats`, `encoders`, `maxInputBytes`, `maxStillBytes`, and `maxResolution` (`width`, `height`). Only advertise supported tasks; missing descriptors in a supplied report do not match.

Descriptor matching is conditional on the requirements actually present in the job. Input bytes are checked against `maxInputBytes` and, for an image MIME type, `maxStillBytes`. Format, encoder and resolution checks only apply to supplied job parameters; many rendition jobs do not supply dimensions, encoder or output format. A missing capabilities report uses standard task eligibility, not a resource guarantee. Descriptor concurrency is not a claim limit: the heartbeat's aggregate `concurrency` is. Workers must independently ensure sufficient local scratch for input, output, temporary files and a safety margin for every concurrent slot; skip claims when incapable. These checks are not a global resource scheduler.

Response: `200 {}`. Heartbeats are fresh for **45 seconds**; send at startup and at least every 15 seconds (the SDK sends every 15 seconds). A worker without a fresh heartbeat is ineligible to claim. Heartbeat does not extend an existing lease. Rejected or revoked credentials return `401 PROCESSING_AUTH` with `WWW-Authenticate: Bearer`; tasks outside the worker's grants/availability are also rejected.

### `POST /claim`

Request body: `{}` or `{"maxInputBytes":"67108864"}`. Processing and compression accept this optional decimal-string ceiling (1–19 digits, no leading zeros except `0`); it can only narrow advertised capacity.

Response `200`:

```json
{
  "job": {
    "id": "fb885c72-c2a9-4634-b26c-28606181e8ee",
    "task": "image.rendition",
    "leaseToken": "<opaque-lease>",
    "params": { "width": 1280, "height": 720 },
    "inputBytes": "12345",
    "priority": 3
  }
}
```

No claimable work returns `{"job": null}`. Claim is atomic per worker and enforces both advertised `concurrency` and grants. Each successful claim returns a **120-second lease**; leases never preempt another live lease. `id` is a safe server job identifier (canonical UUID in the current backend), `params` is a task-specific JSON object, and `inputBytes` is a positive decimal string of the exact input byte length (up to JavaScript's safe integer range). Optional `priority` ranges from 0 (background) to 4 (critical); apply aging when waiting for shared host slots. Poll with backoff while idle; never tight-loop.

### `GET /jobs/:id/input`

For `ai.preview`, `params.inputMode` is `full` or `range`, and `params.sizeBytes` is the numeric original size. Only advertise `rangeInput: true` on the `ai.preview` task descriptor if the engine can use random access. Range jobs require this explicit flag; `inputBytes` is the original size but scratch admission charges the bounded 8 MiB transfer budget. A full-input worker cannot claim range jobs.

**Range mode:** send `X-Worker-Lease` and a single inclusive `Range: bytes=start-end` (up to 1 MiB each, 12 reads and 8 MiB total per attempt). Require `206` and the exact `Content-Range: bytes start-end/total` and byte count. Missing or invalid ranges, exhausted budget or an expired producer can return `416`. Never retry as an unrestricted GET. The API independently checks the producer, owner, lease, source revision and route. This endpoint is not the AI inference endpoint.

**Full input:** requires `X-Worker-Lease`. Streams the job's exact input bytes as `application/octet-stream` with `Content-Length` equal to `inputBytes` and no non-identity `Content-Encoding`. Send `Accept-Encoding: identity` and stream to disk with bounded chunks; never buffer an unbounded input in memory. The backend rechecks the lease, worker status and task availability before and during the stream and aborts a stale stream.

- Success: `200` raw input stream.
- `401 PROCESSING_AUTH`: credential/worker revoked or task unavailable; stop the worker and check status.
- `404 NOT_FOUND`: missing/invalid job id or missing input; treat as lease lost.
- `409 LEASE_STALE` (or `409 WORKSPACE_BUSY`): lease/job no longer valid or workspace busy; abort, discard partial input and never upload/complete with that lease.

Verify the received byte count equals `inputBytes`; if the response is truncated, oversized or has a mismatched `Content-Length`/encoding, discard the partial file and report failure only if the lease is still live.

### `PUT /jobs/:id/output/:name`

Requires `X-Worker-Lease`. Uploads one **individual flat file** as a raw streaming request body. `name` must match `[A-Za-z0-9][A-Za-z0-9_.-]{0,190}`; path separators, traversals, hidden names and directories are rejected (`400 VALIDATION_ERROR`).

- `Content-Length` is required and must equal the exact raw byte length of the single file. Do not use `Transfer-Encoding: chunked`, multipart, base64 or a JSON/archive envelope. `Content-Type` is optional metadata (for example `application/octet-stream` or an appropriate media type).
- The server writes to a private temporary file, rechecks the lease, and atomically renames the file into the job workspace. Upload every output before `complete`; output names are independent flat files.
- Output file count and byte limits are enforced per job; video rendition budgets depend on duration and tiers and remain bounded by server hard caps. Video hard ceilings are 16 GiB per file and 32 GiB total, configurable downwards. Other tasks allow 64 files, 1 GiB per file and 4 GiB total. Larger uploads return `413 PROCESSING_OUTPUT_LIMIT`; known oversized `Content-Length`/overflow is bounded and the connection may close. Account for playlists, initialization files, segments, poster and storyboard, not just video streams.
- Responses: `200 {}` on success; `400 VALIDATION_ERROR` for invalid name/Content-Length; `401 PROCESSING_AUTH`; `409 LEASE_STALE` or `409 WORKSPACE_BUSY`; `413 PROCESSING_OUTPUT_LIMIT`.

Stream from the output source with backpressure and do not retry a partial upload under a stale lease. A `401/403/404/409/410` response means the lease is lost: abort, discard remaining work and do not call `complete`/`fail` with that lease.

### `POST /jobs/:id/renew`

Requires `X-Worker-Lease`. Request body is a JSON object with optional measured progress:

```json
{ "progressPercent": 68, "etaSeconds": 39 }
```

- `progressPercent`: optional integer `0..100`.
- `etaSeconds`: optional integer `1..604800`.
- Omit unknown values; both fields may be omitted (`{}`). Values are informational and never authorize a transition.

Success: `200 {}`, extending the lease by up to **120 seconds** from the renewal (never beyond the job's producer lifetime). Renew well before expiry (the SDK renews every 40 seconds and before/after long phases). A stale, expired, revoked or mismatched lease returns `409 LEASE_STALE` (or `401` if the credential/task is revoked); stop work immediately, discard outputs and do not complete or fail with that lease.

### `POST /jobs/:id/complete`

Requires `X-Worker-Lease`. Request body:

```json
{ "result": { "state": "ready", "image": "image.webp" } }
```

- `result` is required and must be a JSON object (task-specific result metadata; never secrets, tokens, local paths or raw media). Requests are bounded to the backend JSON limit.
- All output files must already have been uploaded under this lease. The backend records the result and marks the job completed atomically after rechecking the lease and workspace.
- Success: `200 {}`. Completion is terminal for this lease; stop renewing and do not reuse the lease. A stale or already-finalized lease returns `409 LEASE_STALE`; do not retry with that lease.

#### Consumer artifact contracts

Completion acknowledges transport, **not publication**. The consumer independently checks files and metadata after completion; a 200 response does not guarantee the rendition, frame or proposal was accepted. The following examples show the `result` object, with the named files uploaded individually. They are illustrative, not a substitute for valid encoded media.

* `image.rendition`: `{"state":"ready","image":"image.webp"}` requires a nonempty valid WebP, at most 8 MiB and 1600 px per edge. `{"state":"original"}` has no image. `{"state":"ready"}` and `{"state":"original","image":"image.webp"}` are invalid.
* `video.rendition`: `{"state":"ready","poster":"poster.webp","hls":"master.m3u8"}` requires at least a poster, compatible fast-start MP4 `remux`, or HLS master; `state` is `ready` or `original`. Optional `storyboard` is a VTT naming a WebP sprite via `#xywh=`. Poster is WebP at most 8 MiB/1280 px; VTT at most 64 KiB and sprite WebP at most 4 MiB/1600 px. Remux must be independently verified as compatible fast-start MP4. HLS master starts `#EXTM3U` and names at least one flat `.m3u8` variant after `#EXT-X-STREAM-INF`; each variant starts `#EXTM3U`, contains `#EXT-X-ENDLIST`, and references uploaded flat `.m3u8`, `.mp4` or `.m4s` resources. An `#EXT-X-MAP` URI uses the exact quoted form; other URI-bearing tags are rejected. Playlists are at most 1 MiB each; the video job permits at most 7,300 flat files including non-HLS artifacts (four hours, four-second segments, two tiers). Missing referenced files, paths or external URLs are invalid. Target 720p and 1080p only where supported, never upscale; preserve sub-720p source resolution when rendering is needed. Job tiers are authoritative, hardware selection is worker-local.
* `video.frame`: `{"thumbnail":"thumbnail.webp","poster":"poster.webp"}` requires both valid WebPs, each at most 8 MiB, with maximum edges 384 and 1280 px respectively. A missing poster is invalid.
* `ai.preview`: `{"frames":[{"file":"frame-0.webp","timestampMs":0}]}` requires 1 through the requested maximum distinct flat files, ordered by nondecreasing nonnegative safe-integer timestamps. Each is a valid WebP at most 2 MiB within the requested edge, without EXIF, XMP, ICCP or animation chunks. Duplicate files, descending timestamps or missing files are invalid. The exact encoded bytes are digest-bound; visually identical re-encodings are not substitutes. Inference workers receive bounded verified frames, not originals or provider credentials.
* `people.thumbnail`: upload `thumbnail.webp`, a valid WebP at most 256 KiB and 192 px per edge. `result` can be `{}`; a differently named output is invalid.
* `people.grouping`: input is bounded unnamed evidence from one profile with a `scope` object (`profileId`, `contractDigest`, `policyVersion`, `matcherVersion`, `snapshot`). Upload `proposal.json` containing `{"scope":{…},"pairing":null}` or the same envelope with `"pairing":{"personId":"cluster-id","sourceId":"cluster-id"}` (at most 4096 bytes). Echo the exact scope, including the snapshot. These IDs are local clusters, not user-linked identities. `result` can be `{}`. A null pairing is a valid no-proposal response; a missing file or wrong scope is invalid. The backend rechecks evidence and makes the final decision.
  * `average-linkage-v3` also accepts `{scope,nodes,blocked}` for initial grouping. Each node contains `fixed` and `vectors` (at most 2048 total unit vectors); `blocked` lists incompatible zero-based index pairs. Return `proposal.json` as `{scope,joins}` (≤128 KiB). Each ordered `[keep,remove]` joins live nodes with mean cross-pair cosine ≥0.42, retaining the first index and propagating conflicts. Two fixed nodes never join. No names or file IDs are supplied. This variant requires a matching worker revision; do not translate unknown requests into null proposals.

### `POST /jobs/:id/fail`

Requires `X-Worker-Lease`. Request body: `{}`. Reports that this lease attempt could not produce a valid result; the scheduler owns retry/attempt limits and may assign a fresh workspace later. Never send raw exception text, paths, URLs, media or diagnostics.

Success: `200 {}`; the job records `WORKER_FAILED`. Stale/expired leases return `409 LEASE_STALE`; if the lease is already lost, do not call `fail` (abort and let the scheduler recover the lease).

### Processing timing and shutdown

- **Heartbeat freshness:** 45 seconds. Send at startup and every 15 seconds; a worker with an older heartbeat is not claimable.
- **Lease TTL:** 120 seconds from claim/renew. Never publish or complete after local lease expiry or a lease-lost response.
- **Safe shutdown:** stop claiming new work and stop heartbeat first; allow active jobs a bounded drain, otherwise cancel their handlers, stop renewal, discard partial outputs/input workspaces and let leases expire/recover server-side. Never upload a partial file or complete with a cancelled job's lease. Remove private temporary files.

### Processing errors and SDK behavior

| Status | Typical code | Client action |
|---|---|---|
| `400` | `VALIDATION_ERROR` | Fix request/JSON/name/length; do not repeat malformed request. |
| `401` | `PROCESSING_AUTH` | Stop and check worker token/grants/availability; response includes `WWW-Authenticate: Bearer`. Never log token. |
| `403` | — | Treat as lease/auth loss. |
| `404` | `NOT_FOUND` | Treat as lease lost for a job request; do not retry with old lease. |
| `409` | `LEASE_STALE`, `WORKSPACE_BUSY` | Lease/workspace lost for this attempt; abort and discard output. |
| `410` | — | Lease lost/gone; abort. |
| `413` | `PROCESSING_OUTPUT_LIMIT` | Output exceeds server limits; report failure if lease is still live. |
| `429`/`408`/`5xx` | — | Transient; bounded backoff while respecting lease expiry. |

An independent standard-library Python SDK and worker loop live at [`../../../sdk/python/README.md`](../../../sdk/python/README.md). The SDK requires HTTPS by default, rejects redirects, never logs secrets, streams input/output with exact `Content-Length`, sends heartbeat every 15 seconds, renews every 40 seconds, handles safe shutdown and exposes a simple task-handler example.

## Media namespace

`POST /heartbeat` requires `{"protocolVersion":2,"capabilities":{"formats":["image/jpeg"],"concurrency":1}}`. Concurrency is 1–64; formats are unique and drawn from `image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`, `image/heic`, `image/heif`, `video/mp4`, `video/quicktime`, `video/webm`. Success is 204. `POST /claim` accepts `{}` and returns `{"job":null}` or a job containing `id`, `task` (`image.thumbnail` or `video.thumbnail`), `leaseToken`, `leaseExpiresAt`, `mimeType`, decimal-string `sizeBytes`, and integer `profileVersion`.

With the lease header, `GET /jobs/{id}/input` streams the original; `POST /jobs/{id}/renew` accepts `{}` or measured progress and returns `{"expiresAt":"<ISO timestamp>"}`. `PUT /jobs/{id}/result` sends a raw `image/webp` body, no compression encoding, at most 2,097,152 bytes; successful publication returns 204. `POST /jobs/{id}/fail` requires `{"code":"TEMPORARY"}` where code matches `[A-Z][A-Z0-9_]{0,47}` and returns 204. `cancel` and `retry` accept `{}` and return 204. The server validates the result before publication; never send paths or diagnostics as failure codes.

Thumbnail workers may include `X-9Drive-Dimensions: 1920x1080` on the result to report the original's display dimensions in pixels, after orientation and before thumbnail scaling. Both axes must be integers from 1 to 100,000. Missing or malformed dimensions do not affect thumbnail publication.

## Compression namespace

`POST /heartbeat` requires `{"protocolVersion":2,"capabilities":{"tasks":["image.compress"],"concurrency":1}}`; tasks are `image.compress` and/or `video.compress`, concurrency is 1–4. Success is `200 {}`. `POST /claim` accepts `{}` and returns `{"job":null}` or a job with `id`, `task`, `mimeType`, decimal-string `sizeBytes`, and `leaseToken`. The lease lasts 120 seconds; renew before expiry.

A video worker may advertise `capabilities.capabilities.profiles`, an ordered array of 1–12 `{id,title,description}` objects. IDs are unique lowercase slugs (up to 48 characters); the first ID is `default`. Titles and descriptions are plain text up to 64 and 240 characters respectively. Omission means one default profile. Only advertise available encoders. The server snapshots owner priority and per-worker choices at enqueue. A manual `override: {workerId,profileId}` pins the request to that registered worker, subject to grants and routing. A non-default video claim carries `job.profileId`; never substitute another encoder if it is unavailable. Images use the existing image engine.

When video claim responds with `X-Review-Clip-Seconds: 5`, the worker encodes the first five seconds (or less for shorter videos) of each local input and result as separate H.264 MP4s. After the output upload and before completion, `PUT /jobs/{id}/clip/{side}` with `side` equal to `original` or `output`, the same worker bearer and lease, and a raw `video/mp4` body of at most 4 MiB per side. These are private temporary objects in the source storage account. Review streams only the clips, never the complete video. Discard, replacement and expiry schedule both for deletion. Older workers without clip support must be upgraded to produce playable video reviews.

All job operations require the lease header. `GET /jobs/{id}/input` streams the source and supports HTTP Range. `POST /jobs/{id}/renew` accepts `{}` or `progressPercent` (integer 0–100) and `etaSeconds` (integer 1–604800), and returns `{}`. To upload, first `POST /jobs/{id}/output` with `{"sizeBytes":"12345","mimeType":"image/webp","sha256":"<64 lowercase hex digits>"}`; allowed output types are `image/webp`, `image/avif`, `video/webm`, and `video/mp4` as appropriate to the task. The response gives a decimal-string `offset` and numeric `chunkSize`. Send raw chunks to `PUT /jobs/{id}/output` with `Content-Range: bytes start-end/total`; every chunk must be 16 MiB except the final remainder. Each response gives the acknowledged decimal-string `offset`. Resume from that offset, not from an assumed write. `POST /jobs/{id}/complete` accepts `{"normalized":false}` (field defaults false) and hands off the uploaded output. `POST /jobs/{id}/skip` accepts `{"reason":"unsupported"}` or `{"reason":"insufficient"}`, with an optional stable `detail` code; `POST /jobs/{id}/fail`, `/cancel`, and `/retry` accept `{}`. These mutations return `{}`.

Skip details are restricted to the stable codes in `backend/src/modules/compression/skip.ts`; arbitrary error messages or provider diagnostics must not be sent. Normalization may report `INVALID_CONTAINER`, `RECOVERY_FAILED`, `DECODE_FAILED`, `RESOURCE_LIMIT_EXCEEDED`, or `INSUFFICIENT_DISK_SPACE`. Older workers and history may use `NORMALIZATION_FAILED` or omit the detail. For `insufficient`, the stored reason remains `INSUFFICIENT_SAVINGS` regardless of detail.

Normalized video outputs (`normalized: true`) follow the owner’s queued publication mode. Advertise the actual output MIME and encoders. Accepted pairs are AV1/Opus in WebM and H.264 (`avc1`) or HEVC (`hvc1`) with AAC in fast-start MP4. Audio is required exactly when present on the source. The encoder is responsible for output quality and the declared digest. The API does not re-decode or rehash the uploaded media. Non-normalized preservation rules are unchanged.

## Operations note

When the claim response includes `X-Compression-Stages: 1`, renewals may additionally include `stage`. Use `{"name":"download","bytes":1024,"bytesPerSecond":512}` for download, remuxing or upload, omitting speed when unavailable. Report bytes written locally for download, bytes read through the repaired stream on the first probe for remuxing, or bytes acknowledged by the provider for upload. Remuxing progress uses the original input size as its total. For other stages send just `name`: `processing`, `encoding`, `hashing` or `finishing`. The jobs panel shows stage-specific percentages and ETAs, not whole-job estimates. Samples are ephemeral per API process, scoped to the lease and expire after 35 seconds. Legacy workers may omit them.

### S3-first worker transfers

All authorized workers use the same transfer policy. No trust tier, host list or worker-specific feature flag is required. Registration consent, task grants, user and source scope, and lease validation are still required. Presigned capabilities are HTTPS-only and expire within 90 seconds or the remaining lease at issuance, whichever is shorter. In-flight transfers may outlive expiry.

Media and processing workers may send `X-9Drive-Input: s3` on the ordinary input GET. A response carrying that header with value `s3` is JSON `{url, etag?}` rather than the source. Fetch that URL without API credentials, cookies or redirects. Use the original requested Range and `If-Match` if supplied. Range grants bind the exact interval. Validate the length and range and retry the API once without the opt-in header if the provider fails. Legacy clients receive bytes. Image thumbnail workers may send a bounded `X-9Drive-Capture` JSON header with `capturedAt` and optional animation `delays` on publication, so the API does not need the original for metadata indexing.

For `image.rendition`, `video.rendition`, `video.frame`, and `ai.preview`, the producer records only a source reference and revision in the shared workspace. The API checks the active file, owner, source version and lease before signing. A generated WebP, HLS directory, preview, face crop or grouping payload is not an S3 original. Those artifacts retain their existing publication targets. AI inference receives only bounded authorized previews and never a capability to the original.

### Compression

A claim can include `job.directS3: true`. Clients may ignore it. With normal bearer and lease headers, `POST /jobs/{id}/direct` accepts:

- `{"action":"input"}` → `{url, etag}`. GET with `If-Match: <etag>` and identity encoding. Check the ETag and declared byte count; discard partial files on failure.
- After the usual `POST /jobs/{id}/output`, `{"action":"part","offset":"0"}` → `{url}`. PUT exactly one chunk to the signed staging part. Use the current acknowledged decimal offset, not an arbitrary range.
- `{"action":"ack","offset":"0"}` → `{offset}`. The API checks the provider's part number, length and ETag, completes the final multipart upload and journals the new offset. Reopen the output session to reconcile lost acknowledgements.

Never log signed URLs, follow redirects or send worker authorization or lease headers to storage. On `{direct:false}`, unsupported S3 signing/part listing, or rejected storage requests, use the original input GET or output PUT at the confirmed offset. Lease failures remain terminal for the attempt.

Completion for every worker, including relay transfers, checks the current lease, acknowledged byte count, savings, declared digest and committed storage ETag, then atomically stages the result without changing the publication mode. No new job enters the legacy server validation queue. Never authorize replacement from a completion request. Only the server may publish, after explicit manual approval or under the owner’s `replace` decision recorded at queue time. Retrying the same completion proof is idempotent.

Compression heartbeats advertise tasks and concurrency (integer 1–4). Each lease renew request can include measured `progressPercent` (integer 0–100) and `etaSeconds` (integer 1–604800). Omit unknown values. These fields are informational only and never authorize a transition.

For processing, successful `complete` is final for the lease; output artifacts are collected after completion from the job's private workspace. Stop renewing and discard local state after `complete`, and never reuse a processing lease across attempts.
