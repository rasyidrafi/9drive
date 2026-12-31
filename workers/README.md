# Standalone external workers

Build and run compression, thumbnail, processing and transfer workers on a separate host without the backend image, database, or provider credentials. Each image contains only the worker runtime and its media tools; it talks to the backend over lease-scoped HTTPS and reads its own worker token from a mounted file.

The images come from [`Dockerfile`](./Dockerfile) with build context `../backend` from this directory. Run them on trusted worker hosts, not the API host. The API and coordinators handle authorization, queues, signed URLs and metadata; workers read and write media directly with S3. There is no API-host renderer, byte relay or local fallback. The optional [budget overlay](compose.budget.yml) coordinates participating workers on one trusted host alongside container resource limits.

## Images and tasks

| Image target | Entrypoint | Tasks | Base URL |
| --- | --- | --- | --- |
| `compression` | `src/scripts/compression-worker.ts` | `image.compress`, `video.compress` | `.../api/worker/v2/compression` |
| `thumbnail` | `src/scripts/media-worker.ts` | `image.thumbnail`, `video.thumbnail` | `.../api/worker/v2/media` |
| `processing` | `src/scripts/processing-worker.ts` | `image.rendition`, `video.rendition`, `video.frame`, `ai.preview`, `people.thumbnail`, `people.grouping` | `.../api/worker/v2/processing` |
| `transfer-direct` | `src/transfer-direct-worker.ts` | Upload verification and ZIP | Private coordinator over TLS |

`processing` includes the rendition engine (`modules/renditions/remote-engine.ts`), the optional AI preview and People engines under `modules/ai/{preview,people}-remote-engine.ts`, and the isolated preview decoder. `thumbnail` includes `9drive-video` for bounded video frame sampling; `processing` includes it for video preview generation.

The standalone builds create no Prisma client and no database or provider configuration. The generated worker graphs contain no runtime Prisma imports. Never mount provider credentials, `.env` files, the database, or the backend's private volumes into these containers.

Worker enrollment requires explicit approval (`trusted: true`). Use `/me/media/workers` for thumbnails, `/compression/workers` for compression, and `/me/workers/processing` for rendering and People tasks. An external worker only serves its own active account.

## Build

From `9drive/`:

```sh
docker build -f workers/Dockerfile --target transfer-direct -t 9drive-worker-transfer:local ./backend
docker build -f workers/Dockerfile --target compression -t 9drive-worker-compression:local ./backend
docker build -f workers/Dockerfile --target thumbnail   -t 9drive-worker-thumbnail:local   ./backend
docker build -f workers/Dockerfile --build-context contracts=./contracts --target processing -t 9drive-worker-processing:local ./backend
```

Build only the image you need. All targets run TypeScript directly with Bun 1.5.0 as UID/GID `10001`. The processing and thumbnail images include `9drive-video`; all images include FFmpeg and ffprobe. The transfer worker uses Zod.

People grouping uses the reviewed catalog bundled in the processing image. Set `AI_PROFILES` to the same additional descriptors as the backend if you use operator-defined profiles.

## Register and create tokens

Each credential is restricted to one owner and worker family. Use **Settings → Workers** or the owner API (prefix paths below with `/api` through nginx), grant only the tasks that image will run, and save the one-time token immediately:

- **Processing:** `POST /me/workers/processing` with `{ "name": "...", "tasks": ["image.rendition", ...], "trusted": true }` (or the corresponding settings dialog).
- **Compression:** `POST /compression/workers` with `{ "name": "Compressor", "tasks": ["image.compress"], "trusted": true }`.
- **Thumbnail:** `POST /me/media/workers` with `{ "name": "Thumbnailer", "tasks": ["image.thumbnail"], "trusted": true }`.

Store the returned token in a file readable by UID `10001` inside the container. Do not put tokens in URLs, images, Compose files, `.env` files, or command lines. A token is shown once; rotate by creating a replacement worker, switching the token file, and revoking the old worker.

Example host-side secret files (private directory, readable by the container's worker user):

```sh
sudo install -d -m 0700 secrets
printf '%s\n' "$PROCESSING_TOKEN" | sudo tee secrets/processing-worker >/dev/null
printf '%s\n' "$COMPRESSION_TOKEN" | sudo tee secrets/compression-worker >/dev/null
printf '%s\n' "$MEDIA_TOKEN" | sudo tee secrets/media-worker >/dev/null
sudo chown 10001:10001 secrets secrets/*
sudo chmod 0700 secrets
sudo chmod 0400 secrets/*
```

For `docker run --mount type=bind`, the mounted file must be readable by UID `10001` (the example above assigns ownership to `10001:10001`). With Compose secrets the file is mounted under `/run/secrets/<name>` read-only; keep it readable by UID `10001`.

## Run with Docker Compose

Copy [`compose.example.yml`](./compose.example.yml) and [`env.example`](./env.example) to your worker host, adjust endpoints, limits, scratch sizes, and task lists, and start only the desired service:

```sh
cd workers
cp env.example .env
# Place tokens in ./secrets/* or set *_SECRET_FILE to their paths.
docker compose -f compose.example.yml up -d --build worker-processing worker-thumbnail worker-compression worker-transfer
```

Before starting the workers, provision the enabled services' capacity-limited scratch mounts as described in [host budgets](../docs/worker-budgets.md). Use the budget overlay on a shared host. For transfer, bind the local SSH tunnel at 127.0.0.1 port 19417 to coordinator loopback port 9417. Install the public coordinator certificate at `secrets/transfer.crt` or set `TRANSFER_CA_FILE`. Use a private mode-0600 processing token owned by UID 10001. The pinned registration needs both rendition grants. Compression requires a host that permits their isolated decoder sandbox. The [native staging guide](../backend/native/TRANSFER-WORKER.md) describes the worker dependencies.

The example keeps the root filesystem read-only, drops all capabilities, sets `no-new-privileges`, uses private local disk volumes for compression and processing and tmpfs for thumbnail scratch, and applies CPU, memory, and PID limits. Size each scratch volume for every concurrent slot, including input, output, and encoder intermediates. Video tasks need substantially more scratch than image or People tasks.

The example is self-contained under `workers/`; it does not alter `9drive/docker-compose.yml`.

## Run with docker run

Set each API endpoint in the corresponding environment variable before starting the container. Use an HTTPS API endpoint on external hosts. Processing worker:

```sh
docker run -d --name 9drive-processing-worker \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --user 10001:10001 --pids-limit 128 --cpus 4 --memory 8g \
  --mount type=volume,src=processing_scratch,dst=/var/lib/9drive/scratch -e TMPDIR=/var/lib/9drive/scratch \
  --mount type=bind,src="$PWD/secrets/processing-worker",dst=/run/secrets/processing-worker,readonly \
  -e WORKER_URL \
  -e WORKER_TOKEN_FILE=/run/secrets/processing-worker \
  -e WORKER_CONCURRENCY=1 \
  -e WORKER_TASKS=image.rendition,video.rendition,video.frame \
  9drive-worker-processing:local
```

Compression worker:

```sh
docker run -d --name 9drive-compression-worker \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --user 10001:10001 --pids-limit 128 --cpus 2 --memory 6g \
  --mount type=volume,src=compression_scratch,dst=/var/lib/9drive/scratch -e TMPDIR=/var/lib/9drive/scratch \
  --mount type=bind,src="$PWD/secrets/compression-worker",dst=/run/secrets/compression-worker,readonly \
  -e COMPRESSION_API_URL \
  -e COMPRESSION_WORKER_TOKEN_FILE=/run/secrets/compression-worker \
  -e COMPRESSION_CONCURRENCY=1 \
  -e COMPRESSION_IMAGE_ENABLED=true \
  -e COMPRESSION_VIDEO_ENABLED=false \
  9drive-worker-compression:local
```

Thumbnail worker:

```sh
docker run -d --name 9drive-thumbnail-worker \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --user 10001:10001 --pids-limit 128 --cpus 1 --memory 1g \
  --tmpfs /tmp:size=512m,uid=10001,gid=10001,mode=0700 \
  --mount type=bind,src="$PWD/secrets/media-worker",dst=/run/secrets/media-worker,readonly \
  -e MEDIA_API_URL \
  -e MEDIA_WORKER_TOKEN_FILE=/run/secrets/media-worker \
  9drive-worker-thumbnail:local
```

## Environment reference

### Processing

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKER_URL` | private Compose backend endpoint | Processing API base. May end with `/api/worker/v2/processing`, `/api/worker/v2` (appends `/processing`), or the deployment API prefix. HTTPS is required for external hosts; plain HTTP is allowed only for loopback or the private `backend` host. |
| `WORKER_TOKEN_FILE` | unset | Path to the processing worker bearer token file. Required unless `WORKER_TOKEN` is supplied directly (not recommended for containers). |
| `WORKER_TOKEN` | unset | Direct token alternative; keep unset when using files. |
| `WORKER_CONCURRENCY` | `1` | Independent job slots, integer 1–8. Size CPU, RAM, and scratch per slot. |
| `WORKER_TASKS` | unset | Required comma-separated task list: `image.rendition,video.rendition,video.frame,ai.preview,people.thumbnail,people.grouping`. Every advertised task must also be granted to the registered worker. |
| `WORKER_SCRATCH_BYTES` | available disk | Per-worker scratch budget, divided among concurrent slots. Set `TMPDIR` to private local disk. The coordinator supplies the 720/1080 ladder. |
| `RENDITION_GPU` | unset | Set to `nvenc` to request NVENC for HLS encoding with automatic CPU fallback. Requires matching drivers and GPU access supplied by the host. |

The processing worker reports resources and capabilities at heartbeat, renews leases while working, uses lease-scoped HTTPS S3 tickets to download its input and upload named artifacts, acknowledges metadata receipts, and reports failures with a stable code. Do not mount the backend workspace on a worker; media scratch belongs only on the worker host.

For `ai.preview`, `people.thumbnail`, and `people.grouping`, register and grant the corresponding tasks and make sure routing allows external workers. The trusted `ai.preview` processing worker may read the original S3 object through an authorized short-lived ticket to create bounded previews. Inference workers and People crop workers receive bounded preview artifacts, not original-file access; grouping receives metadata evidence. None needs database credentials. The preview decoder runs in an isolated child process inside the image.

### Compression

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPRESSION_API_URL` | private Compose backend endpoint | Compression API base. Use `/api/worker/v2/compression` externally. HTTP is allowed only for loopback/private `backend`; external hosts must use HTTPS. |
| `COMPRESSION_WORKER_TOKEN_FILE` | unset | Compression worker token file. |
| `COMPRESSION_CONCURRENCY` | `1` | Job slots, integer 1–4 (advertised in heartbeats). |
| `COMPRESSION_IMAGE_ENABLED` | `true` | Advertise `image.compress`. |
| `COMPRESSION_VIDEO_ENABLED` | `false` | Advertise `video.compress`. Requires the selected encoder in the image's FFmpeg: `libsvtav1` and `libopus` by default. |
| `VIDEO_ENCODER` | `libsvtav1` | AV1/Opus WebM: `libaom-av1`, `libsvtav1`, `av1_nvenc`. Fast-start MP4/AAC: `libx264` (CPU, avc1), `hevc_nvenc` (hvc1) or `h264_nvenc` (avc1). Use `p1` for NVENC throughput, e.g. `VIDEO_CRF=24`. Ensure the trusted worker supports and verifies the selected format before rollout. Hardware support is checked at startup. |
| `VIDEO_PROFILES` | one default | Optional JSON array of `{id,title,description}`. First ID `default` uses the existing `VIDEO_*` settings. Additional entries specify `encoder`, `preset` (string) and `crf` (integer); all share `VIDEO_THREADS`. Only display metadata is advertised. |
| `VIDEO_PRESET` | encoder default | Speed/quality: 0–13 for SVT, 0–8 for libaom, p1–p7 for NVENC, named x264 presets from `ultrafast` to `placebo` (default `veryfast`). |
| `VIDEO_CRF` | encoder default | Quality setting; `libx264` defaults to 26 (0–51). |
| `VIDEO_THREADS` | `2` | Local encoding thread budget. |

Compression workers can only use granted tasks. Configure `TRUSTED_COMPRESSION_WORKER_ID` on the API with the allowed registered worker IDs. The worker verifies source and output, uploads directly to S3 and submits a lease-bound proof; the API checks proof, metadata and current authorization before publishing. Keep scratch sized for input plus output per slot and allow long completion requests through the reverse proxy. When appropriate, normalization run on the trusted worker; capacity shortages defer the job.

### Thumbnail

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEDIA_API_URL` | private Compose backend endpoint | Media API base. External hosts use HTTPS `/api/worker/v2/media`; loopback/private `backend` may use HTTP. |
| `MEDIA_WORKER_TOKEN_FILE` | unset | Thumbnail worker token file. |
| `MEDIA_WORKER_TOKEN` | unset | Direct token alternative; keep unset when using files. |

The thumbnail worker advertises its supported image/video formats and handles image and video thumbnail leases. It does not need a database, provider credentials, or the output volume.

## Networking, security, and operations

- Put the 9Drive API behind HTTPS and keep worker credentials in headers only. The clients reject URL credentials, queries, fragments, and redirects. Never log tokens, lease headers, media, or provider responses.
- Keep the worker containers private: no published ports, read-only root filesystem, dropped capabilities, `no-new-privileges`, non-root UID/GID `10001`, and explicit CPU/memory/PID limits. Mount only the token file, private worker-local scratch and the public coordinator certificate where needed.
- The token file must be a regular readable file containing a single token. Remove trailing whitespace/newlines; the token loader trims it. Never bake a token into an image layer or pass it in the build context.
- Restart policy `unless-stopped` is recommended. Workers handle `SIGTERM`/`SIGINT` by aborting active work and cleaning scratch directories; give the container a grace period long enough to stop encoders and FFmpeg/9drive-video child processes.
- Verify startup by checking that the worker appears online in **Settings → Workers** / `GET /me/workers` with the expected tasks and capabilities, and verify each enabled task against an isolated fixture environment. Use `docker compose logs` or `docker logs` only on the worker host; do not enable debug logging of network payloads or credentials.
- Upgrade by rebuilding the worker image from the pinned application revision and recreating the container. Rotate a compromised token by creating a replacement worker with the same grants, switching the secret file, then revoking the old worker. External workers hold no durable state; deleting a container's `/tmp` loses only in-flight work, which the backend retries or reports.
- Troubleshooting: `WORKER_TASKS` must be non-empty, unique, known tasks and a subset of the worker's grants; `WORKER_CONCURRENCY` must be within the task's allowed range; invalid URLs or missing tokens fail at startup with a generic configuration error. For `ai.preview`/People tasks, confirm AI is enabled on the backend, the features are configured, and the processing routing rule allows external execution.

### Share a host budget

On one trusted host, add `-f compose.budget.yml` **after** `-f compose.example.yml` to coordinate the three worker containers through a local volume. The defaults admit at most four estimated CPU cores, 8192 MiB RAM and one heavy job at once. GPU memory is unbounded unless configured. Keep container limits in place. See [resource estimates and overrides](../docs/worker-budgets.md). Do not share this volume with another host or with an untrusted tenant.


## Routing and capacity

`WORKER_MODE=external-only` is the supported control-plane mode. Routes select any eligible external worker or one specific external worker. Check **Workers → External-only readiness** for each owner; readiness checks routes, grants and liveness, not every file's MIME type, size, profile or disk requirements. Provision separate trusted processing and inference workers. When no eligible worker is available, work waits or is deferred; it never falls back to API-host media processing.

The trusted `ai.preview` processing worker creates bounded frames for inference. For range-based video previews it must advertise `rangeInput: true`; the API holds a live producer authorization and range budget, while the worker retrieves the authorized range directly from S3. A coordinator restart invalidates the producer and the attempt must be retried. Signed URLs are short-lived; request a fresh ticket only after reauthorization.

Provision scratch and admission limits on each worker host, not on the API host. Compression video jobs may need space for source, output and intermediates per slot; actual free space can narrow admission. Hardware selection belongs to the trusted executor. Upload verification and ZIP assembly use the pinned external transfer worker and its private scratch; see [transfer operations](../docs/storage/transfers.md). Give workers access to both the coordinator and the required HTTPS S3 endpoint, without mounting permanent provider credentials.
