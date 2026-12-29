-- Old READY receipts pointed to local files. Keep restrictions while rebuilding from the original.
ALTER TABLE media_recovery_jobs ADD COLUMN preview_restricted BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE media_recovery_jobs
SET preview_restricted = IF(outcome IN ('REPAIRED', 'PARTIAL'), TRUE, FALSE),
    status = IF(source_sha256 IS NULL, 'WAITING_SOURCE', 'QUEUED'),
    stage = NULL, outcome = NULL, reason_code = NULL, artifact_key = NULL,
    output_mime = NULL, output_bytes = NULL, output_digest = NULL, source_generation = NULL,
    detected_kind = NULL, detected_format = NULL, detected_mime_type = NULL,
    attempt = 0, available_at = UTC_TIMESTAMP(3), lease_token = NULL, lease_expires_at = NULL,
    progress_bytes = NULL, progress_total_bytes = NULL, progress_units = NULL, progress_total_units = NULL,
    evidence_summary = NULL, coverage_summary = NULL, completed_at = NULL, updated_at = UTC_TIMESTAMP(3)
WHERE status = 'READY' AND (artifact_key IS NOT NULL OR outcome IN ('REPAIRED', 'PARTIAL'));
