# 9Drive TypeScript worker SDK

Independent, zero-dependency TypeScript client and worker runtime for the authenticated `/worker/v2/processing` protocol. The SDK runs on Bun 1.5.0 and imports only built-ins and protocol types. It does not import Prisma, backend application code, storage providers, or encoders.

The SDK also exports `NativeWorkerClient`, a **low-level** client for the separate
media, compression and optional AI namespaces. Together with the processing
client these cover all 16 native v2 tasks. `MEDIA_TASKS`, `COMPRESSION_TASKS`,
`PROCESSING_TASKS` and `AI_TASKS` list the task names; discovery may omit AI
tasks when AI is disabled. Each namespace has a separate credential plane.

```ts
import { NativeWorkerClient } from '@9drive/processing-worker-sdk'

const signal = new AbortController().signal
const client = new NativeWorkerClient('https://drive.example.com/api', 'compression', token)
await client.heartbeat({ tasks: ['image.compress'], concurrency: 1 }, signal)
const job = await client.claim(signal)
if (job) {
  // Download and encode the leased input, renewing while work is in progress.
  // Declare output with openOutput, upload bounded chunks with putOutput,
  // Reconcile the offset, verifyOutput, then send the source and output proofs.
}
```

For media, advertise `{formats, concurrency}`, request byte ranges with
`input(job, signal, {start, end})`, and publish the WebP with `mediaResult`.
For compression, advertise `{tasks, concurrency}` and use `openOutput` and
`putOutput` with the server's acknowledged offset. Call `verifyOutput(job, {bytes, digest}, signal)`
to read the staged output directly and verify SHA-256. Send `{sourceDigest, outputDigest, repaired, normalized, partialFrames?}`
to `complete` only after local media validation. For AI, register with concrete grants, open
a session with the long-lived credential, then call `setToken` with the session
access token; heartbeat capabilities can be `{}`. Renew sessions before expiry.
AI bearer requests require `X-AI-Schema-Version: 4`, sent by the client. Registration and heartbeat keep `protocolVersion: 2` and send `aiSchemaVersion: 4`,
advertised in discovery at `namespaces.ai.aiSchemaVersion`. AI claims require
`schemaVersion: 4`. AI completion is `{schemaVersion: 4, result}`; fail uses an allowlisted code
and `retryable`. `cancel` voluntarily releases an AI lease, while `retry`
reports a retryable failure. For `face.analysis` and `image.embedding`, pass a
`profileDigestFor` option that looks up the expected digest in your trusted local
catalog by exact grant tuple, or returns `undefined` for an unknown tuple. The
client requires a match before returning the claim or requesting input. A digest
on an open-task claim is rejected. The client does not validate profile-specific
result content. Consult the actual v2 routes and
`contracts/worker/v2/AI.md` for task-specific result and input contracts.

The worker renews leases and runs its own handlers. Consume or cancel responses from `input` and `taxonomy`.
Media and compression inputs come directly from signed S3 URLs. Verify the exact streamed length against the claim
or requested range and hash the source locally. AI workers use `frames(job, signal)` for bounded WebP previews.
The SDK verifies the length, digest and WebP structure of every frame. `input` accepts single-frame AI jobs.
Never log tokens, leases, inputs, results or raw errors. Abort and discard work on lease loss. Use timeouts and backoff.
Credentials are header-only, redirects are rejected, and HTTPS is
required except for loopback and the internal `backend` host. AI requires HTTPS
unless `allowInsecureAi: true` is explicitly supplied for these local hosts or
the internal `frontend` host. Use the processing
runner below only for processing tasks; it is not a media, compression or AI
runtime.

The package covers both sides of integration:

- `src/client.ts` — HTTP client for heartbeat, claim, input streaming, output streaming, lease renewal, completion and failure.
- `src/runner.ts` — concurrent worker loop with lease renewal, abort propagation, safe scratch directories, host resource reporting and optional host budget hook.
- `src/resources.ts` — truthful OS/cgroup CPU and memory measurements.
- `src/protocol.ts` — task names, bounds, payload validators and stable error codes.
- The backend executable lives at `backend/src/scripts/processing-worker.ts` and uses `backend/src/modules/processing-worker/*` with the backend rendition engines and shared local host budget.

## Protocol summary

Base URL: the deployment origin and optional prefix followed by `/worker/v2/processing`. Pass either the origin/prefix or the full namespace URL to the client; the namespace path is normalized.

Every API request authenticates with `Authorization: Bearer <token>`. Job requests also send `X-Worker-Lease: <leaseToken>`.

| Operation | Request | Body / response |
|---|---|---|
| Heartbeat | `POST /heartbeat` | `{ protocolVersion: 2, capabilities: { tasks: string[], concurrency: 1..8, resources?: object, capabilities?: object } }` → `{}` |
| Claim | `POST /claim` | `{}` or `{ maxInputBytes: string }` → `{ job: null \| { id, task, leaseToken, params, inputBytes: string } }` |
| Input | `GET /jobs/:id/input` | signed HTTPS ticket, followed by a direct GET with exact `inputBytes` |
| Output | `POST /jobs/:id/output/:name` | JSON sign request, direct conditional S3 PUT, JSON acknowledgement |
| Renew | `POST /jobs/:id/renew` | `{ progressPercent?: 0..100, etaSeconds?: 1..604800 }` → `{}` |
| Complete | `POST /jobs/:id/complete` | `{ result: object }` → `{}` |
| Fail | `POST /jobs/:id/fail` | `{}` → `{}` |

Storage requests omit API credentials and reject redirects. Processing and media uploads use conditional creates.
An HTTP 412 response triggers reconciliation. A 202 acknowledgement requires an ETag-bound readback and digest
verification before the final acknowledgement. Only 204 completes the receipt. Grouping jobs exchange bounded
metadata in the claim and completion and transfer no files.

Lease TTL is 120 seconds. Heartbeats run every 15 seconds by default; running jobs renew their own leases every 40 seconds by default. A lost or uncertain renewal aborts only that job's engine signal and never reports completion or failure.

Resource keys are all optional: `cpuPercent`, `memoryBytes`, `memoryLimitBytes`, `gpuMemoryBytes`, `activeJobs`, `hostId`. Values must be measured, never fabricated. The bundled reporter measures CPU from OS counters and memory from cgroup v2/v1 limits with OS fallbacks; it omits GPU memory unless a caller supplies a truthful measurement. Capabilities default to `{ tasks: [{ task, concurrency }] }` for actually resolved engines.

### Error codes

`ProcessingWorkerError.code` is one of `INVALID_JOB`, `INVALID_OUTPUT`, `LEASE_LOST`, `INPUT_UNAVAILABLE`, `OUTPUT_FAILED`. HTTP 401, 403, 404, 409 and 410 on job routes map to `LEASE_LOST`. Redirects are rejected, credentials are never included in error messages, and response JSON is bounded to 64 KiB.

### Safe files

- Each job gets a private `0700` scratch directory from `mkdtemp` under the configured work root (system temporary directory by default).
- Inputs are written once with exclusive create (`wx`) and mode `0600`, checking declared length and actual bytes. Partial files and scratch directories are removed on abort or failure.
- `runProcessingWorker` checks filesystem capacity before each claim and sets `maxInputBytes`. It leaves a 256 MiB filesystem margin, splits the optional total `scratchBytes` (`bigint`) across slots, and accounts for in-flight reservations until cleanup. If no room remains for both input and output, it does not claim. With no explicit `scratchBytes` it budgets from free workspace space.
- Engines receive `{ task, input, outputDir, params, signal, scratchOutputBytes }`. They must keep all output and temporary files within this per-job budget. It defaults to 1 GiB, or 32 GiB when advertising `video.rendition`, and can be set explicitly (`bigint`). The runner checks aggregate output size before upload. Admission cannot constrain arbitrary encoder writes or coordinate multiple processes; provision private scratch with hard filesystem limits.
- Output names must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}$`. Directories, symlinks and path escapes are rejected. Files upload in deterministic order with their real byte length and raw stream body; zero-byte or unreadable files fail the job.
- The backend route accepts at most 64 files, 1 GiB per file and 4 GiB total, except `video.rendition` (7,300 files, up to 16 GiB per file and 32 GiB total).

## Backend executable integration

Run the TypeScript source directly inside the backend service:

```sh
bun run src/scripts/processing-worker.ts
```

Configuration:

| Environment | Meaning |
|---|---|
| `WORKER_URL` | Processing base URL, default `http://backend:4000/worker/v2/processing`. Use HTTPS or loopback/`backend` HTTP. |
| `WORKER_TOKEN_FILE` | Path to the private one-time worker bearer token (`0600`). `WORKER_TOKEN` is also accepted for local tests. |
| `WORKER_TASKS` | Required CSV of tasks this process advertises, e.g. `image.rendition,video.rendition,video.frame`. Duplicates, blanks and unknown tasks are rejected. |
| `WORKER_CONCURRENCY` | Integer 1–8, default `1`. Independent jobs run with separate leases and scratch directories up to this limit. |

Core rendition tasks always come from `modules/renditions/remote-engine.ts` and are integrated statically:

- `image.rendition`
- `video.rendition`
- `video.frame`

Optional AI tasks are loaded lazily only when listed in `WORKER_TASKS`:

- `modules/ai/preview-remote-engine.ts` — `ai.preview`
- `modules/ai/people-remote-engine.ts` — `people.thumbnail`, `people.grouping`

Core and AI builds remain separate: core TypeScript never statically imports `modules/ai`. If an optional task is configured but its module is unavailable, startup fails instead of advertising a capability that cannot run.

Each claimed job acquires a shared local host budget slot (`backend/src/modules/workers/host-budget.ts`, `acquireHostSlot({ task, signal })`) before creating scratch files or downloading input. Host budget settings (`WORKER_BUDGET_DIR`, `WORKER_BUDGET_CPU`, `WORKER_BUDGET_RAM_MB`, `WORKER_BUDGET_GPU_MEMORY_MB`, `WORKER_BUDGET_HEAVY_JOBS`, and optional stale/poll/task-cost settings) are owned by that shared module and apply across all local workers on the host. The slot is released after cleanup, including abort and error paths.

Shutdown (`SIGINT`/`SIGTERM`) aborts in-flight engines and input/output transfers, skips failure reporting for interrupted leases, waits for settled work, and removes scratch files. Never log tokens, input bytes, results or provider errors.

## SDK usage

Import directly from source with Bun or a TypeScript bundler:

```ts
import {
  ProcessingWorkerClient,
  runProcessingWorker,
  type ProcessingEngineOverrides,
} from '@9drive/processing-worker-sdk'

const client = new ProcessingWorkerClient(process.env.WORKER_URL!, token)

const engines: ProcessingEngineOverrides = {
  'image.rendition': {
    execute: async ({ task, input, outputDir, params, signal }) => {
      signal.throwIfAborted()
      // Produce flat files inside outputDir and return the job result object.
      return { state: 'ready', image: 'image.webp' }
    },
  },
}

const controller = new AbortController()
process.once('SIGTERM', () => controller.abort())
process.once('SIGINT', () => controller.abort())

await runProcessingWorker(client, {
  signal: controller.signal,
  tasks: ['image.rendition'],
  concurrency: 2,
  engines,
  workRoot: '/path/to/private/scratch',
  scratchBytes: 4n * 1024n ** 3n,
  scratchOutputBytes: 64n * 1024n ** 2n,
  // Optional shared host budget for external workers:
  acquireSlot: async ({ task, signal }) => {
    signal.throwIfAborted()
    return async () => undefined
  },
  // Optional measured resource provider; omit to use OS/cgroup measurements.
  resources: async ({ activeJobs }) => ({
    cpuPercent: 12,
    memoryBytes: 268_435_456,
    memoryLimitBytes: 2_147_483_648,
    activeJobs,
    hostId: 'worker-host-1',
  }),
})
```

Direct HTTP usage:

```ts
const job = await client.claim(signal)
if (job) {
  await client.downloadInput({ job, destination, signal })
  // run engine, write flat outputs, then:
  await client.uploadOutput({ job, name: 'image.webp', filePath, signal })
  await client.renew(job, { signal, progressPercent: 80, etaSeconds: 5 })
  await client.complete(job, { result: { state: 'ready', image: 'image.webp' }, signal })
}
```

`ProcessingWorkerClient` validates jobs, tasks, output names, progress and resource payloads before sending them. The runner validates engines and concurrency before the first heartbeat, reports active job counts dynamically, renews each job independently, and isolates lease loss to its own job. It does not ship backend engines; external workers must register only engines for their own tasks and permissions.

Task artifact metadata and flat-file requirements are specified in `contracts/worker/v2/PROTOCOL.md` under Consumer artifact contracts. The shared `sdk/processing-artifact-fixtures.json` illustrates valid and invalid consumer shapes (validity assumes the referenced files contain valid media). The SDK transports both; it does not validate or publish results. A successful completion only closes the lease. Size, format, digest, playlist relationships and final publication are checked by the consumer.
## Range input for preview engines

Range input is opt-in. Advertise an `ai.preview` capability descriptor with
`rangeInput: true` only when the engine implements it, for example
`capabilities: { tasks: [{ task: 'ai.preview', concurrency: 1, rangeInput: true }] }`.
For a range-mode job the engine receives `rangeInput: { size, read }` instead
of a downloaded input file. Call `read({ start, end, total: size, signal })`
with inclusive offsets. Each request is limited to 1 MiB, and the job to
12 requests and 8 MiB total; the source size may be at most 10 GiB. The
provided signal is combined with the lease signal. Other jobs continue to use
the downloaded input path.

The low-level client optionally accepts `client.claim(signal, maxInputBytes)`
where `maxInputBytes` is a decimal string. Omitting it preserves the existing
claim behavior; the runner does not set it automatically.
