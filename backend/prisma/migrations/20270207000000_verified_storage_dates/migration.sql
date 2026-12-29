ALTER TABLE private_artifacts
  ADD COLUMN verified_modified_at DATETIME(3) NULL,
  ADD COLUMN verify_after DATETIME(3) NULL,
  ADD INDEX private_artifacts_user_id_verify_after_idx(user_id, verify_after);

ALTER TABLE compression_jobs
  ADD COLUMN outputVerifyAfter DATETIME(3) NULL,
  ADD INDEX compression_jobs_userId_outputVerifyAfter_idx(userId, outputVerifyAfter);

ALTER TABLE archive_jobs
  ADD COLUMN verifiedModifiedAt DATETIME(3) NULL;

-- Recheck only referenced publications. The external verifier compares complete
-- object bytes to the committed digest before recording a storage timestamp.
UPDATE private_artifacts a
JOIN files f ON f.id = a.file_id AND f.user_id = a.user_id AND f.connected_account_id = a.account_id
LEFT JOIN media_jobs j ON j.fileId = f.id AND j.userId = f.user_id AND j.status = 'completed' AND BINARY j.outputKey = BINARY a.object_key
LEFT JOIN thumbnail_overrides t ON t.fileId = f.id
LEFT JOIN media_recovery_jobs r ON r.file_id = f.id AND r.user_id = f.user_id AND r.status = 'READY'
  AND r.output_digest = a.digest AND r.output_bytes = a.bytes AND r.artifact_key IS NOT NULL
  AND BINARY a.object_key = BINARY CONCAT('.9drive-private/recovery-v1/', SHA2(f.user_id, 256), '/', SHA2(f.id, 256), '/', r.artifact_key)
SET a.verify_after = UTC_TIMESTAMP(3)
WHERE f.status = 'active' AND f.deleted_at IS NULL AND f.provider = 's3' AND f.pending_sha256 IS NULL
  AND a.verified_etag IS NOT NULL AND a.delete_after IS NULL
  AND (j.id IS NOT NULL OR r.id IS NOT NULL OR BINARY t.thumbnailReceipt->>'$.key' = BINARY a.object_key OR BINARY t.posterReceipt->>'$.key' = BINARY a.object_key);

UPDATE compression_jobs j
JOIN files f ON f.id = j.fileId AND f.user_id = j.userId
SET j.outputVerifyAfter = UTC_TIMESTAMP(3)
WHERE f.status = 'active' AND f.deleted_at IS NULL AND f.provider = 's3' AND f.pending_sha256 IS NULL
  AND j.status = 'completed' AND j.mode = 'derivative' AND j.worker_proof IS NOT NULL
  AND j.objectId IS NOT NULL AND j.sha256 IS NOT NULL AND j.outputEtag IS NOT NULL AND j.outputModifiedAt IS NULL;
