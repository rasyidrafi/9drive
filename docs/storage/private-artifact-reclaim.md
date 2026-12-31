# Private artifact attempt reclamation

This is an **explicit, endpoint-scoped opt-in**. By default, cleanup does not
query attempt-owned private artifact rows or issue HEAD/DELETE requests for
new abandoned uploads. The existing source-permanent-deletion path remains
available, with two separated absence observations before releasing quota.

No endpoint (including the current Bull/Filen gateway) is enabled
automatically. Setting credentials, `etagMode`, or an endpoint URL does not opt
in. An operator must explicitly configure an endpoint after verifying the
storage contract below.

## Required provider contract

Only list an endpoint when all of these are true for the exact deployed
gateway and bucket:

1. The gateway enforces a **hard total upper bound** on an accepted PUT,
   covering request acceptance, queueing, writeback, commit, and any delayed
   finalization. It must be a total deadline, not an inactivity timeout and not
   only the presigned URL expiry. Record the tested bound in milliseconds as
   `testedHardPutDeadlineMs`.
2. The gateway has reliable existence observations: a HEAD 404 cannot be a
   transient false absence for a committed or still-committing object.
3. Conditional DELETE semantics are reliable for the validators used here:
   strong ETag with `IfMatch` and version id where observed, or exact
   `IfMatchLastModifiedTime` plus `IfMatchSize` for the dated `""` ETag form.
   Unsupported or mismatched generations remain fail-closed; unconditional
   delete is never used.
4. Signing, gateway, and provider clocks fit within the configured
   `clockSkewMs`. Signing already caps the presigned URL expiry at 45 seconds;
   the API waits until
   `writeExpiresAt + testedHardPutDeadlineMs + clockSkewMs` before any
   object observation or reclamation attempt.
5. Tests cover: a PUT accepted just before signed URL expiry continuing beyond
   `writeExpiresAt + 120s`; queue/writeback/commit delay; absence visibility;
   conditional delete; and replacement/rotation of bucket, endpoint, region,
   prefix, and config identity. If any of these cannot be proven, do not opt
   in the endpoint.

`PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS` is a JSON array of explicit entries
(maximum 16, duplicate endpoints rejected):

```json
[
  {
    "endpoint": "https://s3.example.test",
    "testedHardPutDeadlineMs": 120000,
    "clockSkewMs": 5000,
    "tested": true
  }
]
```

- `endpoint` must be an HTTPS URL without credentials, query, or fragment and
  must match the registered `S3StorageConfig.endpoint`. Endpoints with no
  explicit URL are not eligible.
- `testedHardPutDeadlineMs` is a positive integer capped at `300000` ms.
- `clockSkewMs` is a nonnegative integer capped at `60000` ms.
- `tested` must be literal `true`.
- Malformed JSON, an invalid entry, an over-cap value, an insecure endpoint,
  or duplicate endpoints disable reclamation for the entire list.

## Stored target binding

Each new attempt registration records a SHA-256 fingerprint of the storage
target (`S3StorageConfig` id, bucket, endpoint, region, forcePathStyle, prefix)
with the artifact reservation. Reclamation loads the present active,
owner-scoped storage config, recomputes the fingerprint, and requires an exact
match before any HEAD or conditional DELETE. Missing config, changed
bucket/endpoint/config id/region/addressing/prefix, a missing fingerprint, or
an unlisted endpoint all fail closed and reschedule without contacting
storage. Existing rows without a fingerprint are never auto-reclaimed.

## Bounded cleanup and failure handling

When no valid endpoint is configured, attempt cleanup returns before any
attempt-row query or S3 request. When enabled, work is bounded to 32 rows per
run. HEAD and conditional DELETE requests use a finite 15-second abort signal.
A single 404 only records absence; a second separated observation is still
required before releasing quota. Network errors, timeouts, metadata/checksum
mismatch, unsupported validators, changed configuration, or removed opt-in all
defer without releasing quota. Legacy source-permanent-deletion cleanup keeps
its existing two-absence behavior and does not use the attempt opt-in.

## Phased limits

Unconfirmed writes, confirmed abandoned processing attempts, and attempted
reclamation remain fail-closed unless an explicitly tested endpoint contract
and matching stored target fingerprint exist. Legacy rows, arbitrary private
keys, confirmed published artifacts, media past generations, and local
rendition manifests still require a separate publication/reference-eviction
design.
