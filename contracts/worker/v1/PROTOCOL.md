# 9Drive Worker Protocol v1 — concise guide

Companion machine-readable contract: [`openapi.json`](./openapi.json) (OpenAPI 3.1, JSON).
This guide is normative where the schema cannot express server-side rules (uniqueness, state machines, timing).

## 1. What this is

Pull-based external workers classify images (`image.classification`) over Tailscale.
An admin opts in by creating a worker and manually enqueueing their **own** files.
Workers poll for leased jobs, fetch a private 384px preview, run a local model plugin, and submit strict labels.
MySQL is the authoritative queue; Redis/BullMQ is an optional wakeup and lease maintenance service — a standalone claim always works.

```
admin ──create worker──► enrollment token (15m, shown once)
worker ──register──────► credential (shown once)          [POST /worker/v1/register]
worker ──session───────► access token (15m, 1 live/worker) [POST /worker/v1/session]
worker ──claim─────────► {job: {…, leaseToken, leaseExpiresAt}} [POST /worker/v1/jobs/claim]
worker ──input─────────► 384px WebP bytes (private)        [GET  /worker/v1/jobs/{id}/input]
worker ──complete/fail─► {status}                          [POST /worker/v1/jobs/{id}/{complete,fail,release,renew}]
```

## 2. Surfaces & mounts

| Surface | Internal (Express mount) | External (this contract) | Auth |
|---|---|---|---|
| Admin | `/system/ai` | `/api/system/ai` | Human JWT + `requireAdmin` |
| Worker | `/worker/v1` | `/api/worker/v1` | Worker session bearer (see §3) |

Set `NINE_DRIVE_WORKER_URL` explicitly to your own HTTPS URL, e.g. `https://drive.example.com/api/worker/v1`.
Internal test override `http://frontend/api/worker/v1` is allowed **only** via explicit unsafe opt-in in the SDK.
The server never supplies base URLs; clients must not follow redirects to arbitrary hosts.

Conventions: all JSON is camelCase; errors are `{code, message}` (§8); `modelId`/`modelRevision` match **exactly, case-sensitive**.

## 3. Trust model

**Isolation invariant:** an admin may only process their own images with their own workers.
Every admin query and every worker call is scoped to the owning user *and* the worker's exact model profile.
Foreign, other-owner, and nonexistent resources are indistinguishable → `404 NOT_FOUND`. No media/share URLs are ever returned by the admin or worker APIs.

| Token | Issued by | Lifetime | Stored server-side | Use |
|---|---|---|---|---|
| Enrollment token | `POST /system/ai/workers` | 15m, single-use | hash only | One-time `POST /register` |
| Worker credential | `POST /register` | Long-lived until revoked | hash only | Only `POST /session` |
| Worker session | `POST /session` | 15m; **one live session per worker** (new supersedes old) | hash only | All `/jobs/*` + `/heartbeat` |
| Lease token | `POST /jobs/claim` | 120s lease | hash only | `X-Lease-Token` header on every per-job call |

Rules:

- **Shown once:** enrollment token and credential are returned exactly once. Treat them as passwords — private credential storage only, never argv, logs, URLs, or committed files.
- **Verified every request:** the session bearer is checked against the live session hash, worker status `active`, and owner status `active`. Pausing/revoking an admin account or worker kills sessions immediately.
- **No crossover:** human JWTs are never accepted on worker routes; worker/credential/lease tokens are never accepted on admin routes. Workers have no access to the admin API.
- **Revoke is irreversible.** Pausing/revoking releases that worker's outstanding leases and rejects stale completions. `revoked` (and `pending` via PATCH) cannot be reactivated. Completed results are never deleted.
- **Nothing raw in logs:** never log tokens, lease tokens, payloads, file bytes, or provider errors — on either side. Branch only on the stable `code`.

## 4. Admin API (`/api/system/ai`, human JWT + admin)

| Method & path | Body / params | Returns |
|---|---|---|
| `GET /workers` | — | `{workers: Worker[]}` (own workers only) |
| `POST /workers` | `{name, modelId, modelRevision, maxConcurrency}` | `201 {worker, enrollmentToken}` |
| `PATCH /workers/{id}` | `{status: active\|paused\|revoked}` | `{worker}` |
| `POST /jobs` | `{workerId, fileIds[1..100]}` | `202 {queued}` |
| `POST /backfill` | `{workerId, cursor?}` | `202 {queued, nextCursor}` (one batch of 100, ID keyset) |
| `GET /jobs?workerId=` | `workerId` optional (filters by that worker's model profile) | `{counts:{queued,leased,completed,failed}, jobs[≤50 newest]}` |
| `GET /jobs/{id}` | — | `{job}` |
| `POST /jobs/{id}/retry` | failed jobs only | `200 {queued: 1}` |

Validation: `name` trimmed 1..80; `maxConcurrency` integer 1..8;
`modelId`/`modelRevision` match `^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$` (case-sensitive).
`POST /jobs` enqueues only owned, active image files for the worker's exact profile; already-enqueued `(fileId, task, modelId, modelRevision)` tuples are skipped, so enqueue/backfill are safely repeatable.
`Worker = {id, name, modelId, modelRevision, status, lastSeenAt, createdAt, maxConcurrency, enrollmentExpiresAt}` with `status ∈ pending|active|paused|revoked`.
`AdminJob = {id, fileId, status, attempt, modelId, modelRevision, errorCode, updatedAt, result}` with `status ∈ queued|leased|completed|failed`, `attempt ≤ 3`, `result = {labels:[…]} | null`.

## 5. Worker API (`/api/worker/v1`)

### 5.1 Enrollment & session (no lease token)

| Method & path | Auth | Body | Returns |
|---|---|---|---|
| `POST /register` | enrollment token in body | `{enrollmentToken, protocolVersion:1, capabilities:["image.classification"], modelId, modelRevision}` | `201 {workerId, credential}` |
| `POST /session` | `Bearer <credential>` | — | `200 {accessToken, expiresAt, workerId}` |
| `POST /heartbeat` | `Bearer <session>` | — | `200 {status:"active"}` |

Malformed registration, incorrect protocol version or capabilities → `400`. A used/expired token or wrong model profile → `401`.
Heartbeat refreshes `lastSeenAt` but does **not** extend session expiry — open a new session before 15m elapse; a superseded/expired session fails every call with `401`.

### 5.2 Job loop (session bearer **and** `X-Lease-Token`)

| Method & path | Returns | Notes |
|---|---|---|
| `POST /jobs/claim` `{waitSeconds?: 0..20}` | `200 {job}` or `{job:null}` | Atomic lease; §6 |
| `GET /jobs/{id}/input` | `200 image/webp` (384px preview) | Private, `Cache-Control: private, no-store`; §6 |
| `POST /jobs/{id}/renew` | `200 {leaseExpiresAt}` | +120s from now |
| `POST /jobs/{id}/release` | `200 {status: queued\|failed}` | Voluntary give-back |
| `POST /jobs/{id}/fail` `{code, retryable}` | `200 {status: queued\|failed}` | §7 |
| `POST /jobs/{id}/complete` `{schemaVersion:1, result}` | `200 {status:"completed"}` | §7 |

`ClaimedJob = {id, task:"image.classification", schemaVersion:1, modelId, modelRevision, attempt, leaseToken, leaseExpiresAt, input:{type:"image", rendition:"preview-384", mimeType:"image/webp"}}`.
`{job:null}` means "nothing available in the wait window or worker at capacity" — it is not an error; loop with backoff. Claim itself needs only the session bearer; the other five require `X-Lease-Token`.

### 5.3 Worker client requirements (SDK)

- Configured HTTPS base URL above; internal URL only via explicit unsafe opt-in. No redirects, no server-supplied URLs, no storage credentials.
- Keep session/lease tokens in memory only; never in argv or logs.
- Plugin handler receives preview **bytes + job descriptor only** (no tokens) and must return the inner result `{labels:[…]}` (or raise an allowlisted failure, §7). The built-in synthetic plugin is for tests only; no real model ships in this milestone.

## 6. Lease behaviour

- **TTL 120s** from claim (`leaseExpiresAt`). Long inference must call `renew` before expiry; renewing after expiry → `409`.
- **Atomic claim, serialized per worker.** At most one job per claim, enforcing `maxConcurrency` (1..8) **including simultaneous claims**. Expired leases are reclaimed on demand; `waitSeconds>0` long-polls for a wakeup but must also work with no Redis present.
- **Attempt cap 3.** Each claim increments `attempt`. On expiry/release/failure the job requeues after 5s then 10s while attempts remain and the failure is retryable, becomes `failed` at the cap, and at the cap an expired lease is *not* auto-reclaimable — an admin must `POST /jobs/{id}/retry`.
- **Stale-lease safety:** renew/release/fail/complete/input with an expired, superseded, completed, or foreign lease → `409 INVALID_LEASE` (input, missing or foreign jobs → `404`). Stale calls never overwrite stored results. Pause/revoke releases leases the same way.
- **Idempotent completion:** repeating `complete` with the identical result from the same accepted lease returns `200 {status:"completed"}` again; a *different* result under that lease → `409`.
- **Input integrity:** `input` returns only the metadata-stripped 384px WebP preview — never the original, never a URL. Lease hash/expiry, worker, owner, file-active, and ownership are re-checked before *and* after rendering; discard partial bytes on disconnect.
- **Session vs lease clocks are independent:** a 15m session may span several 120s leases; a lease does not outlive a paused/revoked/superseded session.

## 7. Results & failures

**Result** (inner, stored verbatim): `{labels: [{label, score}]}` — strict, no extra fields anywhere;
1..64 labels; each `label` trimmed printable 1..80 chars; labels distinct **case-insensitively** (server-enforced — schema cannot express it); each `score` is a number 0..1.
Example: `{"labels":[{"label":"cat","score":0.93},{"label":"indoor","score":0.21}]}` sent as `{"schemaVersion":1,"result":{…}}`.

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
| 409 | `INVALID_LEASE`, `AI_JOB_NOT_FAILED`, `AI_WORKER_STATUS_CONFLICT` | Stale lease / wrong state |

| 500 | `INTERNAL_SERVER_ERROR` | Unexpected; no details leaked |

## 9. Running an external worker

Use the [Python worker guide](../../../worker/README.md) for enrollment, Docker and a CPU plugin. The SDK is optional. Other clients follow the same JSON interface and must authenticate each call on the original HTTPS origin. Keep the long-lived credential in protected storage, and keep session and lease tokens in memory. Never log HTTP headers, enrollment bodies, previews or model output.

The worker API has **no** endpoint for listing files or choosing a file by ID. Workers for the same owner, model ID and revision form one pool. Adding a worker to that pool authorizes it for already queued jobs. Revoking the worker blocks future requests but cannot recall previews it already received. Use only machines and plugins you trust.
