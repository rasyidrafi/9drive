-- Durable handoff from the compression worker to the trusted validation queue.
-- The output declaration already lives on the job; these columns fence one
-- validation attempt at a time and remember whether the encoder normalized.
ALTER TABLE `compression_jobs`
  ADD COLUMN `normalized` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `validationLeaseHash` CHAR(64) NULL,
  ADD COLUMN `validationLeaseExpiresAt` DATETIME(3) NULL,
  ADD COLUMN `validationAttempts` INTEGER NOT NULL DEFAULT 0,
  ADD INDEX `compression_job_validation_idx` (`status`, `processingFinishedAt`);
