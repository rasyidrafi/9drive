# Worker protocol v2

## Direct source conditions

Original input tickets use one of these HTTPS S3 conditions, including those returned by the transfer coordinator, ZIP, media, compression and processing endpoints.

- With `etag`, send the exact signed `If-Match` and require the same response ETag.
- If the provider returns the empty quoted ETag on an older object, the control service can instead sign `If-Unmodified-Since` and return `lastModified` in HTTP date format plus the verified `sha256`. Repeat that date exactly and check the response `Last-Modified`. Confirm the SHA-256 on each whole-object transfer. Initial verification computes the first digest itself, so its dated ticket omits `sha256`.
- Range jobs keep the signed range and byte budget. Check the generation, content range and exact length for every fragment. Never expand the range to obtain a full digest.
- New output verification always requires a strong ETag. An empty ETag alone never authorizes publication, deletion or an unconditioned source read.

The OpenAPI contract is [`openapi.json`](./openapi.json). The AI enrollment, task result and consent contract is in [`AI.md`](./AI.md).

## Trusted external coordinator: verification and ZIP

The dedicated loopback TLS coordinator is distinct from public worker-v2 discovery. Its pinned, registered external processing worker is authorized on every request, including owner and rendition grants. See [`transfer-openapi.json`](./transfer-openapi.json). The configured base URL may have a proxy prefix. All control traffic is JSON only (16 KiB maximum); never send file bytes, bearer credentials, leases or signed URLs in logs. Send the bearer on every request and `X-Transfer-Lease` on leased operations. Storage requests must not carry either credential, cookies or redirects.

The same pinned credential authorizes `/verification` and `/archive`. `POST /verification/claim` returns `204` or `{lease,inputBytes,input:sourceTicket}`. The worker fetches the source directly with the signed source condition, computes SHA-256 and identifies its type, then sends `/verification/complete` with `{digest,detectedType?}` or `/verification/release`. The coordinator rechecks the source before accepting metadata.

Workers opt into short leases with `X-Verification-Heartbeat: 1` on `/verification/claim`. If the coordinator echoes the header on `200`, the worker must renew the 60-second lease about every 15 seconds during transfer with `POST /verification/renew` and `X-Transfer-Lease`, until ready to complete or release. Renew returns `204`, or `409` for a stale lease. The original one-hour claim deadline is never extended. Without the echoed header, the legacy one-hour lease applies; a new coordinator allows only one such claim at a time. Upgrade both sides to recover abandoned claims within one minute instead of waiting for the legacy lease.

`POST /archive/claim` returns `204` or `{lease,count,totalBytes}`. For each zero-based index, `/archive/input` accepts `{index}` and returns `{name,digest,bytes,...sourceTicket}`. Fetch each source directly with the signed source condition, verify its digest, and build the ZIP on the worker. `/archive/sign` accepts `{bytes,digest}` and returns `{url,headers}` for the direct ZIP PUT. `/archive/complete` repeats `{bytes,digest}` and returns `204` after storage metadata, ownership, sources and lease are rechecked. `/archive/release` accepts `{capacity:boolean}` (default false); capacity defers without consuming an attempt. Never expose a ZIP or a URL when these checks fail.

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

Processing workers are native v2 workers. They receive only task-specific parameters and lease-scoped input, and exchange only signed storage tickets and output receipts with the API. The backend remains the authority for routing, grants, leases, output limits and completion.

### Transport and security

- Base path: `/worker/v2/processing` internally or `/api/worker/v2/processing` through the frontend/nginx. Never configure credentials or leases in a URL, query string, fragment, JSON body or log.
- Production traffic must use HTTPS with certificate/hostname verification. Never follow redirects with a bearer credential; treat a redirect as an error. Disable environment proxies for worker traffic.
- Every request sends `Authorization: Bearer <token>`. Every `/jobs/:id/*` request also sends `X-Worker-Lease: <leaseToken>` from `/claim`. Credentials and leases belong only in these headers. Never log tokens, leases, input bytes, params, results or provider diagnostics.
- JSON requests use `Content-Type: application/json` and are strict, bounded JSON objects (the backend applies a 1 MiB JSON body limit). Most successful processing mutations return `200 {}`; output signing returns a ticket and output acknowledgement returns `204`; errors use stable `{ "code": "...", "message": "..." }` and clients should branch on status/code, never on `message` or raw server diagnostics.
- The processing worker token is a separate credential plane (`processing-worker-bearer`). It is issued by the authenticated owner during trusted registration; it is not a media, compression or AI credential. Revoke a leaked token immediately.
- Processing namespace responses are private and non-cacheable. API requests contain control metadata and receipts, never media bytes.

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

For `ai.preview`, `params.adaptiveFace` accepts either a legacy boolean or the exact version token `"events-v1"`. The token is valid only for multi-frame `face.analysis` (`singleFrame: false`) at the detailed `1536` edge on `image/gif`, `image/webp`, `video/mp4`, `video/quicktime` or `video/webm`; arbitrary or unknown tokens are rejected. Legacy boolean requests keep their previous meaning. The token selects the event-aware sampler within the existing bounded preview contract and is emitted only for jobs enrolled by the API's `AI_FACE_EVENTS_NOT_BEFORE` cutoff, using a single attempt with no fallback or second full provider sampling budget. An older preview processing engine may reject the token (possibly after staging or reading the source), so the operator must deploy a compatible external preview processing worker before enabling the cutoff; the job then fails closed instead of silently using the legacy sampler. Inference job schemas, worker result schemas, preview frame manifests and receipt keys are unchanged by this negotiation.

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

For source-backed jobs the API returns a JSON source ticket with status `200` and `X-9Drive-Input: s3` after checking the lease, owner, source generation and producer. Download directly over HTTPS without worker credentials, cookies, proxies or redirects; use `If-Match` when `etag` is present, request identity encoding, and verify the exact length. If the capability is unavailable, fail or defer; there is no byte-stream fallback.

For `ai.preview` range mode, supply a single `Range: bytes=start-end` to the control request. The JSON ticket binds that exact range; send the same Range and source condition to S3 and validate its `206`, `Content-Range` and exact byte count. Limits are 1 MiB per range, 12 reads and 8 MiB total per attempt. `people.grouping` receives bounded metadata in `params.request` and has no file input.

### `POST /jobs/:id/output/:name`

The flat `name` must match `[A-Za-z0-9][A-Za-z0-9_.-]{0,190}`. Send `{"action":"sign","bytes":123,"digest":"<sha256>"}` to obtain `{url,headers}`. PUT the exact worker-produced artifact directly to S3 using the returned headers, then send the same declaration with `action:"ack"`. The API validates object metadata and the current lease before recording a receipt; acknowledgement returns `204`. Do not send file data or local paths to the API. File-count and byte budgets still apply; stale leases must abort the attempt. The worker validates the media it produces and the consumer validates receipts and result metadata before publication.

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
- All output files must already have been uploaded directly and acknowledged under this lease. The backend records the result and marks the job completed atomically after rechecking the lease and workspace.
- Success: `200 {}`. Completion is terminal for this lease; stop renewing and do not reuse the lease. A stale or already-finalized lease returns `409 LEASE_STALE`; do not retry with that lease.

#### Consumer artifact contracts

Completion acknowledges transport, **not publication**. The consumer independently checks files and metadata after completion; a 200 response does not guarantee the rendition, frame or proposal was accepted. The following examples show the `result` object, with the named files uploaded directly and acknowledged individually. They are illustrative, not a substitute for valid encoded media.

* `image.rendition`: `{"state":"ready","image":"image.webp"}` requires a nonempty valid WebP, at most 8 MiB and 1600 px per edge. `{"state":"original"}` has no image. `{"state":"ready"}` and `{"state":"original","image":"image.webp"}` are invalid.
* `video.rendition`: `{"state":"ready","poster":"poster.webp","hls":"master.m3u8"}` requires at least a poster, compatible fast-start MP4 `remux`, or HLS master; `state` is `ready` or `original`. Optional `storyboard` is a VTT naming a WebP sprite via `#xywh=`. Poster is WebP at most 8 MiB/1280 px; VTT at most 64 KiB and sprite WebP at most 4 MiB/1600 px. Remux must be independently verified as compatible fast-start MP4. HLS master starts `#EXTM3U` and names at least one flat `.m3u8` variant after `#EXT-X-STREAM-INF`; each variant starts `#EXTM3U`, contains `#EXT-X-ENDLIST`, and references uploaded flat `.m3u8`, `.mp4` or `.m4s` resources. An `#EXT-X-MAP` URI uses the exact quoted form; other URI-bearing tags are rejected. Playlists are at most 1 MiB each; the video job permits at most 7,300 flat files including non-HLS artifacts (four hours, four-second segments, two tiers). Missing referenced files, paths or external URLs are invalid. Target 720p and 1080p only where supported, never upscale; preserve sub-720p source resolution when rendering is needed. Job tiers are authoritative, hardware selection is worker-local.
* `video.frame`: `{"thumbnail":"thumbnail.webp","poster":"poster.webp"}` requires both valid WebPs, each at most 8 MiB, with maximum edges 384 and 1280 px respectively. A missing poster is invalid.
* `ai.preview`: `{"frames":[{"file":"frame-0.webp","timestampMs":0}]}` requires 1 through the requested maximum distinct flat files, ordered by nondecreasing nonnegative safe-integer timestamps. Each is a valid WebP at most 2 MiB within the requested edge, without EXIF, XMP, ICCP or animation chunks. Duplicate files, descending timestamps or missing files are invalid. The exact encoded bytes are digest-bound; visually identical re-encodings are not substitutes. Inference workers receive bounded verified frames, not originals or provider credentials.
* `people.thumbnail`: the input receipt must match `params.digest` exactly; crop `params.box` on that canvas. Acknowledge `thumbnail.webp`, a metadata-stripped WebP at most 256 KiB and 192 px per edge, and return `{ "file":"thumbnail.webp", "bytes":123, "width":640, "height":480 }` with the actual output length and input dimensions.
* `people.grouping`: `params.request` carries bounded scoped metadata, not media. Return the engine proposal directly in `result`: `{scope,pairing}` or, for `average-linkage-v3`, `{scope,joins}`. Echo the exact scope including snapshot; the coordinator validates the reply and rechecks consent and evidence. Do not upload a proposal file or include names or raw media.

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

### Storage readback

When an artifact PUT using `If-None-Match: *` returns 412, the previous attempt may have committed before losing its reply. Reconcile it through the same acknowledgment protocol. A 412 alone never establishes success. Multipart part uploads still require a successful PUT.

Processing and thumbnail result acknowledgments normally return 204. When S3 omits a full-object SHA-256, an acknowledgment can return 202 with `{url,etag}`. Send a direct GET with the signed `If-Match` and identity encoding. Verify the ETag, exact length and SHA-256 against the worker's output. Repeat the acknowledgment once with `verifiedEtag` set to that quoted ETag. Never acknowledge a mismatch. The control service rechecks the generation, owner, source and lease. The same exchange applies to archive completion.

When the provider reports no usable ETag (`""` or absent) for the written object, the acknowledgment instead returns 202 with `{url,lastModified,sha256}`. Send a direct GET with the signed `If-Unmodified-Since` and identity encoding. Verify the Last-Modified, exact length and SHA-256 against the worker's output. Repeat the acknowledgment once with `verifiedLastModified` set to that HTTP date and no `verifiedEtag`. The control service binds it to the same HEAD generation and digest before accepting.

Worker implementations must preserve the signed-URL and receipt protocol described above. A worker must stop and discard unpublished output if a lease or authorization is lost.

## Media namespace

`POST /heartbeat` requires `{"protocolVersion":2,"capabilities":{"formats":["image/jpeg"],"concurrency":1}}`. Concurrency is 1–64; formats are unique and drawn from `image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif`, `image/heic`, `image/heif`, `video/mp4`, `video/quicktime`, `video/webm`. Success is 204. `POST /claim` accepts `{}` and returns `{"job":null}` or a job containing `id`, `task` (`image.thumbnail` or `video.thumbnail`), `leaseToken`, `leaseExpiresAt`, `mimeType`, decimal-string `sizeBytes`, and integer `profileVersion`.

With the lease header, `GET /jobs/{id}/input` returns a JSON source ticket for direct S3 GET. `POST /jobs/{id}/renew` returns `{"expiresAt":"<ISO timestamp>"}`. To publish a thumbnail, `POST /jobs/{id}/result` with `{"action":"sign","bytes":123,"digest":"<sha256>"}`, PUT the WebP directly using the returned `{url,headers}`, then POST the same declaration with `action:"ack"`. The server checks storage metadata and the lease; successful acknowledgement returns 204. `POST /jobs/{id}/fail` accepts a stable uppercase code; `cancel` and `retry` accept `{}`. No raw media is accepted by these endpoints.

Thumbnail workers may include `X-9Drive-Dimensions: 1920x1080` on the result to report the original's display dimensions in pixels, after orientation and before thumbnail scaling. Both axes must be integers from 1 to 100,000. Missing or malformed dimensions do not affect thumbnail publication.

## Compression namespace

`POST /heartbeat` requires `{"protocolVersion":2,"capabilities":{"tasks":["image.compress"],"concurrency":1}}`; tasks are `image.compress` and/or `video.compress`, concurrency is 1–4. Success is `200 {}`. `POST /claim` accepts `{}` and returns `{"job":null}` or a job with `id`, `task`, `mimeType`, decimal-string `sizeBytes`, and `leaseToken`. The lease lasts 120 seconds; renew before expiry.

A video worker may advertise `capabilities.capabilities.profiles`, an ordered array of 1–12 `{id,title,description}` objects. IDs are unique lowercase slugs (up to 48 characters); the first ID is `default`. Titles and descriptions are plain text up to 64 and 240 characters respectively. Omission means one default profile. Only advertise available encoders. The server snapshots owner priority and per-worker choices at enqueue. A manual `override: {workerId,profileId}` pins the request to that registered worker, subject to grants and routing. A non-default video claim carries `job.profileId`; never substitute another encoder if it is unavailable. Images use the existing image engine.

All job operations require the lease header. `POST /jobs/{id}/direct` with `{"action":"input"}` returns `{url,etag}`; GET the source directly with the signed source condition and identity encoding. Declare output with `POST /jobs/{id}/output` using `{sizeBytes,mimeType,sha256}`; its response has decimal-string `offset` and `chunkSize`. Request `{"action":"part","offset":"0"}` on `/direct`, PUT the exact part to the returned signed URL, then send `{"action":"ack","offset":"0"}`. The coordinator checks S3's part and advances the acknowledged offset; repeat from that offset. `{"action":"verify"}` returns `{url,etag,sizeBytes,sha256}` for direct reread and worker verification of the staged output. No server byte relay exists.

Review clips (capability advertisement): when the claimed job is `video.compress`, the claim response may carry `X-Review-Clip-Seconds: 5`. A worker opts in via `job.clips` (set only when that header is `5`) and may then upload bounded review clips straight to S3. `POST /jobs/{id}/clip/{side}` with `{sizeBytes}` (`side` is `original` or `output`; at most 4 MiB, `video/mp4`) returns `{ticket}`, a signed single-part PUT whose `Content-Length` is signed; PUT the exact clip bytes to the ticket, then `PUT /jobs/{id}/clip/{side}` acknowledges `{ok:true}`. The server completes the multipart and probes for the MP4 `ftyp` signature before the clip can be served. Clip upload is best-effort: any failure must not fail the compression job. The lease header is required like other job routes.

Direct verify tickets: `{"action":"verify"}` returns either the strong form `{url,etag,sizeBytes,sha256}` (send the signed `If-Match`; require the same response ETag) or the dated form `{url,lastModified,sizeBytes,sha256}` with a signed `If-Unmodified-Since`. For the dated form the worker must send the matching `If-Unmodified-Since` header exactly, check the response `Last-Modified` equals it, and check `sizeBytes` plus the body SHA-256; a `""` ETag alone never authorizes publication.

`POST /jobs/{id}/complete` requires `{sourceDigest,outputDigest,repaired,normalized,partialFrames?}`; digests are lowercase SHA-256 and partial frame coverage is permitted only for repaired images. The worker verifies source and result before reporting these facts; the API checks lease, staged object and metadata and then applies the queued publication policy. `skip` accepts a stable reason and optional detail; `fail` accepts `{code?}` with `code` one of `INVALID_JOB`, `INVALID_OUTPUT`, `INPUT_UNAVAILABLE`, `OUTPUT_FAILED`, `INSUFFICIENT_DISK_SPACE`, `WORKER_CAPACITY`, `WORKER_FAILED` (missing/absent defaults to `WORKER_FAILED`; an unknown code is `400` validation), while `cancel` and `retry` accept `{}`. Capacity unavailability is not proof that media is damaged. Never send provider diagnostics.

Skip details are restricted to the stable codes in `backend/src/modules/compression/skip.ts`; arbitrary error messages or provider diagnostics must not be sent. Normalization may report `INVALID_CONTAINER`, `DECODE_FAILED`, `RESOURCE_LIMIT_EXCEEDED`, or `INSUFFICIENT_DISK_SPACE`. Older workers and history may use `NORMALIZATION_FAILED` or omit the detail. For `insufficient`, the stored reason remains `INSUFFICIENT_SAVINGS` regardless of detail.

Repaired and automatic replacement-mode outputs are published as retained derivatives. Healthy review-mode outputs remain review candidates. Advertise the actual output MIME and encoders. Accepted pairs are AV1/Opus in WebM and H.264 (`avc1`) or HEVC (`hvc1`) with AAC in fast-start MP4. Audio is required exactly when present on the source. The encoder is responsible for output quality and the declared digest. The API does not re-decode or rehash the uploaded media. Non-normalized preservation rules are unchanged.

## Operations note

When the claim response includes `X-Compression-Stages: 1`, renewals may additionally include `stage`. Use `{"name":"download","bytes":1024,"bytesPerSecond":512}` for download, remuxing or upload, omitting speed when unavailable. Report bytes written locally for download, bytes read through the repaired stream on the first probe for remuxing, or bytes acknowledged by the provider for upload. Remuxing progress uses the original input size as its total. For other stages send just `name`: `processing`, `encoding`, `hashing` or `finishing`. The jobs panel shows stage-specific percentages and ETAs, not whole-job estimates. Samples are ephemeral per API process, scoped to the lease and expire after 35 seconds. Stage reporting is optional.

### Direct transfer security

Only registered external workers are eligible. Routing is `external-only` or `specific` to an owned worker. URLs are short-lived secrets issued only after live-lease authorization and source checks. Artifact PUT capabilities expire within the authorizing lease window and last at most 45 seconds. Signed URLs already issued are not revoked retroactively; on expiry request a new ticket under a current lease. Never send worker credentials to storage, follow redirects, or retry via a relay. If signing, direct storage, or worker capacity is unavailable, defer or report the explicit error.
