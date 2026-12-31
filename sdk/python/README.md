# 9Drive worker Python SDK

Independent, standard-library-only Python 3.10+ SDK for the `/worker/v2/processing` worker API. It does not import the application backend or the AI worker package.

`ProcessingWorker` supports the processing namespace. `NativeClient` provides lower-level media, compression and AI transports; the application schedules heartbeats, renewals and handlers for those namespaces.

Base URL: `https://<host>/api/worker/v2/processing` (the client also normalizes an origin or `/api` URL to the namespace path). HTTPS is required; plain HTTP is rejected unless `allow_insecure_http=True` (or `NINE_DRIVE_ALLOW_HTTP=1`) is set explicitly for isolated tests. Redirects and environment proxies are never followed, and credentials/leases stay in headers only.

## Tasks

- `image.rendition`
- `video.rendition`
- `video.frame`
- `ai.preview`
- `people.thumbnail`
- `people.grouping`

## Configuration

```python
from nine_drive_processing import Config, Client

config = Config(
    "https://drive.example.com/api/worker/v2/processing",
    "<worker bearer token>",
)
client = Client(config)
client.heartbeat(
    ["image.rendition", "video.frame"],
    concurrency=2,
    resources={"cpuPercent": 25, "hostId": "home-worker"},
    capabilities={"tasks": [{"task": "image.rendition", "inputFormats": ["image/jpeg"]}, {"task": "video.frame"}]},
)
```

`Config.from_env()` reads `NINE_DRIVE_PROCESSING_URL` and `NINE_DRIVE_PROCESSING_TOKEN` (falling back to `NINE_DRIVE_WORKER_URL` and `NINE_DRIVE_WORKER_TOKEN`). Tokens are never placed in URLs or included in error messages or `repr`.

## Client API

- `heartbeat(tasks, concurrency, resources=None, capabilities=None)` → `POST /heartbeat`
- Heartbeats use the strict `{ "protocolVersion": 2, "capabilities": { ... } }` envelope.
- `cancel(lease)` and `retry(lease)` surrender the current attempt with an empty JSON body; never reuse the lease afterward.
- `claim(max_input_bytes=None)` → `Lease | None` from `POST /claim`; an optional decimal string narrows input size
- `open_input(lease)` / `stream_input(lease)` / `download_input(lease, path)` → obtain a lease-scoped JSON ticket, then stream directly from HTTPS storage with `If-Match` and exact length checks
- `upload_output(lease, name, source, content_length=None, content_type=...)` → SHA-256, sign, direct HTTPS storage PUT, and acknowledge; `source` may be bytes, a path, a binary file object, or a byte-chunk iterable (then `content_length` is required). Names must be a single flat filename matching `[A-Za-z0-9][A-Za-z0-9_.-]{0,190}`.
- `renew(lease, progress_percent=None, eta_seconds=None)` → `POST /jobs/:id/renew`; extends the local 120-second lease deadline.
- `complete(lease, result)` → `POST /jobs/:id/complete` with `{"result": result}` where `result` is a JSON object.
- `fail(lease)` → `POST /jobs/:id/fail` with `{}`.

Every job request sends `Authorization: Bearer <token>` and `X-Worker-Lease: <leaseToken>`. Most successful mutations return `{}`; output acknowledgement returns 204. A conditional PUT returning 412 still requires acknowledgement. A 202 response triggers direct readback with If-Match, exact size and SHA-256 verification before the final 204. Storage requests never carry worker credentials and never follow redirects. Output sources are spooled to private worker temporary storage before signing, capped at 1 GiB per file (16 GiB for video rendition files); provision scratch capacity before claiming. Lease lifetime is 120 seconds; heartbeat freshness is 45 seconds (the worker sends heartbeats every 15 seconds and renews every 40 seconds).

## Worker loop and task handlers

```python
from nine_drive_processing import Config, JobContext, ProcessingWorker

def handle_rendition(context: JobContext) -> dict:
    context.raise_if_cancelled()
    # Render a valid bounded WebP from context.input_path before uploading.
    output = render_webp(context.input_path, context.job.params)
    context.upload_output("image.webp", output)
    return {"state": "ready", "image": "image.webp"}

worker = ProcessingWorker(
    Config.from_env(),
    {"image.rendition": handle_rendition},
    concurrency=1,
    workspace_root="/path/to/private/scratch",
    scratch_bytes=4 * 1024**3,
    scratch_output_bytes=64 * 1024**2,
)
worker.run(install_signals=True)
```

The example requires an application-provided `render_webp`; copying the source as an output is not a rendition. The runner advertises handlers with heartbeat, claims up to `concurrency` (1–8) jobs, streams each input into a private temporary workspace, renews each lease in the background, uploads handler outputs individually, and completes with the returned result object. Handler exceptions report `fail` with `{}` unless the lease was lost or shutdown cancelled the job. `context.renew(progress_percent=..., eta_seconds=...)` sends progress immediately; `context.set_progress(...)` stores values for the next periodic renewal.

Processing transfers have absolute time limits across ticket issuance, storage I/O and (for upload) acknowledgement/readback. The SDK shuts down active HTTP sockets on lease loss or forced worker shutdown, even while reading or sending. On SIGTERM/SIGINT the runner stops claiming and heartbeating, drains active jobs up to `shutdown_timeout`, then cancels the remaining jobs. Handlers and custom input iterators must still cooperate with cancellation; the SDK cannot interrupt arbitrary handler code, filesystem calls or the system DNS resolver. Use `context.raise_if_cancelled()` and propagate cancellation to child processes you create.

`scratch_bytes` is an optional total byte budget for one runner, split across concurrent slots. Absent a configured budget the runner uses free space on `workspace_root` (the system temp directory by default). It checks free space before each claim, leaves a 256 MiB filesystem margin, and holds reservations for in-flight claims and jobs through workspace cleanup. It defers polling when no slot can fit an input. `scratch_output_bytes` reserves per-job space for handler outputs and intermediate files; it defaults to 1 GiB, or 32 GiB if advertising `video.rendition`. The runner separately reserves room for one upload spool in the same workspace, up to the smaller of this setting and the protocol file limit, and serializes uploads within one job. Handlers must stay within `context.scratch_output_bytes` while writing files. Separate processes do not share these reservations; use a dedicated filesystem or hard quota to enforce the budget.

For `ai.preview` range jobs, explicitly advertise `capabilities={"tasks": [{"task": "ai.preview", "rangeInput": True}]}` only when the handler supports them. For these jobs `context.input_path` is `None`; use `context.range_input.size` and `context.range_input.read(start, end)` with inclusive byte offsets. The source size is numeric and at most 10 GiB. Each read is at most 1 MiB; the lease permits at most 12 reads and 8 MiB total. Reads are lease-bound and enforce exact partial responses. Source-backed jobs download to `input_path`. For `people.grouping`, `input_path` is `None`, `context.job.params["request"]` contains bounded metadata, and the handler returns its proposal directly without uploading files. Low-level clients may call `client.range_input(lease)` and `client.claim(max_input_bytes="123456")`; the optional claim limit is a non-negative decimal string. The server enforces the aggregate range budget even if multiple readers are created.

`examples/simple_worker.py` is a JPEG-only example using optional Pillow with WebP support. See `contracts/worker/v2/PROTOCOL.md` for task artifact requirements. The shared `sdk/processing-artifact-fixtures.json` illustrates valid and invalid consumer shapes (validity assumes referenced files contain valid media). The SDK transports both; it does not validate or publish results. A successful completion only closes the lease; consumers independently check files and metadata.

## Other native v2 namespaces

`NativeClient(url, token, namespace)` supports the separate `media`, `compression`, and `ai` credential planes. It never sends file contents to a control endpoint. All storage operations use verified HTTPS, with no redirects, environment proxies, cookies, worker bearer, AI session or lease headers. A caller must discard partial destinations on any exception and stop work immediately if a lease is lost.

For media, heartbeat with `{"formats": ["image/jpeg"], "concurrency": 1}`, claim a job, and call `download_input(lease, destination, max_bytes=...)` to fetch its ticket and stream the exact claimed `sizeBytes` from storage. `media_result(lease, webp)` hashes a WebP of at most 2 MiB locally, signs, PUTs and acknowledges the result, then closes the lease. The worker must decode and validate its output before publishing; the SDK performs structural checks, not image decoding. Keep renewing during long work.

For compression, `claim(max_input_bytes="...")` can narrow capacity. `download_input` uses the `/direct` input ticket and `If-Match`. Compute the output size and SHA-256 on the worker and call `compression_declare(lease, size, mime, digest)`. Starting at the returned offset, use the returned `chunkSize` to read a part, then call `compression_chunk(lease, chunk, offset, total)`. This requests a part URL, PUTs directly and acknowledges it; use only the returned acknowledged offset to resume. Once all parts are acknowledged, `compression_verify(lease, destination, max_bytes=...)` obtains a direct verification ticket, rereads the staged object and verifies its SHA-256. Complete using `action(lease, "complete", {"sourceDigest": ..., "outputDigest": ..., "repaired": False, "normalized": False})`; verify source and output locally before completion. No relay or local fallback exists.

For AI, enroll with `register` then exchange the worker credential for a session with `session`; use the session token in a new client and refresh before expiry. AI bearer requests include `X-AI-Schema-Version: 4`. For `face.analysis` and `image.embedding`, supply `profile_digest_for` to look up the trusted digest locally by exact `(task, model_id, model_revision)`; the SDK rejects missing or mismatched profile digests before fetching. `frames(lease)` returns bounded, digest-verified WebP byte strings, each fetched from signed HTTPS storage. It accepts optional `max_bytes` and `max_frames` lower limits. `input(lease, max_bytes=...)` and `download_input(...)` are single-frame conveniences and reject multi-frame responses; use `frames` for video. Do not log previews or descriptors. Finish with `action(lease, "complete", {"schemaVersion": 4, "result": result})` or a protocol-valid failure; see `contracts/worker/v2/AI.md` for payload and consent requirements.

`NativeClient` does not schedule heartbeat or renewals. Use private worker scratch space with appropriate resource limits and cleanup; never log credentials, lease tokens, signed URLs, media, results or provider diagnostics. The server is authoritative for lease and publication decisions.

## Tests

Run each affected file separately from `9drive/backend`:

```sh
../scripts/safe-check.sh bash -c 'cd ../sdk/python && PYTHONPATH=. python3 -m unittest discover -s tests -p test_processing.py'
../scripts/safe-check.sh bash -c 'cd ../sdk/python && PYTHONPATH=. python3 -m unittest discover -s tests -p test_native.py'
../scripts/safe-check.sh bash -c 'cd ../sdk/python && PYTHONPATH=. python3 -m unittest discover -s tests -p test_direct_processing.py'
```

Fixtures use isolated loopback servers; storage transfers require verified HTTPS even in tests.
