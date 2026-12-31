# Upload verification and archives

Run `src/transfer-direct-coordinator.ts` on the API host with `TRANSFER_TLS_CERT` and `TRANSFER_TLS_KEY`. Tunnel loopback port 9417 to the trusted worker. Set `TRANSFER_REMOTE_WORKER_ID` to its active processing registration and `TRANSFER_REMOTE_TASKS=image.transfer,video.transfer`. Both rendition grants are required. The coordinator checks ownership and live authorization before publication.

The isolated worker hashes completed uploads and builds temporary ZIP files using direct signed S3 requests. Pending digests block preview. See [worker staging](../../backend/native/TRANSFER-WORKER.md).

Retry a batch download with the same unchanged selection to resume an unexpired queued, running, or ready archive. Limits are eight outstanding archive records and 8 GiB per destination S3 account. Before a worker declares the ZIP size, the archive budget counts the source bytes plus 1 MiB for ZIP metadata. Expired records still count until cleanup removes them; a failed request does not release space reserved for a possible write.

Archive PUTs use one checksum-bound key and cannot overwrite an existing object. The coordinator retains the declaration and last lease deadline even after failure or release, and waits out the transfer grace period before cleanup. Configure provider lifecycle expiration for **only** `.9drive-private/archives/`, including noncurrent versions if versioning is enabled. Lifecycle expiration is the backstop for a PUT that finishes after cleanup or an interrupted upload whose checksum or generation cannot be confirmed. Keep the lifecycle longer than the one-hour archive lifetime so active downloads are not cut off.
