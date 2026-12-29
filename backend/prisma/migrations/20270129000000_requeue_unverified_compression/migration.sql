-- Run with the old workers drained. Never publish an output without the new worker proof.
START TRANSACTION;
UPDATE `compression_objects` AS o JOIN `compression_jobs` AS j
  ON j.id = o.jobId AND j.objectId = o.objectId AND j.userId = o.userId
SET o.state = 'discard', o.nextCheck = UTC_TIMESTAMP(3), o.updatedAt = UTC_TIMESTAMP(3)
WHERE j.worker_proof IS NULL AND j.status IN ('validating', 'review') AND o.state IN ('uploading', 'staged');
UPDATE `compression_jobs`
SET status = 'queued', attempt = 0, availableAt = UTC_TIMESTAMP(3), queuedAt = UTC_TIMESTAMP(3),
    updatedAt = UTC_TIMESTAMP(3), startedAt = NULL, processingFinishedAt = NULL, completedAt = NULL,
    workerId = NULL, leaseHash = NULL, leaseExpiresAt = NULL, validationLeaseHash = NULL,
    validationLeaseExpiresAt = NULL, validationAttempts = 0, previewHash = NULL, previewSession = NULL,
    previewUntil = NULL, expiresAt = NULL, sha256 = NULL, normalized = FALSE, sourceEtag = NULL,
    objectId = NULL, outputEtag = NULL, outputBytes = NULL, outputMime = NULL, outputModifiedAt = NULL,
    progressPercent = NULL, etaAt = NULL, errorCode = NULL
WHERE worker_proof IS NULL AND status IN ('validating', 'review');
COMMIT;
