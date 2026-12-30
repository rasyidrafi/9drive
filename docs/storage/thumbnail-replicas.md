# Verified thumbnail replicas

The feature is **off by default** and uses matching application and external-worker releases. S3 receipts and MySQL metadata remain authoritative. The replica is a disposable private acceleration cache.

The API host can store and serve verified, finished private WebP thumbnails, including gallery covers, manual frame covers and eligible People crops. An authorized external worker copies the exact pinned S3 object through private ingress. The API validates the WebP container, dimensions, byte count and SHA-256 without decoding. Local delivery checks the current owner, session, source, revision and applicable People consent and access. It rechecks authorization around delivery. Misses, invalid entries and capacity failures use authorized S3 delivery or pending and unavailable behavior. Originals, general previews, standalone posters, canonical frames, video, archives, public shares and arbitrary media remain outside this feature. Rendition and recovery processing retain their direct-S3 boundaries.

## Settings

Flags accept `true` or `false` and default to `false`. A configured root alone leaves reads, writes and hydration disabled.

| Application environment | Meaning |
| --- | --- |
| `THUMBNAIL_REPLICA_ROOT` | Normalized absolute non-root path to private application-owned storage. Required when any replica read/write flag is enabled. Place it outside web-served directories, release trees and backups. Keep worker scratch elsewhere. Directories and files must remain private to the service account. |
| `THUMBNAIL_GALLERY_READ`, `THUMBNAIL_GALLERY_WRITE` | Independently allow gallery-class local reads and replica writes. |
| `THUMBNAIL_PEOPLE_READ`, `THUMBNAIL_PEOPLE_WRITE` | Independently allow People-class local reads and replica writes. People authorization and consent remain required. |
| `THUMBNAIL_GALLERY_MIB`, `THUMBNAIL_PEOPLE_MIB` | Positive per-class disk budgets. Defaults are 384 MiB and 128 MiB. |
| `THUMBNAIL_FREE_MIB` | Minimum free-space floor. The default is 2048 MiB. Writes defer when budget or free-space limits would be exceeded. |
| `THUMBNAIL_REPLICA_WORKERS` | Comma-separated registered external worker IDs permitted to copy. Required when either write flag is enabled. Workers must be active, owner-scoped and hold the relevant task grant. Built-in and managed workers are excluded. |
| `THUMBNAIL_REPLICA_PORT` | Private ingress port. The default is 9418 and the listener binds `127.0.0.1` only. |
| `THUMBNAIL_HYDRATE_EXISTING` | Enables bounded background discovery of existing eligible derivatives. The default is off. Writes and eligible workers are required. |

Eligible new publications and local misses can submit best-effort copy hints when writes are enabled. Periodic discovery of older eligible derivatives requires `THUMBNAIL_HYDRATE_EXISTING=true`. Both paths obey authorization, worker eligibility, budgets and available capacity.

On an eligible external media or processing worker, `THUMBNAIL_REPLICA_URL` is optional. An unset URL disables copy polling. A configured URL must be `http://127.0.0.1:<port>` and point through a private authenticated SSH tunnel to the ingress loopback listener. Keep the ingress off nginx and public listeners. The worker sends its existing bearer to ingress only. It performs one copy at a time independently of generation and heartbeats. Its signed HTTPS S3 GET uses an immutable version or signed strong `If-Match`. It rejects redirects and verifies exact length and SHA-256 before submitting bytes. Keep credentials, bearer tokens and signed URLs out of logs.

The disk cache checks private ownership, content and revision. Automatic gallery thumbnails are limited to 2 MiB, manual frame covers to 8 MiB and People crops to 256 KiB. Dimensions are at most 384 pixels per edge for gallery and 192 for People. Local batch delivery is bounded to 40 items and 4 MiB of image bytes. The copy loop and ingress are bounded and abortable. Source artifacts remain unchanged on capacity or validation failure. Browser cache reuse requires fresh authorization and matching revision and digest.

## Listing and batch delivery

File, Gallery and album listings can include `thumbnailGrants` for authorized resident local covers. People listings can include `thumbnailGrants` for resident face covers. People album photo listings can also include `fileThumbnailGrants` for their resident file covers. These optional grants are bound to the current request and revision. Missing entries use the normal authorization batch and delivery path.

The file endpoints `/files/batch/thumbnails` and `/files/batch/thumbnail-bytes` and the People endpoints `/system/ai/people/faces/thumbnails` and `/system/ai/people/faces/thumbnail-bytes` authorize current covers. The binary response contains one unsigned 32-bit big-endian length per requested item, followed by the WebP bodies in order. Zero length indicates no local body. The client can then use an authorized S3 grant or individual resolution. Local reads recheck revisions before delivery.
