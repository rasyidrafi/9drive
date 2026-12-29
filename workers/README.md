# Standalone external workers

Build and run compression, thumbnail, and processing workers on a separate host without the backend image, database, or provider credentials. Each image contains only the worker runtime and its media tools; it talks to the backend over lease-scoped HTTP and reads its own worker token from a mounted file.

The images come from [`Dockerfile`](./Dockerfile) with build context `../backend` from this directory. The default Compose deployment also uses the processing target as its managed renderer; the backend remains responsible for authentication, scheduling, source access, validation, and publication. The external override disables the managed renderer while retaining trusted staging and publication services.

The managed renderer has a 2 CPU, 4 GiB memory, 128 PID and a configurable local scratch budget, in addition to the limits of the other services. Account for all containers when sizing a host. These per-container limits are not a shared host budget; the optional [budget overlay](compose.budget.yml) coordinates participating standalone workers on one host.

## Images and tasks

| Image target | Entrypoint | Tasks | Base URL |
| --- | --- | --- | --- |
| `compression` | `src/scripts/compression-worker.ts` | `image.compress`, `video.compress` | `.../api/worker/v2/compression` |
| `thumbnail` | `src/scripts/media-worker.ts` | `image.thumbnail`, `video.thumbnail` | `.../api/worker/v2/media` |
| `processing` | `src/scripts/processing-worker.ts` | `image.rendition`, `video.rendition`, `video.frame`, `ai.preview`, `people.thumbnail`, `people.grouping` | `.../api/worker/v2/processing` |

`processing` includes the rendition engine (`modules/renditions/remote-engine.ts`), the optional AI preview and People engines under `modules/ai/{preview,people}-remote-engine.ts`, and the isolated preview decoder. `thumbnail` includes `9drive-video` for bounded video frame sampling; `processing` includes it for video preview generation.

The standalone builds create no Prisma client and no database or provider configuration. The generated worker graphs contain no runtime Prisma imports. Never mount provider credentials, `.env` files, the database, or the backend's private volumes into these containers.

Worker enrollment requires explicit approval (`trusted: true`). Use `/me/media/workers` for thumbnails, `/compression/workers` for compression, and `/me/workers/processing` for rendering and People tasks. An external worker only serves its own active account.

## Build

From `9drive/`:

```sh
docker build -f workers/Dockerfile --target compression -t 9drive-worker-compression:local ./backend
docker build -f workers/Dockerfile --target thumbnail   -t 9drive-worker-thumbnail:local   ./backend
docker build -f workers/Dockerfile --build-context contracts=./contracts --target processing -t 9drive-worker-processing:local ./backend
```

Build only the image you need. All targets run TypeScript directly with Bun 1.5.0 as UID/GID `10001`. The processing and thumbnail images include `9drive-video`; all images include FFmpeg/ffprobe and Sharp.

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
cp workers/compose.example.yml docker-compose.yml
cp workers/env.example .env
# Place tokens in ./secrets/* or set *_SECRET_FILE to their paths.
docker compose up -d worker-processing
```

The example keeps the root filesystem read-only, drops all capabilities, sets `no-new-privileges`, uses private local disk volumes for compression and processing and tmpfs for thumbnail scratch, and applies CPU, memory, and PID limits. Size each scratch volume for every concurrent slot, including input, output, and encoder intermediates. Video tasks need substantially more scratch than image or People tasks.

The example is self-contained under `workers/`; it does not alter `9drive/docker-compose.yml`.

## Run with docker run

Processing worker:

```sh
docker run -d --name 9drive-processing-worker \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --user 10001:10001 --pids-limit 128 --cpus 4 --memory 8g \
  --mount type=volume,src=processing_scratch,dst=/var/lib/9drive/scratch -e TMPDIR=/var/lib/9drive/scratch \
  --mount type=bind,src="$PWD/secrets/processing-worker",dst=/run/secrets/processing-worker,readonly \
  -e WORKER_URL=https://drive.example.com/api/worker/v2/processing \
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
  -e COMPRESSION_API_URL=https://drive.example.com/api/worker/v2/compression \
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
  -e MEDIA_API_URL=https://drive.example.com/api/worker/v2/media \
  -e MEDIA_WORKER_TOKEN_FILE=/run/secrets/media-worker \
  9drive-worker-thumbnail:local
```

## Environment reference

### Processing

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKER_URL` | `http://backend:4000/worker/v2/processing` | Processing API base. May end with `/api/worker/v2/processing`, `/api/worker/v2` (appends `/processing`), or the deployment API prefix. HTTPS is required for external hosts; plain HTTP is allowed only for loopback or the private `backend` host. |
| `WORKER_TOKEN_FILE` | unset | Path to the processing worker bearer token file. Required unless `WORKER_TOKEN` is supplied directly (not recommended for containers). |
| `WORKER_TOKEN` | unset | Direct token alternative; keep unset when using files. |
| `WORKER_CONCURRENCY` | `1` | Independent job slots, integer 1–8. Size CPU, RAM, and scratch per slot. |
| `WORKER_TASKS` | unset | Required comma-separated task list: `image.rendition,video.rendition,video.frame,ai.preview,people.thumbnail,people.grouping`. Every advertised task must also be granted to the registered worker. |
| `WORKER_SCRATCH_BYTES` | available disk | Per-worker scratch budget, divided among concurrent slots. Set `TMPDIR` to private local disk. The coordinator supplies the 720/1080 ladder. |
| `RENDITION_GPU` | unset | Set to `nvenc` to request NVENC for HLS encoding with automatic CPU fallback. Requires matching drivers and GPU access supplied by the host. |

The processing worker reports resources and capabilities at heartbeat, renews leases while working, downloads only the leased staged input, uploads only named flat output files, and reports failure with a stable code. Do not run it with `RENDITION_ROOT`; external processing uses HTTP workspaces, not the backend's shared filesystem.

For `ai.preview`, `people.thumbnail`, and `people.grouping`, register and grant the corresponding tasks and make sure routing allows external workers. AI preview and People workers receive only the bounded staged input the backend chooses; they never read originals or the database directly. The preview decoder runs in an isolated child process inside the image.

### Compression

| Variable | Default | Meaning |
| --- | --- | --- |
| `COMPRESSION_API_URL` | `http://backend:4000/worker/v2/compression` | Compression API base. Use `/api/worker/v2/compression` externally. HTTP is allowed only for loopback/private `backend`; external hosts must use HTTPS. |
| `COMPRESSION_WORKER_TOKEN_FILE` | unset | Compression worker token file. |
| `COMPRESSION_CONCURRENCY` | `1` | Job slots, integer 1–4 (advertised in heartbeats). |
| `COMPRESSION_IMAGE_ENABLED` | `true` | Advertise `image.compress`. |
| `COMPRESSION_VIDEO_ENABLED` | `false` | Advertise `video.compress`. Requires the selected encoder in the image's FFmpeg: `libsvtav1` and `libopus` by default. |
| `VIDEO_ENCODER` | `libsvtav1` | AV1/Opus WebM: `libaom-av1`, `libsvtav1`, `av1_nvenc`. Fast-start MP4/AAC: `libx264` (CPU, avc1), `hevc_nvenc` (hvc1) or `h264_nvenc` (avc1). Use `p1` for NVENC throughput, e.g. `VIDEO_CRF=24`. Upgrade the API validator first. Hardware support is checked at startup. |
| `VIDEO_PROFILES` | one default | Optional JSON array of `{id,title,description}`. First ID `default` uses the existing `VIDEO_*` settings. Additional entries specify `encoder`, `preset` (string) and `crf` (integer); all share `VIDEO_THREADS`. Only display metadata is advertised. |
| `VIDEO_PRESET` | encoder default | Speed/quality: 0–13 for SVT, 0–8 for libaom, p1–p7 for NVENC, named x264 presets from `ultrafast` to `placebo` (default `veryfast`). The managed SVT worker uses 7. |
| `VIDEO_CRF` | encoder default | Quality setting; managed SVT uses 37. `libx264` defaults to 26 (0–51). |
| `VIDEO_THREADS` | `2` | Local encoding thread budget. |

Compression workers can only use tasks granted on the server. Completion acknowledges transfer to the trusted validation queue; the worker never approves replacement. Keep scratch sized for input plus output per slot and allow long completion requests through the reverse proxy.

### Thumbnail

| Variable | Default | Meaning |
| --- | --- | --- |
| `MEDIA_API_URL` | `http://backend:4000/worker/v2/media` | Media API base. External hosts use HTTPS `/api/worker/v2/media`; loopback/private `backend` may use HTTP. |
| `MEDIA_WORKER_TOKEN_FILE` | unset | Thumbnail worker token file. |
| `MEDIA_WORKER_TOKEN` | unset | Direct token alternative; keep unset when using files. |

The thumbnail worker advertises its supported image/video formats and handles image and video thumbnail leases. It does not need a database, provider credentials, or the output volume.

## Networking, security, and operations

- Put the 9Drive API behind HTTPS and keep worker credentials in headers only. The clients reject URL credentials, queries, fragments, and redirects. Never log tokens, lease headers, media, or provider responses.
- Keep the worker containers private: no published ports, read-only root filesystem, dropped capabilities, `no-new-privileges`, non-root UID/GID `10001`, and explicit CPU/memory/PID limits. Mount only the token file and private worker-local scratch.
- The token file must be a regular readable file containing a single token. Remove trailing whitespace/newlines; the token loader trims it. Never bake a token into an image layer or pass it in the build context.
- Restart policy `unless-stopped` is recommended. Workers handle `SIGTERM`/`SIGINT` by aborting active work and cleaning scratch directories; give the container a grace period long enough to stop encoders and FFmpeg/9drive-video child processes.
- Verify startup by checking that the worker appears online in **Settings → Workers** / `GET /me/workers` with the expected tasks and capabilities, then run one small job of each enabled task. Use `docker compose logs` or `docker logs` only on the worker host; do not enable debug logging of network payloads or credentials.
- Upgrade by rebuilding the worker image from the pinned application revision and recreating the container. Rotate a compromised token by creating a replacement worker with the same grants, switching the secret file, then revoking the old worker. External workers hold no durable state; deleting a container's `/tmp` loses only in-flight work, which the backend retries or reports.
- Troubleshooting: `WORKER_TASKS` must be non-empty, unique, known tasks and a subset of the worker's grants; `WORKER_CONCURRENCY` must be within the task's allowed range; invalid URLs or missing tokens fail at startup with a generic configuration error. For `ai.preview`/People tasks, confirm AI is enabled on the backend, the features are configured, and the processing routing rule allows external execution.

### Share a host budget

On one trusted host, add `-f compose.budget.yml` **after** `-f compose.example.yml` to coordinate the three worker containers through a local volume. The defaults admit at most four estimated CPU cores, 8192 MiB RAM and one heavy job at once. GPU memory is unbounded unless configured. Keep container limits in place. See [resource estimates and overrides](../docs/worker-budgets.md). Do not share this volume with another host or with an untrusted tenant.


## Executor modes and capacity

`WORKER_MODE=hybrid` allows both classes, intersected with each task's owner policy. `builtin-only` denies external work. For `external-only` use `docker-compose.yml` plus `compose.external.yml` in the app checkout or the deployment release selector. Changing only the API mode blocks excluded claims but does not remove running containers. Keep the trusted rendition coordinators, validator and configured indexer. Stop separately managed model services and cloud timers; do not pass provider credentials to workers.

Check **Workers → External-only readiness** for each owner before switching. This tests task routes, grants and liveness, not file-specific MIME, size, encoding, profile or disk eligibility. All inference tasks need a separate trusted `ai.preview` grant. For large video, the preview worker must advertise `rangeInput: true`. The single API maintains the live authorized reader; restart cancels that attempt. Images and videos up to 32 MiB use full input. Videos up to 64 MiB may use a full transfer when a bounded probe confirms unsupported ranges. Larger video requires ranges and is capped at 10 GiB. The caller deadline is 90 seconds; renew the inference lease during input fetch.

The local Compose defaults budget 48 GiB for processing and 21 GiB for compression. These are admission estimates, not reserved disk. Set `PROCESSING_SCRATCH_BYTES` and `COMPRESSION_SCRATCH_BYTES` to independent budgets that fit the host; provision for all concurrent slots. Video compression allows up to 10 GiB input per slot and needs two files plus 1 GiB headroom per slot (21 GiB for 10 GiB input). Recovery streams the corrected MP4 header without staging another copy. Processing and image-only slots allow up to `(capacity − 256 MiB) / 4` input bytes. Actual free space narrows admission at claim. Budget additional storage for the trusted staging volume. Hardware selection belongs to the processing executor; set `RENDITION_GPU=nvenc` only on hosts with encoder support and device access.
