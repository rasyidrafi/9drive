# Upload verification and archives

Run `src/transfer-direct-coordinator.ts` on the API host with `TRANSFER_TLS_CERT` and `TRANSFER_TLS_KEY`. Tunnel loopback port 9417 to the trusted worker. Set `TRANSFER_REMOTE_WORKER_ID` to its active processing registration and `TRANSFER_REMOTE_TASKS=image.transfer,video.transfer`. Both rendition grants are required. The coordinator checks ownership and live authorization before publication.

The isolated worker hashes completed uploads and builds temporary ZIP files using direct signed S3 requests. Pending digests block preview. See [worker staging](../../backend/native/TRANSFER-WORKER.md).
