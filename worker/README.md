# External image worker

First [enable v1 on the server and rebuild the web app](../docs/core-and-ai.md). A default core installation has no worker API or registration UI.

The worker pulls jobs from 9Drive over HTTPS. Run it on a trusted Linux/macOS host (Python 3.10+, standard library only) reachable over your tailnet. It receives private, metadata-stripped WebP frames, not original media, public download URLs or storage credentials. Previews and session/lease tokens are held in memory only. Keep the host clock synchronized.

Animated GIF/WebP jobs automatically use up to four distinct frames, except captioning selects one representative frame. Only `face.analysis` can receive sampled video frames, subject to the server allowlist, `VIDEO_FACE_ANALYSIS_ENABLED=true` (default off) and separate video and face consent.

The claim describes each WebP. `Client.frames(lease)` reads either one raw `image/webp` or `application/json` containing `{"frames":["<base64 WebP>","<base64 WebP>"]}` (2–4 frames, 12 MiB JSON maximum, 2 MiB per decoded WebP). The runner combines per-frame plugin results and adds `frameIndex` to faces, objects and OCR lines. **Plugins must not add this field themselves.** Direct protocol clients must first fetch input on the current lease and include the zero-based index of the returned frame on each spatial entry (integer 0–3, always 0 for one frame).

## Enroll and run

In **Settings → Administration → Machine learning → Register worker**, approve the tasks this host supports. OCR, captioning, classification and object detection need only the task name in the UI. On the worker host, fill in your plugin's actual `modelId` and `modelRevision` for those tasks in the configuration below. For image embeddings and face analysis, copy the exact model and revision approved by the admin. One credential covers 1–32 distinct grants. Use the same concrete settings for `register` and `run`.

```sh
cd worker
export NINE_DRIVE_GRANTS='[{"task":"image.embedding","modelId":"sample/encoder","modelRevision":"v1"},{"task":"image.ocr","modelId":"sample/reader","modelRevision":"v2"}]'
# Replace the example host with your trusted HTTPS origin.
export NINE_DRIVE_WORKER_URL=https://drive.example.com/api/worker/v1
# Optional credential location:
export NINE_DRIVE_CREDENTIAL_FILE="$HOME/.config/9drive-worker/credential.json"
```

Refresh workers after enrollment. Select a worker and one grant before **Try one image** or **Queue my library**. Any of your active workers matching that triple may receive the preview. [Automatic processing](../docs/core-and-ai.md#upload-processing-and-consent) requires a separate opt-in for new uploads. The server stores validated outputs privately in MySQL until result deletion, reprocessing or permanent file deletion; Trash and revocation do not erase results. Only classification labels are visible to the owner-admin. `face.analysis` requires separate consent for face locations and biometric vectors. See [all six result formats](../contracts/worker/v1/PROTOCOL.md#7-results--failures) and the [optional CPU model example](examples/real_models/README.md).

Pipe the one-time token from your secret manager into `python -m nine_drive_worker register`, or use this Bash prompt. Do not put it on the command line, in shell history, or in logs. Disable shell tracing first.

```bash
set +x
IFS= read -r -s -p 'Enrollment token: ' enrollment_token; printf '\n'
printf '%s\n' "$enrollment_token" | python -m nine_drive_worker register
unset enrollment_token
```

Registration creates a mode-0600 credential file and refuses to overwrite it. Keep it in a private directory outside the source tree. It is bound to the configured endpoint and grant set; configure the same values on subsequent runs. Use one process per credential. To rotate a credential or recover from a failed enrollment that consumed the token, revoke that worker in 9Drive, remove its local credential, and enroll a new worker. The SDK takes no passwords, storage secrets, or enrollment tokens from arguments or the environment.

From another working directory, set `PYTHONPATH` to the absolute path to `worker/`. The continuous runner uses long polling, refreshes its short-lived session automatically, and renews the active lease in the background during processing. It runs one job at a time; use separately enrolled workers for parallel inference. On interrupt or SIGTERM it attempts to release the current lease; 9Drive recovers expired leases if the process dies or loses connectivity. In-process plugins cannot be forcibly stopped on lease loss, but their outputs are discarded.

```sh
PYTHONPATH="$PWD:$PWD/examples" python -m nine_drive_worker run --plugin local_tasks:process
```

`--once` makes one immediate claim after authentication and heartbeat. It exits 0 for a completed job or an empty queue, and nonzero for failure or lost lease. The explicitly selected `synthetic` plugin returns a task-specific fixture (for classification, the terminal `other` fallback alone); it is for disposable test data only and never runs by default:

```sh
python -m nine_drive_worker run --once --plugin synthetic
```

For isolated container integration tests only, set `NINE_DRIVE_WORKER_URL=http://frontend/api/worker/v1` and `NINE_DRIVE_ALLOW_HTTP=1`. Never do this for a production worker: its credential and preview bytes would be sent in plaintext. The SDK does not follow redirects, use environment proxies, or consume job-provided URLs.

## Plugin contract

Provide a trusted synchronous Python `module:function` on `PYTHONPATH`. See [`examples/local_tasks.py`](examples/local_tasks.py) for an adapter to a local model. The function receives `preview: bytes` (a WebP up to 2 MiB) and an immutable `nine_drive_worker.Job` (`id`, `task`, `schema_version`, `model_id`, `model_revision`, `attempt`, `rendition`, `mime_type`, `taxonomy_version`). `taxonomy_version` is set only for `image.classification` and pins the immutable catalogue version the result must use. The server supplies `preview-1536` for OCR and face analysis, and `preview-384` for other tasks. The number is the maximum longer edge, not the actual size; inputs are never upscaled. Read `job.rendition` rather than assuming a size, and upgrade workers that only support `preview-384` before enabling the higher rendition. The plugin receives no credentials or lease tokens. Dispatch on `(job.task, job.model_id, job.model_revision)` and return the inner JSON result, e.g. for `image.classification`:

```python
{
    "taxonomyVersion": 1,
    "labels": [
        {"label": "animal", "score": 0.91, "children": [{"label": "cat", "score": 0.84}]},
        {"label": "person", "score": 0.86},
    ],
}
```

Classification always uses the depth-2 taxonomy shape, validated against the job's pinned version (see [protocol §7.1](../contracts/worker/v1/PROTOCOL.md#71-classification-taxonomy-pinned-per-job)): 1–12 roots, at most 4 children per root, at most 64 total nodes, exact master labels from that catalogue, and case-folded duplicates rejected per level. A root with `requiresChild` must emit at least one child; the single terminal `other` root is exclusive and childless. Labels are trimmed, printable, NFC, and at most 80 UTF-16 units; scores are finite 0..1 presence scores. Do not add fields. The server remains the final validator; the SDK rejects taxonomy-independent shape errors and, when the worker endpoint's current catalogue matches the pinned version, semantic errors locally. SDK users can read the current catalogue with `Client.taxonomy()`; plugins must not assume a newer catalogue reinterprets older queued jobs. Raise `nine_drive_worker.PluginError("TEMPORARY")` for a recoverable failure; `UNSUPPORTED`, `INVALID_INPUT`, and `INFERENCE_FAILED` are terminal. Unhandled plugin exceptions are reported without details. Plugins execute in the worker process and are **not sandboxed**. Use local inference code you trust; do not persist, log, or send preview data elsewhere.

## Docker and tests

From `worker/`, build with `docker build -t 9drive-worker .`. Use a persistent named volume at `/home/worker/.config/9drive-worker`. These example commands expect the grant array and endpoint to already be exported, and stdin for `register` to be piped from your secret source:

```sh
printf '%s\n' "$enrollment_token" | docker run --rm -i --network host \
  -v 9drive-worker-creds:/home/worker/.config/9drive-worker \
  -e NINE_DRIVE_GRANTS -e NINE_DRIVE_WORKER_URL 9drive-worker register
unset enrollment_token
docker run --rm --network host -v 9drive-worker-creds:/home/worker/.config/9drive-worker \
  -e NINE_DRIVE_GRANTS -e NINE_DRIVE_WORKER_URL 9drive-worker run --once --plugin synthetic
```

Use host networking on Linux only when needed to reach the tailnet; otherwise use a network with the required routing. The image runs as UID/GID 10001; a bind-mounted credential directory must be writable by that user. For a real model, extend the image with your plugin and dependencies.

Run the SDK tests with `python -m unittest discover -s tests` from `worker/`. They use a loopback server and invented credentials, never a deployed instance.

## Verify the connection with a CPU classifier

The `palette` Docker target includes a small Pillow plugin that measures color proportions in a downsampled preview and maps obvious colors conservatively onto taxonomy v1 labels (`other` otherwise). Its scores are fractions of the sample, **not** semantic confidence. It does not identify people or objects and needs no downloaded model. In Settings register a worker with task `image.classification`, model ID `example/palette`, revision `v1`, concurrency `1`. On the worker host, in Bash from `worker/`, replace `drive.example.com` with your server:

```bash
set +x
docker build --target palette -t 9drive-palette .
export NINE_DRIVE_GRANTS='[{"task":"image.classification","modelId":"example/palette","modelRevision":"v1"}]'
export NINE_DRIVE_WORKER_URL=https://drive.example.com/api/worker/v1
args=(-e NINE_DRIVE_GRANTS -e NINE_DRIVE_WORKER_URL
      -v nine-palette:/home/worker/.config/9drive-worker)
read -rs -p 'One-time enrollment token: ' token; echo
printf '%s\n' "$token" | docker run --rm -i "${args[@]}" 9drive-palette register
unset token
docker run --rm "${args[@]}" 9drive-palette
```

The container needs outbound HTTPS access to the coordinator via your tailnet. Do not publish ports. Use a separate named volume for each worker identity. In Settings refresh the worker list. For a small trial, select classification and **Try one image** (or `POST /api/system/ai/jobs`); the **Queue my library** control instead queues the eligible library in batches. Refresh jobs to see the result. Any of your approved classifiers can claim the job, so pause other classifiers if you want to test this specific plugin. A model ID is not remote attestation.

### OCR rollout

OCR plugins can return text alone or text with detailed `lines`. The runner assigns `frameIndex` to each line before completion. Empty detections use `{"text":""}`. Deploy the API and SDK together.

The built-in reader keeps lines with at least one Unicode letter or number and mean CTC emission confidence ≥ 0.60. Each line contains `text`, recognition `score`, and a normalized preview `box` (`[left, top, right, bottom]`). Newline-joined text is capped at 256 lines and 8192 UTF-16 units including separators.

### Built-in SigLIP selection

Scores are raw sigmoid image–prompt matches, not object detector probabilities. The INT8 profile keeps concrete labels scoring at least 0.001 and at least half the strongest root. Optional children must meet the same floor and half their parent score. These are selection heuristics, not a statistical calibration. When no root qualifies, use the exclusive terminal if present, otherwise the highest concrete label. Required children retain a best-child fallback. Existing results need reprocessing; embedding vectors and the vector space are unchanged.
