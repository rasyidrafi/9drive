# External AI worker

[Enable AI](../docs/core-and-ai.md). Run Python 3.10+ on a trusted host with synchronized time and outbound HTTPS. The SDK uses the standard library. Never log previews, results or credentials.

## Enroll and run

In **Settings → Workers → AI → Register worker**, approve the tasks this host supports. OCR, captioning, classification and object detection need only the task name in the UI. On the worker host, fill in your plugin's actual `modelId` and `modelRevision` for those tasks in the configuration below. Copy the admin-approved image embedding model and revision. Face analysis is locked to the [verified YuNet + EdgeFace-S GAMMA release](examples/real_models/FACE_MODELS.md). One credential covers 1–32 distinct grants. Use the same concrete settings for `register` and `run`.

```sh
cd worker
export NINE_DRIVE_GRANTS='[{"task":"image.embedding","modelId":"sample/encoder","modelRevision":"v1"},{"task":"image.ocr","modelId":"sample/reader","modelRevision":"v2"}]'
# Replace the example host with your trusted HTTPS origin.
export NINE_DRIVE_WORKER_URL=https://drive.example.com/api/worker/v2/ai
# Optional credential location:
export NINE_DRIVE_CREDENTIAL_FILE="$HOME/.config/9drive-worker/credential.json"
```

Send the one-time token on stdin, not in arguments or environment variables:

```bash
set +x
IFS= read -r -s -p 'Enrollment token: ' enrollment_token; printf '\n'
printf '%s\n' "$enrollment_token" | python -m nine_drive_worker register
unset enrollment_token
```

Keep the 0600 credential outside the checkout. Use one process per credential with the same endpoint and grants. For rotation or lost registration, revoke the worker, remove its credential and re-enroll.

```sh
PYTHONPATH="$PWD:$PWD/examples" python -m nine_drive_worker run --plugin local_tasks:process
```

Use `--once` for one immediate claim (empty queue also exits 0). The runner renews leases and discards results on lease loss. Select **Try one image** to verify enrollment. Automatic processing and biometric storage require separate consent.

The native AI v2 protocol registers with `protocolVersion: 2` and sends heartbeat `{ "protocolVersion": 2, "capabilities": {} }`. Claim via `POST /claim`; claims and completion envelopes use `schemaVersion: 2`. Use the returned `leaseToken` only in the `X-Worker-Lease` header. `POST /jobs/:id/cancel` and `/retry` accept `{}`; cancel releases the lease and retry reports a temporary retryable failure. Legacy v1 paths and lease headers are not accepted.

## Plugin contract

Implement a trusted synchronous `process(preview: bytes, job)` as in [local_tasks.py](examples/local_tasks.py). Dispatch on task, model ID and revision. Return the inner [result format](../contracts/worker/v2/PROTOCOL.md#7-results--failures); classification must use the pinned taxonomy. Use `job.rendition` for the maximum edge: 1536 px for OCR and faces, 384 otherwise.

The claim describes each WebP. `Client.frames(lease)` reads either one raw `image/webp` or `application/json` containing `{"frames":["<base64 WebP>","<base64 WebP>"]}` (2–4 frames, 12 MiB JSON maximum, 2 MiB per decoded WebP). The runner combines per-frame plugin results and adds `frameIndex` to faces, objects and OCR lines. **Plugins must not add this field themselves.** Direct protocol clients must first fetch input on the current lease and include the zero-based index of the returned frame on each spatial entry (integer 0–3, always 0 for one frame).

For `face.analysis`, register `nine-drive/yunet-edgeface-s-gamma` at `yunet23mar-edgeface-s-gamma-v1` (YuNet + EdgeFace-S GAMMA). The plugin returns up to 64 candidates per frame, each with `box`, detector `score`, a normalized 512-element `vector`, and `quality` with `size`, `sharpness`, `exposure`, `pose`, and `visibility` in [0,1]. Do not truncate to 16 inside the plugin. The runner associates only mutually unique motion/appearance candidates between consecutive sampled frames, and leaves ambiguous or interrupted tracks separate. It picks the best face in each track by the sum of its quality signals, breaking ties by detector score and then earlier frame. It ranks tracks the same way and delivers at most 16. Only the representative carries a vector and quality; the runner adds plain `observations` for linked frames. These heuristics do not establish identity across files.

Run one face job per worker process, with two CPU inference threads and one inter-op thread; avoid nested OpenCV/BLAS pools. Built-in model setup and verification are documented in the [real-model example](examples/real_models/README.md). Never log predictions, preview bytes, or embeddings.

Run `python -m unittest discover -s tests` from `worker/`. See the [real-model example](examples/real_models/README.md).

## Verify the connection with a CPU classifier

The `palette` Docker target includes a small Pillow plugin that measures color proportions in a downsampled preview and maps obvious colors conservatively onto taxonomy v1 labels (`other` otherwise). Its scores are fractions of the sample, **not** semantic confidence. It does not identify people or objects and needs no downloaded model. In Settings register a worker with task `image.classification`, model ID `example/palette`, revision `v1`, concurrency `1`. On the worker host, in Bash from `worker/`, replace `drive.example.com` with your server:

```bash
set +x
docker build --target palette -t 9drive-palette .
export NINE_DRIVE_GRANTS='[{"task":"image.classification","modelId":"example/palette","modelRevision":"v1"}]'
export NINE_DRIVE_WORKER_URL=https://drive.example.com/api/worker/v2/ai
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
