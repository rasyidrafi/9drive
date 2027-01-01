# AI worker protocol: transport v2, AI schema 4

Companion machine-readable contract: [`openapi.json`](./openapi.json) (OpenAPI 3.1, JSON).
This guide is normative where the schema cannot express server-side rules (uniqueness, state machines, timing).


## 1. Job flow

```
admin ──create worker──► enrollment token (15m, shown once)
worker ──register──────► credential (shown once)          [POST /worker/v2/ai/register]
worker ──session───────► access token (15m, 1 live/worker) [POST /worker/v2/ai/session]
worker ──claim─────────► {job: {…, leaseToken, leaseExpiresAt}} [POST /worker/v2/ai/claim]
worker ──input─────────► signed direct WebP artifact descriptors [GET /worker/v2/ai/jobs/{id}/input]
worker ──complete/fail─► {status}                          [POST /worker/v2/ai/jobs/{id}/{complete,fail,cancel,retry,renew}]
```

## 2. Surfaces & mounts

| Surface | Internal (Express mount) | External (this contract) | Auth |
|---|---|---|---|
| Admin | `/system/ai` | `/api/system/ai` | Human JWT + `requireAdmin` |
| Worker | `/worker/v2/ai` | `/api/worker/v2/ai` | Worker session bearer (see §3) |

Set `NINE_DRIVE_WORKER_URL` explicitly to your own HTTPS URL, e.g. `https://drive.example.com/api/worker/v2/ai`.
Internal test override `http://frontend/api/worker/v2/ai` is allowed **only** via explicit unsafe opt-in in the SDK.
The server never supplies base URLs; clients must not follow redirects to arbitrary hosts.

Conventions: all JSON is camelCase; errors are `{code, message}` (§8); `task`/`modelId`/`modelRevision` match **exactly, case-sensitive**.
Discovery advertises `namespaces.ai.aiSchemaVersion: 4`. Send `X-AI-Schema-Version: 4` on every bearer-authenticated AI request, including `/session`. Missing or stale headers return 401. Use AI schema 4 for all AI tasks; the other worker namespaces keep their existing transport contracts.

## 3. Trust model

**Isolation invariant:** an admin may only process their own media with their own workers.
Every query is scoped to the owning user. A worker can only claim approved tasks, and every lease is bound to one concrete grant of that worker.
Foreign, other-owner, and nonexistent resources are indistinguishable → `404 NOT_FOUND`. No media/share URLs are ever returned by the admin or worker APIs.

| Token | Issued by | Lifetime | Stored server-side | Use |
|---|---|---|---|---|
| Enrollment token | `POST /system/ai/workers` | 15m, single-use | hash only | One-time `POST /register` |
| Worker credential | `POST /register` | Long-lived until revoked | hash only | Only `POST /session` |
| Worker session | `POST /session` | 15m; **one live session per worker** (new supersedes old) | hash only | All `/jobs/*` + `/heartbeat` |
| Lease token | `POST /claim` | 120s lease | hash only | `X-Worker-Lease` header on every per-job call |

Rules:

- **Shown once:** enrollment token and credential are returned exactly once. Treat them as passwords — private credential storage only, never argv, logs, URLs, or committed files.
- **Verified every request:** the session bearer is checked against the live session hash, worker status `active`, and owner status `active`. Pausing/revoking an admin account or worker kills sessions immediately.
- **No crossover:** human JWTs are never accepted on worker routes; worker/credential/lease tokens are never accepted on admin routes. Workers have no access to the admin API.
- **Revoke is irreversible.** Pausing/revoking releases that worker's outstanding leases and rejects stale completions. `revoked` (and `pending` via PATCH) cannot be reactivated. Pausing or revoking a worker does not delete stored outputs.
- **Nothing raw in logs:** never log tokens, lease tokens, payloads, file bytes, or provider errors — on either side. Branch only on the stable `code`.

## 4. Admin API (`/api/system/ai`, human JWT + admin)

| Method & path | Body / params | Returns |
|---|---|---|
| `GET /workers` | — | `{workers: Worker[]}` (own workers only) |
| `POST /workers` | `{name, grants, maxConcurrency, faceConsent?}` | `201 {worker, enrollmentToken}` |
| `PATCH /workers/{id}` | `{status: active\|paused\|revoked}` | `{worker}` |
| `POST /jobs` | A job target (see below) plus `fileIds[1..100]` | `202 {queued, skipped?}` |
| `POST /backfill` | A job target plus optional `cursor` | `202 {queued, skipped?, nextCursor}` (one batch of at most 100; opaque cursor bound to the target and cutoff) |
| `GET /profiles` | — | `200 {profiles:[…]}`; approved and owner-visible historical profiles |
| `GET /policy` | — | `200 {policyVersion, consent, faceConsent, videoFaceConsent, videoFaceEnabled, tasks, activeGrants, backlog, backlogTruncated}` |
| `PUT /policy` | `{policyVersion, consent, faceConsent, videoFaceConsent, tasks}` (all required) | `200` saved policy snapshot, with `effectiveAt` on a change; `409` on conflict |
| `GET /jobs?workerId=` | `workerId` optional (filters by worker capabilities) | `{counts:{queued,leased,completed,failed,cancelled,deleted}, jobs[≤50 newest]}` |
| `GET /jobs/{id}` | — | `{job}` |
| `GET /files/{fileId}/tasks`, `GET /files/{fileId}/results` | — | `{tasks:[{task,jobs}]}`; `/results` adds allowlisted `output` and `multiFrame` on each job |
| `GET /taxonomy?version=` | `version` optional (admin only; defaults to current/highest) | `{taxonomy}` — immutable catalogue document |
| `GET /taxonomy/versions` | — | `{versions:[…]}` ascending |
| `POST /jobs/{id}/retry` | failed jobs only; `faceConsent:true` required for faces, also `videoFaceConsent:true` for videos | `200 {queued: 1}` |
| `POST /jobs/{id}/reprocess` | `{consent:true,expectedResultId?,confirmReplace?,faceConsent?,videoFaceConsent?}`; use the current published result ID when present and confirm replacement if People observations exist | `200 {queued: 1}` |

An active worker has 1–32 distinct concrete grants `{task, modelId, modelRevision}`. Revoke and enroll again to change them. Queue routing, including retries of previously queued jobs, depends on the task:

- **Open within the owner:** `image.ocr`, `image.caption`, `image.classification`, `image.object_detection`. For `/jobs` and `/backfill`, send only a task-only target (e.g. `{"grant":{"task":"image.ocr"}}`), even before a worker exists. A worker ID or concrete model fields on an open target are rejected. On each claim the server selects a concrete grant of the claiming worker and records it with the job. A retry can use another model.
- **Pinned:** `image.embedding` and `face.analysis` use approved profiles. For `/jobs` and `/backfill`, supply `{workerId,grant:{task,modelId,modelRevision},faceConsent?,videoFaceConsent?}` for the chosen profile. Only a worker granted that entire tuple may claim a job for it. Never combine fields from separate grants. Worker dispatch and completion use the leased tuple, not the current upload default.
- Profile descriptors live in [`contracts/ai/profiles.json`](../../ai/profiles.json); operators may append approved extras via `AI_PROFILES`. Changes to artifacts, rendition, sampling, alignment, preprocessing, tracking or normalization require a new revision. People matching policy is versioned separately. A Face profile with no approved People policy is analysis-only for People purposes.
- `face-adaptive-v2` is approved only for `face.analysis` with model `nine-drive/yunet-edgeface-s-gamma`, revision `yunet23mar-edgeface-s-gamma-v2`, and release lock `edgeface-release-v2`. Its descriptor pins `face-tracks-v1`, `preview-1536`, 12 maximum input frames, 16 maximum faces, 512-dimensional L2 vectors, and the existing EdgeFace adapter and People policy. Only this EdgeFace revision is accepted. Old grants cannot enroll or claim. Re-enroll with the exact V2 grant and explicitly select it for new work. Old results must not be relabeled as V2.
Event-aware face sampling (`events-v1`) is an internal implementation rollout within the same bounded `face-adaptive-v2` sampling contract. It does not change the worker schema, field meanings, manifests or approved profile descriptors; actual contract changes still require a new profile revision.

Submit the last read integer `policyVersion` on PUT. Send exactly one row per task: `{task,enabled,profileId}` for pinned tasks (`null` is allowed only while disabled), `{task,enabled}` for open tasks. On `409`, fetch the policy again before retrying. A switch uses the server upload timestamp: files at or before the boundary keep their prior eligibility, including work not yet reconciled. Switching does not change consent, backfill, replace results, or route earlier work to the new model.

`activeGrants` lists current windows as `{task, profileId, effectiveAfter}`; uploads must be strictly later than `effectiveAfter`. `backlog` contains `{task, profileId, queued, leased}` for outstanding non-revoked automatic jobs owned by the requester, including work for previous defaults. Open tasks use `profileId: null`. If the bounded snapshot omits any groups, `backlogTruncated` is true; counts for returned groups are still complete. A no-op PUT returns a fresh snapshot without a new `effectiveAt`. These fields are response-only.

For `POST /workers`, the admin can approve an open task by task name alone (model fields omitted or empty). Do not combine that approval with other grants for the same task. Explicit concrete enrollments still work, including multiple models per task.

Example worker configuration:
```json
{"name":"Local worker","maxConcurrency":1,"grants":[{"task":"image.embedding","modelId":"xenova/clip-vit-base-patch32","modelRevision":"quantized-6b7c52"},{"task":"image.ocr","modelId":"local/reader","modelRevision":"v2"}]}
```

`face.analysis` is off by default: **separate** `faceConsent:true` is required when granting it and for each explicit face enqueue, backfill batch, reprocessing or manual retry. Disclose retention of biometric vectors and face locations before obtaining consent. Omit the flag for other grants and enqueues. Automatic lease recovery uses the original job. With ongoing permission via `/policy`, the reconciler queues eligible uploads independently of worker availability.

Validation: `name` trimmed 1..80; `maxConcurrency` integer 1..8;
`modelId`/`modelRevision` match `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$` (case-sensitive).
`POST /jobs` enqueues only owned, active media. Enqueue/backfill deduplicate by file and task for open jobs, and additionally by model and revision for pinned jobs.

Only a video-capable `face.analysis` profile accepts videos, and only with `VIDEO_FACE_ANALYSIS_ENABLED=true` (default off). `videoFaceEnabled` reports this switch; it is not a consent setting. Automatic video jobs require the enabled face task and all three consent booleans. For manual video enqueue, each backfill batch including videos, retry or reprocessing, supply both `faceConsent:true` and `videoFaceConsent:true`. Reprocessing also requires `consent:true`.
`Worker = {id, name, grants, status, lastSeenAt, createdAt, maxConcurrency, enrollmentExpiresAt}` with `status ∈ pending|active|paused|revoked`.
Admin job metadata distinguishes current attempt state from `resultId` and `published`, which describe the current eligible result. Open jobs have `profileId:null`; pinned jobs carry their profile ID. The job list and detail expose result payloads only for classification (`{taxonomyVersion,labels:[…]}` or `null`), while file `/results` returns display fields but never vectors. A queued or failed replacement may still have a published result.

## 5. Worker API (`/api/worker/v2/ai`)

### 5.1 Enrollment & session (no lease token)

| Method & path | Auth | Body | Returns |
|---|---|---|---|
| `POST /register` | enrollment token in body | `{enrollmentToken, protocolVersion:2, aiSchemaVersion:4, grants}` | `201 {workerId, credential}` |
| `POST /session` | `Bearer <credential>` | — | `200 {accessToken, expiresAt, workerId}` |
| `POST /heartbeat` | `Bearer <session>` | `{protocolVersion:2, aiSchemaVersion:4, capabilities:{}}` | `200 {status:"active"}`; `capabilities.resources` is optional |
| `GET /taxonomy` | `Bearer <session>` | — | `200 {taxonomy}` (current/highest version) |

Supply one concrete grant per enrollment entry, ignoring order. For task-only open approvals the worker supplies its actual model ID and revision; all other entries must match exactly. Activation binds these capabilities atomically. Missing or wrong versions and malformed registrations → `400`. A used/expired token → `401`.
Heartbeat refreshes `lastSeenAt` but does **not** extend session expiry — open a new session before 15m elapse; a superseded/expired session fails every call with `401`.

### 5.2 Job loop (session bearer **and** `X-Worker-Lease`)

| Method & path | Returns | Notes |
|---|---|---|
| `POST /claim` `{waitSeconds?: 0..20}` | `200 {job}` or `{job:null}` | Atomic lease; §6 |
| `GET /jobs/{id}/input` | `200 application/json` | Private, `Cache-Control: private, no-store`; §6 |
| `POST /jobs/{id}/renew` | `200 {leaseExpiresAt}` | Up to +120s from now, capped at 30 minutes from the current claim |
| `POST /jobs/{id}/cancel` `{}` | `200 {status: queued\|failed\|cancelled}` | Voluntary give-back |
| `POST /jobs/{id}/retry` `{}` | `200 {status: queued\|failed\|cancelled}` | Retryable temporary failure |
| `POST /jobs/{id}/fail` `{code, retryable}` | `200 {status: queued\|failed\|cancelled}` | §7 |
| `POST /jobs/{id}/complete` `{schemaVersion:4, result}` | `200 {status:"completed"}` | §7 |

`ClaimedJob = {id, task, schemaVersion:4, modelId, modelRevision, profileDigest?, taxonomyVersion?, attempt, leaseToken, leaseExpiresAt, input:{type:"image", rendition, mimeType:"image/webp"}}`. `taxonomyVersion` is present **only** for `image.classification` and pins the catalogue version this job must be completed against (§7).

For pinned tasks (`face.analysis` and `image.embedding`), `profileDigest` is required and consists of exactly 64 lowercase hexadecimal characters. It is absent for open tasks. To compute it, remove the top-level `id`, `label` and `peoplePolicy` fields from the approved profile descriptor, recursively sort all object keys, and serialize as compact JSON with array order unchanged. Hash the UTF-8 bytes with SHA-256 and encode the digest as lowercase hex. The SDK resolves the local descriptor by the exact claimed tuple and compares its digest before fetching input. Reject a missing, unexpected or mismatched digest; do not fetch input or run inference for the claim.

The server selects `preview-1536` for `image.ocr` and `face.analysis`, and `preview-384` for all other tasks. The suffix is the maximum longer edge in pixels, not a guaranteed size: previews preserve aspect ratio after orientation and never upscale. Workers cannot request a different rendition.
`{job:null}` means "nothing available in the wait window or worker at capacity" — it is not an error; loop with backoff. Claim itself needs only the session bearer; the other five require `X-Worker-Lease`.

### 5.3 Worker client requirements (SDK)

- Configured HTTPS base URL above; internal URL only via explicit unsafe opt-in. No redirects, no server-supplied URLs, no storage credentials.
- Keep session/lease tokens in memory only; never in argv or logs.
- Plugin handler receives preview **bytes + job descriptor only** (no tokens) and must return the inner result for `(job.task, job.model_id, job.model_revision)` (or raise an allowlisted failure, §7). The synthetic plugin is for tests only.

## 6. Lease behaviour

- **TTL 120s** from claim (`leaseExpiresAt`). Long inference must call `renew` before expiry and use the returned expiration. Each attempt has a 30-minute maximum lease lifetime; renewing after expiry → `409`.
- **Atomic claim, serialized per worker.** At most one job per claim, enforcing `maxConcurrency` (1..8) **including simultaneous claims**. Expired leases are reclaimed on demand; `waitSeconds>0` long-polls for a wakeup but must also work with no Redis present.
- **Attempt cap 3.** Each claim increments `attempt`. On expiry/release/failure the job requeues after 5s then 10s while attempts remain and the failure is retryable, becomes `failed` at the cap, and at the cap an expired lease is *not* auto-reclaimable — an admin must `POST /jobs/{id}/retry`.
- **Revoked automation:** a revoked job cannot be claimed, fetch input, renew or publish a result. On expiry/release/failure it becomes `cancelled` instead of retrying. Switching profiles is not revocation.
- **Stale-lease safety:** renew/release/fail/complete/input with an expired, superseded, completed, or foreign lease → `409 LEASE_STALE` (input, missing or foreign jobs → `404`). Stale calls never overwrite stored results. Pause/revoke releases leases the same way.
- **Idempotent completion:** repeating `complete` with the identical result from the same accepted lease returns `200 {status:"completed"}` again; a *different* result under that lease → `409`.
- **Frame transport:** Input is `{"frames":[{"url":"https://…","bytes":123,"sha256":"<lowercase SHA-256>","mimeType":"image/webp"}]}`. Fetch each signed URL directly over HTTPS without worker credentials, proxies, or redirects; verify exact length, SHA-256 and WebP before inference. Each frame is at most 2 MiB and the aggregate is at most 8.5 MiB. URLs are short-lived secrets and must not be logged. Raw and base64 responses are not accepted. A current eligible thumbnail may be reused; otherwise authorized external processing produces the bounded preview frames. When workers or direct storage are unavailable, the job is deferred rather than relayed through Ono.
- **Input integrity:** Never return original media. Each descriptor refers to a current authorized preview receipt, with storage metadata checked against its content-addressed digest. Lease, current session, exact grant, worker/owner, and active file version are checked before and after signing. Discard partial or mismatched bytes.
- **Session vs lease clocks are independent:** a 15m session may span several 120s leases; a lease does not outlive a paused/revoked/superseded session.

## 7. Results & failures

Send `{"schemaVersion":4,"result":…}` (256 KiB maximum completion JSON; 64 KiB for other requests). Only the leased task's exact shape is accepted, with no extra fields. All numbers must be finite. Scores are 0..1; boxes are normalized `[left, top, right, bottom]` within 0..1 with positive area relative to the preview. Labels are trimmed printable NFC strings of 1..80 UTF-16 units. OCR text and captions preserve whitespace. Limits are measured in UTF-16 units; captions must contain a non-whitespace character.

Before submitting any faces, objects or OCR lines, successfully fetch `/input` on **this lease**. Each entry requires `frameIndex`, an integer 0..11 for adaptive faces or 0..3 for other tasks, identifying an actual frame from that response (0 for a single WebP). Coordinates refer to that frame, not the original media. Submit one result per job; limits apply across all frames.

Face and object entries may also carry `observations`: 2–12 for adaptive faces or 2–4 for objects, as plain `{frameIndex,box,score}` detections from distinct delivered frames, including the exact representative detection. The object representative must have the highest detector score (ties allowed). The face representative is selected by recognition quality and need not have the highest detector score; its box, score, vector and quality must come from the same frame. Do not include embeddings, labels or quality in observations. Without this field the entry describes only its own frame. Repeated frames of a track are not independent identity evidence.

| `task` | Inner `result` | Limits |
|---|---|---|
| `image.classification` | `{taxonomyVersion, labels:[{label,score,children?:[{label,score}]}]}` | pinned-version hierarchy, see §7.1 |
| `image.embedding` | `{vector:[number,…]}` | Exact leased profile dimension (1..2048) and norm rule (`l2` or `nonzero`) |
| `face.analysis` | `{faces:[{frameIndex,box,score,quality,vector}]}` | Up to the profile's representative cap (at most 16); exact profile dimension (1..2048), L2 norm within 0.001 of 1; no identities or attributes |
| `image.object_detection` | `{objects:[{frameIndex,box,score,label}]}` | 0..64 detections |
| `image.ocr` | `{text:string,lines?:{frameIndex,text:string,box,score}[]}` | 0..8192 units; if supplied, 1..256 trimmed nonempty single lines joined with LF must equal `text` exactly. Score is recognition confidence. |
| `image.caption` | `{caption:string}` | 1..1024 |

Face `quality` contains exactly `size`, `sharpness`, `exposure`, `pose`, and `visibility`, each a finite number in [0,1], higher is better. These signals describe suitability for recognition (including clipping in visibility); neither these signals nor `score` are identity confidence. Associate only unambiguous faces across frames, preserve co-visible faces, and rank and cap after tracking.

The server resolves the leased profile even for `faces:[]`; the worker does not choose the profile through its payload. MySQL stores the published result separately from queue state. `resultId` identifies the published source; slots are local to that result. The separate [optional similarity index](../../../docs/vector-index.md) reads eligible results with owner consent. No indexing runs on the worker completion path. Workers never receive stored outputs. Never log results. Protect database access and backups as sensitive data, including biometric vectors and private text. Pausing a worker, disabling AI and moving an image to Trash do not erase results. Permanent image deletion removes the job and result; backups have their own retention policy.

Malformed or wrong-task results return 400 without closing a valid lease. Replaying the same validated result on the same lease succeeds. A changed valid result returns 409 without overwriting the original.

Example: `{"taxonomyVersion":1,"labels":[{"label":"animal","score":0.91,"children":[{"label":"dog","score":0.84}]},{"label":"person","score":0.86}]}` sent as `{"schemaVersion":4,"result":{…}}`.

### 7.1 Classification taxonomy (pinned per job)

Classification uses a server-owned, versioned catalogue (`GET /api/worker/v2/ai/taxonomy` for workers, `GET /api/system/ai/taxonomy[?version=]` for admins). The document is depth-2 only: up to 12 roots, each with catalogue children. Every job pins the current version at creation (`taxonomyVersion` on the job and in `ClaimedJob`); claim never re-pins. The completion is validated against **that snapshot** — versions are immutable once stored, so a later catalogue change never reinterprets queued, in-flight, or stored results. There is no flat/legacy classification shape: the hierarchical form above is the only contract.

- `label` values must equal the master labels for the pinned version exactly (case-sensitive). Root/child unknowns, wrong-version payloads, duplicates (case-folded per level), >4 emitted children per root, >12 roots, or >64 total nodes (roots + emitted children) → `400` without closing the lease.
- A root with `requiresChild: true` must emit ≥1 child; every such root lists an `other_<id>` escape child for “present but nothing specific fits”. The single terminal root (`other`) is exclusive: reported alone, with no children.
- Scores are per-node presence probabilities (multi-label; they need not sum to 1). Children are emitted only up to `maxChildrenPerRoot`; the server never truncates silently — over-budget payloads are rejected for the worker to prioritise and resubmit.

**Failure** — worker sends only an allowlisted code + `retryable` flag, never raw errors:

| `code` | Meaning | Typical `retryable` |
|---|---|---|
| `UNSUPPORTED` | Model cannot handle this input | `false` |
| `INVALID_INPUT` | Preview bytes unusable/corrupt | `false` |
| `TEMPORARY` | Transient infra/model-availability problem | `true` |
| `INFERENCE_FAILED` | Model ran but failed | `true` if transient, else `false` |

Retryable + attempts remaining → `queued` (backoff); otherwise → `failed` (admin retry only). `release` is the neutral give-back (no failure recorded).

## 8. Errors

All errors: `{"code": "<STABLE>", "message": "<safe human text>"}` — branch on `code`, display/log `message` only.

| HTTP | `code` (examples) | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Request/result validation failed |
| 401 | `AUTH_REQUIRED`, `AUTH_INVALID_TOKEN`, `AUTH_SESSION_EXPIRED`, `WORKER_AUTH_INVALID` | Missing/invalid/expired/superseded token |
| 403 | `ADMIN_REQUIRED` | Not an active administrator |
| 404 | `NOT_FOUND` | Missing or foreign resource (indistinguishable) |
| 409 | `LEASE_STALE`, `AI_JOB_NOT_FAILED`, `AI_WORKER_STATUS_CONFLICT`, `AI_POLICY_CONFLICT`, `AI_POLICY_BOUNDARY_CONFLICT` | Stale lease, wrong state or policy conflict |
| 413 | `INVALID_REQUEST` | JSON body exceeds the limit |
| 500 | `INTERNAL_SERVER_ERROR` | Unexpected; no details leaked |
