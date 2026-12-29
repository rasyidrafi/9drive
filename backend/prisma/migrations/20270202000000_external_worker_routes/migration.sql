-- Drain prior upload sessions first. Remove the obsolete provider session capability.
ALTER TABLE upload_sessions DROP COLUMN google_session_uri;
-- Keep the provider's original Content-Type when a verification worker recognizes a different media type.
ALTER TABLE files ADD COLUMN storage_mime_type VARCHAR(191) NULL;
ALTER TABLE media_jobs ADD COLUMN sourceEtag VARCHAR(1024) NULL;

-- Keep explicit external assignments. All other policies select among the owner's registered workers.
UPDATE media_policies
SET imageRouting = IF(imageRouting LIKE 'worker:_%' AND imageRouting NOT IN ('worker:builtin', 'worker:00000000-0000-4000-8000-000000000002'), imageRouting, 'external-only'),
    videoRouting = IF(videoRouting LIKE 'worker:_%' AND videoRouting NOT IN ('worker:builtin', 'worker:00000000-0000-4000-8000-000000000002'), videoRouting, 'external-only');
ALTER TABLE media_policies
  ALTER COLUMN imageRouting SET DEFAULT 'external-only',
  ALTER COLUMN videoRouting SET DEFAULT 'external-only';
UPDATE worker_policies SET routing = '{}' WHERE NOT JSON_VALID(routing);
UPDATE worker_policies p
SET routing = COALESCE((
  SELECT JSON_OBJECTAGG(r.taskName, JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName))))
  FROM JSON_TABLE(JSON_KEYS(p.routing), '$[*]' COLUMNS(taskName VARCHAR(191) PATH '$')) r
  WHERE JSON_UNQUOTE(JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName), '.mode'))) = 'external-only'
    OR (JSON_UNQUOTE(JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName), '.mode'))) = 'specific'
        AND JSON_UNQUOTE(JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName), '.workerId'))) NOT IN ('builtin', '00000000-0000-4000-8000-000000000002'))
), '{}');

UPDATE compression_policies SET routing = '{}' WHERE NOT JSON_VALID(routing);
UPDATE compression_policies p
SET routing = COALESCE((
  SELECT JSON_OBJECTAGG(r.taskName, JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName))))
  FROM JSON_TABLE(JSON_KEYS(p.routing), '$[*]' COLUMNS(taskName VARCHAR(191) PATH '$')) r
  WHERE JSON_UNQUOTE(JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName), '.mode'))) = 'external-only'
    OR (JSON_UNQUOTE(JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName), '.mode'))) = 'specific'
        AND JSON_UNQUOTE(JSON_EXTRACT(p.routing, CONCAT('$.', JSON_QUOTE(r.taskName), '.workerId'))) NOT IN ('builtin', '00000000-0000-4000-8000-000000000002'))
), '{}') WHERE p.routing IS NOT NULL;

-- The direct scheduler needs a worker-confirmed digest before claiming pre-existing requests.
UPDATE files f JOIN compression_jobs j ON f.id = j.fileId AND f.user_id = j.userId
SET f.verify_after = UTC_TIMESTAMP(3)
WHERE j.status IN ('queued', 'leased') AND f.provider = 's3' AND f.status = 'active'
  AND f.deleted_at IS NULL AND f.content_sha256 IS NULL AND f.verify_after IS NULL;

-- Drain workers before applying. No prior producer can resume its in-memory authorization checks.
UPDATE processing_jobs SET status = 'cancelled', errorCode = 'DISPATCH_ENDED',
  params = JSON_OBJECT(), result = NULL, leaseHash = NULL, leaseExpiresAt = NULL,
  completedAt = UTC_TIMESTAMP(3), updatedAt = UTC_TIMESTAMP(3)
WHERE status IN ('queued', 'leased');
ALTER TABLE processing_jobs DROP COLUMN fallbackAt;
DROP TABLE processing_builtin;
DROP TABLE media_runtime;
UPDATE workers SET status = 'revoked', session_hash = NULL, session_expires_at = NULL,
  enrollment_hash = NULL, enrollment_expires_at = NULL, credential_hash = NULL
WHERE managed_key IS NOT NULL OR id IN ('builtin', '00000000-0000-4000-8000-000000000002');
ALTER TABLE workers DROP COLUMN cloud_config, DROP COLUMN cloud_last_run, DROP COLUMN cloud_error;

-- Rebuild only the previous local thumbnails. Source objects and user-selected positions are unchanged.
UPDATE media_jobs j JOIN files f ON f.id = j.fileId AND f.user_id = j.userId
SET j.status = 'queued', j.attempt = 0, j.outputKey = NULL, j.outputBytes = NULL,
    j.workerId = NULL, j.leaseHash = NULL, j.leaseExpiresAt = NULL, j.errorCode = NULL,
    j.queuedAt = UTC_TIMESTAMP(3), j.startedAt = NULL, j.completedAt = NULL,
    j.processingFinishedAt = NULL, j.availableAt = UTC_TIMESTAMP(3), j.updatedAt = UTC_TIMESTAMP(3)
WHERE f.provider = 's3' AND f.status = 'active' AND f.deleted_at IS NULL
  AND j.status = 'completed' AND (j.outputKey IS NULL OR j.outputKey NOT LIKE '.9drive-private/thumb/%');
