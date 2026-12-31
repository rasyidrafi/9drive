# External AI worker

[Enable AI](../docs/core-and-ai.md). Run Python 3.10+ on a trusted host with synchronized time and outbound HTTPS. The SDK uses the standard library. Never log previews, results or credentials.

## Enroll and run

In **Settings → Workers → AI → Register worker**, approve the tasks this host supports. OCR, captioning, classification and object detection need only the task name in the UI; supply the plugin's actual `modelId` and `modelRevision` in the worker configuration. For Face and image embedding choose an approved profile and copy its exact model tuple. One credential covers 1–32 distinct grants, including multiple profiles of the same pinned task. Use the same concrete settings for `register` and `run`.

```sh
cd worker
export NINE_DRIVE_GRANTS='[{"task":"image.ocr","modelId":"sample/reader","modelRevision":"v2"}]'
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

Use `--once` for one immediate claim (empty queue also exits 0). The runner renews leases and discards results on lease loss. It waits at most two minutes for local admission and gives inference up to 20 minutes. The reusable plugin process is stopped on an inference timeout or lease loss; a timeout is reported as a temporary failure if the lease is still live. The server caps each attempt's lease at 30 minutes. Select **Try one image** to verify enrollment. Automatic processing and biometric storage require separate consent.

AI uses `/worker/v2/ai`. Every bearer-authenticated AI request, including session exchange, requires `X-AI-Schema-Version: 4`. Discovery reports `namespaces.ai.aiSchemaVersion: 4`; registration and heartbeat require both `protocolVersion: 2` and `aiSchemaVersion: 4`. Claims and completion envelopes use `schemaVersion: 4`. Use the returned `leaseToken` only in the `X-Worker-Lease` header. `POST /jobs/:id/cancel` and `/retry` accept `{}`; cancel releases the lease and retry reports a temporary retryable failure. Older AI schema versions are not accepted.

The worker reads [`contracts/ai/profiles.json`](../contracts/ai/profiles.json). For additional profiles, set `AI_PROFILES` to the same JSON array of approved descriptors used by the server. It adds entries; it cannot override a preset. Each pinned claim must carry the digest of the local approved descriptor for its exact tuple. The digest excludes `id`, `label`, and `peoplePolicy`, so changing display or matching metadata alone does not affect inference. Missing or mismatched digests prevent the worker from fetching input. Open-task claims do not carry a profile digest. This configuration does not load plugins or download weights. When copying the worker outside the repository, place `contracts/ai/profiles.json` next to `nine_drive_worker/`. Both Dockerfiles copy this manifest from the `9drive/` build context.

## Plugin contract

Implement a trusted synchronous `process(preview: bytes, job)` as in [local_tasks.py](examples/local_tasks.py). Dispatch on task, model ID and revision. Return the inner [result format](../contracts/worker/v2/PROTOCOL.md#7-results--failures); classification must use the pinned taxonomy. Use `job.rendition` for the maximum edge: 1536 px for OCR and faces, 384 otherwise.

The claim describes each WebP. `Client.frames(lease)` reads either one raw `image/webp` or `application/json` containing `{"frames":["<base64 WebP>","<base64 WebP>"]}` (2–12 frames for adaptive faces, 2–4 for other tasks, 12 MiB JSON maximum, 2 MiB per decoded WebP). The runner combines per-frame plugin results and adds `frameIndex` to faces, objects and OCR lines. **Plugins must not add this field themselves.** Direct protocol clients must first fetch input on the current lease and include the zero-based index of the returned frame on each spatial entry (integer 0–11 for adaptive faces, 0–3 otherwise, always 0 for one frame).

For `face.analysis`, return up to 64 candidates per frame, each with `box`, detector `score`, a finite unit `vector` of the exact profile dimension, and `quality` with `size`, `sharpness`, `exposure`, `pose`, and `visibility` in [0,1]. The runner ranks candidates and caps final tracks to the profile's limit. The [YuNet + EdgeFace-S GAMMA adapter](examples/real_models/FACE_MODELS.md) uses 512 dimensions and links only mutually unique candidates in consecutive supplied frames. Its best observation represents each track, ranked by quality sum, detector score, then earlier frame. The runner adds plain `observations` for linked frames; external Face profiles emit single-observation tracks rather than inheriting those motion/appearance thresholds. None of this establishes identity across files.

`image.embedding` receives one preview and returns a finite `vector` of the profile's exact dimension. Its manifest norm is either `l2` (unit length within 0.001) or `nonzero`. The runner does not pool vectors across previews.

Before loading an embedding session, the managed SigLIP adapter verifies `vision_model_int8.onnx` and `preprocessor_config.json` in the existing SigLIP model directory against its approved profile. An absent file reports a temporary failure; a hash mismatch fails inference. It loads only verified model bytes and does not reuse an unverified classification session or cached vector. After repairing installed artifacts, restart the worker to reload its sessions. External and synthetic adapters do not use this managed artifact loader.

Completion JSON is limited to 256 KiB. When approving a larger Face vector dimension, set `maxFaces` low enough for the corresponding worst-case payload. An oversized encoded result fails the job; the runner does not strip tracks to fit the transport limit.

Run one face job at a time per worker process, with two CPU inference threads and one inter-op thread; avoid nested OpenCV/BLAS pools. Built-in model setup and verification are documented in the [real-model example](examples/real_models/README.md). Never log predictions, preview bytes, or embeddings.

Run `python -m unittest discover -s tests` from `worker/`. See the [real-model example](examples/real_models/README.md).

## Verify the connection with a CPU classifier

The `palette` Docker target includes a small Pillow plugin that measures color proportions in a downsampled preview and maps obvious colors conservatively onto taxonomy v1 labels (`other` otherwise). Its scores are fractions of the sample, **not** semantic confidence. It does not identify people or objects and needs no downloaded model. In Settings register a worker with task `image.classification`, model ID `example/palette`, revision `v1`, concurrency `1`. On the worker host, in Bash from `9drive/`, replace `drive.example.com` with your server:

```bash
set +x
docker build -f worker/Dockerfile --target palette -t 9drive-palette .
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
