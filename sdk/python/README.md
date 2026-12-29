# 9Drive worker Python SDK

Independent, standard-library-only Python 3.10+ SDK for the `/worker/v2/processing` worker API. It does not import the application backend or the AI worker package.

`NativeClient` additionally exposes the media, compression and AI v2 transports. These namespaces have separate credentials, leases and wire formats; `ProcessingWorker` is a runner for processing jobs only. Native clients are lower-level: the application must schedule heartbeats, renewals, session refresh and handlers itself.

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
- `claim()` → `Lease | None` from `POST /claim`
- `open_input(lease)` / `stream_input(lease)` / `download_input(lease, path)` → bounded streaming `GET /jobs/:id/input`
- `upload_output(lease, name, source, content_length=None, content_type=...)` → raw streaming `PUT /jobs/:id/output/:name` with exact `Content-Length`; `source` may be bytes, a path, a binary file object, or a byte-chunk iterable (then `content_length` is required). Names must be a single flat filename matching `[A-Za-z0-9][A-Za-z0-9_.-]{0,190}`.
- `renew(lease, progress_percent=None, eta_seconds=None)` → `POST /jobs/:id/renew`; extends the local 120-second lease deadline.
- `complete(lease, result)` → `POST /jobs/:id/complete` with `{"result": result}` where `result` is a JSON object.
- `fail(lease)` → `POST /jobs/:id/fail` with `{}`.

Every job request sends `Authorization: Bearer <token>` and `X-Worker-Lease: <leaseToken>`. Successful mutations must return `{}`. Lease lifetime is 120 seconds; heartbeat freshness is 45 seconds (the worker sends heartbeats every 15 seconds and renews every 40 seconds).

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
)
worker.run(install_signals=True)
```

The example requires an application-provided `render_webp`; copying the source as an output is not a rendition. The runner advertises handlers with heartbeat, claims up to `concurrency` (1–8) jobs, streams each input into a private temporary workspace, renews each lease in the background, uploads handler outputs individually, and completes with the returned result object. Handler exceptions report `fail` with `{}` unless the lease was lost or shutdown cancelled the job. `context.renew(progress_percent=..., eta_seconds=...)` sends progress immediately; `context.set_progress(...)` stores values for the next periodic renewal. On SIGTERM/SIGINT the runner stops claiming and heartbeating, drains active jobs up to a bounded timeout, cancels remaining handlers, discards partial work and removes temporary files.

For `ai.preview` range jobs, explicitly advertise `capabilities={"tasks": [{"task": "ai.preview", "rangeInput": True}]}` only when the handler supports them. For these jobs `context.input_path` is `None`; use `context.range_input.size` and `context.range_input.read(start, end)` with inclusive byte offsets. The source size is numeric and at most 10 GiB. Each read is at most 1 MiB; the lease permits at most 12 reads and 8 MiB total. Reads are lease-bound and enforce exact partial responses. Normal jobs still download to `input_path`. Low-level clients may call `client.range_input(lease)` and `client.claim(max_input_bytes="123456")`; the optional claim limit is a non-negative decimal string. The server enforces the aggregate range budget even if multiple readers are created.

`examples/simple_worker.py` is a JPEG-only example using optional Pillow with WebP support. See `contracts/worker/v2/PROTOCOL.md` for task artifact requirements. The shared `sdk/processing-artifact-fixtures.json` illustrates valid and invalid consumer shapes (validity assumes referenced files contain valid media). The SDK transports both; it does not validate or publish results. A successful completion only closes the lease; consumers independently check files and metadata.

## Other native v2 namespaces

The complete catalogue has 16 tasks: the six processing tasks above, media `image.thumbnail` and `video.thumbnail`, compression `image.compress` and `video.compress`, and AI `image.ocr`, `image.caption`, `image.classification`, `image.object_detection`, `image.embedding` and `face.analysis`. Constants `TASKS`, `MEDIA_TASKS`, `COMPRESSION_TASKS` and `AI_TASKS` list these separately. AI availability and grants are controlled by the server.

```python
from nine_drive_processing import NativeClient

media = NativeClient("https://drive.example.com/api", media_token, "media")
media.heartbeat({"formats": ["image/jpeg"], "concurrency": 1})
lease = media.claim()
if lease:
    with open("private-input", "wb") as source:
        media.download_input(lease, source, max_bytes=100_000_000)
    # Render a WebP using the job descriptor; renew during long work.
    media.media_result(lease, rendered_webp)
```

The example is schematic: use private temporary files and remove them on success, failure and shutdown. Media formats are supported input MIME types; consult the media protocol/configuration for the full list. `media_result` sends a bounded-in-memory WebP as `PUT /result` and terminates the lease. `action(lease, "fail", {"code": "TEMPORARY"})` and the `cancel` and `retry` actions surrender it. Media heartbeat and result responses may be 204.

Compression advertises `{"tasks": ["image.compress"], "concurrency": 1}`. Download to a private file, compute the output size and SHA-256, then call `compression_declare(lease, size, mime, digest)`. Send each chunk with `compression_chunk(lease, bytes, offset, total)`, using the server's returned `offset` and `chunkSize`; honor acknowledged offsets and never assume an interrupted chunk was accepted. Complete with `action(lease, "complete", {"normalized": False})`; this is a handoff for trusted validation, not proof that the result passed validation. `action(..., "skip", {"reason": "unsupported"})` and fail/cancel/retry are also available.

For AI, construct a client with an enrollment token and call `register(enrollment_token, grants)` once. Store the returned credential securely; use a client with that credential to call `session()`, then construct a client with the returned access token. Refresh the session before its expiry, coordinating concurrent jobs because a new session supersedes the old one. AI bearer requests require `X-AI-Schema-Version: 4`, sent by the client. Registration and heartbeat send `protocolVersion: 2` and `aiSchemaVersion: 4`; discovery advertises this under `namespaces.ai.aiSchemaVersion`. AI heartbeat capabilities can be `{}`; `claim(wait_seconds=0)` accepts up to 20 seconds. `input(lease, max_bytes=12 * 1024 * 1024)` returns bytes and content type: one WebP or a JSON frame envelope. `taxonomy()` fetches the classification catalogue. Complete with `action(lease, "complete", {"schemaVersion": 4, "result": result})`, or use `fail` with an allowlisted code and `retryable`, or `release` for neutral surrender. For `face.analysis` and `image.embedding`, pass `profile_digest_for` when constructing the client that claims jobs or downloads input. It must look up the trusted digest in your local profile catalog by `(task, model_id, model_revision)` and return `None` for an unknown tuple. Do not echo the digest from a response. The client rejects missing or mismatched digests before input and rejects a digest on open-task claims. It does not validate profile-specific result content. See `contracts/worker/v2/AI.md` for exact grants, input and result schemas, consent requirements and limits.

`NativeClient` does not run a heartbeat or renewal thread. Renew well before expiry, stop processing on lease/auth loss, and never log job inputs, results, credentials or proofs. Its conservative local deadline does not replace server lease checks. `download_input` requires an explicit byte limit and a writable binary file; discard partial output on any exception. `input` buffers and is intended for bounded AI previews only. `NativeLease` hides its token in `repr` and removes it from the job descriptor. Avoid logging the descriptor as it may contain sensitive metadata.

## Tests

From this directory:

```sh
PYTHONPATH=. python -m unittest discover -s tests
```

Tests use local loopback mock servers with explicit HTTP opt-in; production defaults remain HTTPS-only.
