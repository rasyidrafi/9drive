# Local worker host budgets

For standalone workers on one trusted worker host, use `workers/compose.example.yml` with `workers/compose.budget.yml`. The overlay expects Docker's systemd cgroup driver and an operator-provisioned `app-9driveworkers.slice` (or `WORKER_CGROUP_PARENT`) with aggregate CPU, memory, swap and task limits. For example, on a host with room for 6 worker CPUs and 10 GiB of worker RAM **in addition to** OS and other workloads, cap the slice at 600% CPU and 10 GiB RAM. Size both the slice and the job estimates for the actual host. Place any same-host workers outside Compose under the same envelope, or reserve their resources separately.

Both transfer queues share their container's 2 CPU / 2 GiB hard limit inside the slice. Subtract this allowance from the slice before setting `WORKER_BUDGET_CPU` and `WORKER_BUDGET_RAM_MB` for media jobs. Upload verification and archives have independent admission so a backlog of media leases does not block them. A job estimate is admission guidance, not a hard reservation; the cgroup is the aggregate backstop.

Media participants use UID 10001 and share a private named volume. A Python inference worker on that same host must mount the same volume under the same UID and use the same budget settings. Never use the volume to coordinate across hosts or mount it on the control host as media scratch.

Workers on one host can coordinate CPU, RAM, GPU memory and heavy-job admission through this optional private directory. The budget stores coordination metadata only; it does not use the database, worker credentials or HTTP. It supplements rather than replaces container cgroups and process limits.

## Enablement and environment settings

No settings means no-op: when `WORKER_BUDGET_DIR` is unset or blank, or when the directory is set but no limit variable is configured, `acquireHostSlot()` immediately returns a release function that does nothing. Invalid variables reject at slot acquisition rather than during module import.

| Variable | Meaning | Bounds | Default |
| --- | --- | --- | --- |
| `WORKER_BUDGET_DIR` | Private directory shared by all workers on this host. Required to enable enforcement. | 1–4096 characters, no NUL | Unset |
| `WORKER_BUDGET_CPU` | Host CPU budget in cores, converted to millicores. Decimal values with at most three fraction digits are accepted. | `> 0`, up to `1024` cores | Unlimited |
| `WORKER_BUDGET_RAM_MB` | Host RAM budget in MiB. | Integer `1..1048576` | Unlimited |
| `WORKER_BUDGET_GPU_MEMORY_MB` | Host GPU memory budget in MiB. | Integer `1..1048576` | Unlimited |
| `WORKER_BUDGET_HEAVY_JOBS` | Maximum concurrent heavy tasks. | Integer `1..1024` | Unlimited |
| `WORKER_BUDGET_STALE_MS` | Age after which a crashed worker's reservation, lock, or temporary file is reclaimed. | Integer `50..3600000` | `30000` |
| `WORKER_BUDGET_POLL_MS` | Delay between capacity checks while waiting for a slot. | Integer `1..10000` | `25` |
| `WORKER_BUDGET_TASKS` | Optional JSON object overriding task resource estimates. See below. | At most 8192 characters and 64 entries | Default estimates |

Limits are applied independently. A dimension whose variable is omitted is unlimited. If an individual task needs more of a dimension than the configured limit, `acquireHostSlot()` rejects with an error instead of waiting forever. Settings are read on every acquisition, so every participating container should use the same directory and the same limit values. Restart containers after changing their environment.

`WORKER_BUDGET_TASKS` entries are task name keys (1–128 characters) mapped to complete resource objects. All four fields are required:

```json
{
  "video.compress": { "cpu": 2, "ramMb": 2048, "gpuMb": 512, "heavy": true },
  "people.thumbnail": { "cpu": 1, "ramMb": 512, "gpuMb": 0, "heavy": false }
}
```

`cpu` must be finite and positive up to `1024`, `ramMb` and `gpuMb` must be integers in `0..1048576`, and `heavy` must be a boolean. An override replaces the default estimate for that exact task name.

## Task estimates and API

`acquireHostSlot({ task, signal })` resolves to an idempotent release function `() => Promise<void>`. The caller must invoke the release function when work finishes; calling it more than once is safe. Passing an aborted signal rejects with the signal's abort error and never leaves a reservation behind. If the signal aborts while another waiter is releasing capacity, acquisition wakes promptly and rejects. Aborting after acquisition resolves does not automatically release the slot; the caller owns the release in its cleanup path.

Default estimates are in CPU cores, MiB and heavy units. Unknown tasks use the conservative fallback `1` core, `512` MiB RAM, no GPU memory, and `heavy: true`.

| Task | CPU | RAM MiB | GPU MiB | Heavy |
| --- | ---: | ---: | ---: | :---: |
| `image.thumbnail` | 1 | 256 | 0 | No |
| `video.thumbnail` | 1 | 512 | 0 | No |
| `image.compress` | 1 | 512 | 0 | Yes |
| `image.compress.animation` | 2 | 2048 | 0 | Yes |
| `video.compress` | 2 | 2048 | 512 | Yes |
| `image.rendition` | 1 | 512 | 0 | Yes |
| `video.rendition` | 2 | 2048 | 512 | Yes |
| `video.frame` | 1 | 1024 | 0 | Yes |
| `ai.preview` | 1 | 1024 | 512 | Yes |
| `people.thumbnail` | 1 | 512 | 0 | No |
| `people.grouping` | 1 | 1024 | 0 | Yes |
| `image.classification` | 1 | 1024 | 512 | Yes |
| `image.object_detection` | 1 | 1024 | 512 | Yes |
| `image.ocr` | 1 | 1024 | 512 | Yes |
| `image.caption` | 1 | 1024 | 512 | Yes |
| `image.embedding` | 1 | 1024 | 1024 | Yes |
| `face.analysis` | 1 | 1024 | 1024 | Yes |

The external compression runner acquires `image.compress`, `image.compress.animation` for animated WebP and GIF, or `video.compress` before scratch processing. Its lease renewal loop stays active while it waits for a host slot. The external processing runner uses this module for its processing task names. Worker-side proof and verification are part of the job; there is no API-host validation queue or media-processing fallback.

Python AI inference also participates when configured with the same directory and limits. Its job lease keeper remains active while waiting; loss of the lease cancels admission. The budget surrounds inference, not input download or result submission. AI task estimates match the table above; unknown Python inference tasks default to one core, 1024 MiB RAM, 512 MiB GPU and heavy.

Admission queues are shared across Bun and Python. Priorities range from 0 (background) to 4 (critical); manual video frames default to 3, compression and AI inference to 1, and other TypeScript tasks to 2. TypeScript callers can pass `priority` explicitly. Every minute of waiting advances a request by one priority level, with FIFO ordering for equal effective priority. The oldest highest-ranked request waits for sufficient capacity before lower-ranked requests are admitted; this prevents starvation but can leave spare capacity idle. Crashed or cancelled waiters are removed on a subsequent scan after their expiry.

## Coordination, reclamation and failure handling

The shared directory contains only coordination files: reservation JSON files (task name, resource estimate, timestamps and PID), short-lived temporary files, and a lock file. It never contains credentials, file names, previews, media or job payloads.

- Capacity checks and reservation creation happen while holding an exclusive `.lock` file created with exclusive open. Each reservation is written to a private temporary file and atomically renamed into place, so other processes never observe a partial slot.
- Active reservations are refreshed by a timer at one third of the stale interval (minimum 10 ms), updating the file's timestamp and expiry. Timers are unref'd so they do not keep an idle process alive.
- Each scan removes expired reservations, files whose modification time is older than the stale interval, unreadable or corrupt reservation files, abandoned temporary files older than the stale interval, and stale locks older than the stale interval clamped to 1–10 seconds.
- Releasing stops the refresh timer, waits for any in-flight refresh, then unlinks only the caller's reservation. A crashed process is reclaimed by the next scan after the stale interval, without manual cleanup.
- Configuration errors and unsatisfiable tasks reject with safe messages. Filesystem failures surface to the caller; a reservation that can no longer be refreshed becomes reclaimable after the stale interval.

## Compose volume guidance

Use the checked-in overlays listed above. A new named volume inherits the image directory's UID/GID `10001:10001` and mode `0700`. For a pre-existing bind mount, provision the same owner and mode before startup. Keep `/tmp` separate. Only trusted processes may share the budget directory; never share token files, database volumes or provider credentials with external workers. Stop every participant before removing reservations or replacing a volume.

The compression, processing and transfer scratch mounts are separate from the budget volume. Provision the `*_SCRATCH_MOUNT` bind sources with UID/GID `10001:10001` and mode `0700` on dedicated capacity-limited filesystems or use independent hard project quotas. Use at least 5 GiB of usable space for transfer to allow one maximum-size ZIP and filesystem headroom; the verifier streams input and does not create a second local copy. Keep `*_SCRATCH_BYTES` below the actual quota for media workers. An ordinary bind mount or Docker named volume on the root filesystem does not limit disk usage. Mount filesystems before starting Compose; `create_host_path: false` only prevents auto-creation of missing sources, it does not verify quotas or mounted devices. Do not reuse old unbounded scratch volumes for these mounts.
