# External image classification worker

The worker pulls jobs from 9Drive over HTTPS. Run it on a trusted Linux/macOS host (Python 3.10+, standard library only) reachable over your tailnet. It receives a private, metadata-stripped WebP preview, not the original image, a public download URL, or storage credentials. Previews and session/lease tokens are held in memory only. Keep the host clock synchronized.

## Enroll and run

In 9Drive, open **Settings → Administration → Machine learning → Register worker** as an administrator. Enroll first, then refresh workers and explicitly choose which model to queue. Only your own images are eligible. Use the exact, case-sensitive model ID and revision assigned to the worker:

```sh
cd worker
export NINE_DRIVE_MODEL_ID=sample-model
export NINE_DRIVE_MODEL_REVISION=v1
# Required: replace the example host with your own trusted HTTPS origin.
export NINE_DRIVE_WORKER_URL=https://drive.example.com/api/worker/v1
# Optional credential location:
export NINE_DRIVE_CREDENTIAL_FILE="$HOME/.config/9drive-worker/credential.json"
```

Pipe the one-time token from your secret manager into `python -m nine_drive_worker register`, or use this Bash prompt. Do not put it on the command line, in shell history, or in logs. Disable shell tracing first.

```bash
set +x
IFS= read -r -s -p 'Enrollment token: ' enrollment_token; printf '\n'
printf '%s\n' "$enrollment_token" | python -m nine_drive_worker register
unset enrollment_token
```

Registration creates a mode-0600 credential file and refuses to overwrite it. Keep it in a private directory outside the source tree. It is bound to the configured endpoint and profile; configure the same values on subsequent runs. Use one process per credential. To rotate a credential or recover from a failed enrollment that consumed the token, revoke that worker in 9Drive, remove its local credential, and enroll a new worker. The SDK takes no passwords, storage secrets, or enrollment tokens from arguments or the environment.

From another working directory, set `PYTHONPATH` to the absolute path to `worker/`. The continuous runner uses long polling, refreshes its short-lived session automatically, and renews the active lease in the background during classification. It runs one job at a time; use separately enrolled workers for parallel inference. On interrupt or SIGTERM it attempts to release the current lease; 9Drive recovers expired leases if the process dies or loses connectivity. In-process plugins cannot be forcibly stopped on lease loss, but their outputs are discarded.

```sh
PYTHONPATH="$PWD:$PWD/examples" python -m nine_drive_worker run --plugin local_classifier:classify
```

`--once` makes one immediate claim after authentication and heartbeat. It exits 0 for a completed job or an empty queue, and nonzero for failure or lost lease. The explicitly selected `synthetic` plugin always returns the label `synthetic`; it is for disposable test data only and never runs by default:

```sh
python -m nine_drive_worker run --once --plugin synthetic
```

For isolated container integration tests only, set `NINE_DRIVE_WORKER_URL=http://frontend/api/worker/v1` and `NINE_DRIVE_ALLOW_HTTP=1`. Never do this for a production worker: its credential and preview bytes would be sent in plaintext. The SDK does not follow redirects, use environment proxies, or consume job-provided URLs.

## Plugin contract

Provide a trusted synchronous Python `module:function` on `PYTHONPATH`. See [`examples/local_classifier.py`](examples/local_classifier.py) for an adapter to a local model. The function receives `preview: bytes` (a `preview-384` WebP) and an immutable `nine_drive_worker.Job` (`id`, `task`, `schema_version`, `model_id`, `model_revision`, `attempt`, `rendition`, `mime_type`). It receives no credentials or lease tokens as arguments. The function returns the inner JSON result:

```python
{"labels": [{"label": "tree", "score": 0.94}]}
```

Provide 1–64 distinct labels (case-insensitive), each trimmed, printable, and at most 80 characters, with finite scores from 0 to 1. Do not add fields. Raise `nine_drive_worker.PluginError("TEMPORARY")` for a recoverable failure; `UNSUPPORTED`, `INVALID_INPUT`, and `INFERENCE_FAILED` are terminal. Unhandled plugin exceptions are reported without details. Plugins execute in the worker process and are **not sandboxed**. Use local inference code you trust; do not persist, log, or send preview data elsewhere.

## Docker and tests

From `worker/`, build with `docker build -t 9drive-worker .`. Use a persistent named volume at `/home/worker/.config/9drive-worker`. These example commands expect both model environment variables to already be exported, and stdin for `register` to be piped from your secret source:

```sh
printf '%s\n' "$enrollment_token" | docker run --rm -i --network host \
  -v 9drive-worker-creds:/home/worker/.config/9drive-worker \
  -e NINE_DRIVE_MODEL_ID -e NINE_DRIVE_MODEL_REVISION -e NINE_DRIVE_WORKER_URL 9drive-worker register
unset enrollment_token
docker run --rm --network host -v 9drive-worker-creds:/home/worker/.config/9drive-worker \
  -e NINE_DRIVE_MODEL_ID -e NINE_DRIVE_MODEL_REVISION -e NINE_DRIVE_WORKER_URL 9drive-worker run --once --plugin synthetic
```

Use host networking on Linux only when needed to reach the tailnet; otherwise use a network with the required routing. The image runs as UID/GID 10001; a bind-mounted credential directory must be writable by that user. For a real model, extend the image with your plugin and dependencies.

Run the SDK tests with `python -m unittest discover -s tests` from `worker/`. They use a loopback server and invented credentials, never a deployed instance.

## Verify the connection with a CPU classifier

The `palette` Docker target includes a small Pillow plugin that measures color proportions in a downsampled preview. Its scores are fractions of the sample, **not** semantic confidence. It does not identify people or objects and needs no downloaded model. In Settings register a worker with ID `example/palette`, revision `v1`, concurrency `1`. On the worker host, in Bash from `worker/`, replace `drive.example.com` with your server:

```bash
set +x
docker build --target palette -t 9drive-palette .
export NINE_DRIVE_MODEL_ID=example/palette NINE_DRIVE_MODEL_REVISION=v1
export NINE_DRIVE_WORKER_URL=https://drive.example.com/api/worker/v1
args=(-e NINE_DRIVE_MODEL_ID -e NINE_DRIVE_MODEL_REVISION -e NINE_DRIVE_WORKER_URL
      -v nine-palette:/home/worker/.config/9drive-worker)
read -rs -p 'One-time enrollment token: ' token; echo
printf '%s\n' "$token" | docker run --rm -i "${args[@]}" 9drive-palette register
unset token
docker run --rm "${args[@]}" 9drive-palette
```

The container needs outbound HTTPS access to the coordinator via your tailnet. Do not publish ports. Use a separate named volume for each worker identity. In Settings refresh the worker list. For a small trial, select the worker profile and **Try one image** (or `POST /api/system/ai/jobs`); the **Queue my library** control instead queues the eligible library in batches. Refresh jobs to see the result. Switching to a semantic classifier requires its own model ID or revision and trusted plugin. A model ID is a routing key, not remote attestation.
