ALTER TABLE `processing_jobs`
  ADD COLUMN `executionMode` VARCHAR(24) NOT NULL DEFAULT 'external-only',
  ADD COLUMN `fallbackAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `processingFinishedAt` DATETIME(3) NULL;
ALTER TABLE `media_jobs`
  ADD COLUMN `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `processingFinishedAt` DATETIME(3) NULL;
ALTER TABLE `ai_jobs`
  ADD COLUMN `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `processingFinishedAt` DATETIME(3) NULL;
ALTER TABLE `workers`
  ADD COLUMN `compressionCapabilities` JSON NULL,
  ADD COLUMN `compressionResources` JSON NULL,
  ADD COLUMN `mediaResources` JSON NULL,
  ADD COLUMN `aiResources` JSON NULL;

-- Historical queue entry is unknown; creation is the only safe approximation.
UPDATE `processing_jobs` SET `queuedAt` = `createdAt`;
UPDATE `media_jobs` SET `queuedAt` = `createdAt`;
UPDATE `ai_jobs` SET `queuedAt` = `created_at`;

-- Timings describe the current attempt. Requeue clears stale attempt timestamps.
-- A lease is the earliest observable start, not a claim about CPU execution.
CREATE TRIGGER `media_jobs_timing_update` BEFORE UPDATE ON `media_jobs` FOR EACH ROW
SET NEW.`queuedAt` = IF(NEW.`status` = 'queued' AND OLD.`status` <> 'queued', UTC_TIMESTAMP(3), NEW.`queuedAt`),
    NEW.`startedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` = 'leased' AND OLD.`status` <> 'leased' THEN COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`startedAt` END,
    NEW.`processingFinishedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL THEN COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`processingFinishedAt` END,
    NEW.`completedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped') THEN COALESCE(NEW.`completedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`completedAt` END;

CREATE TRIGGER `media_jobs_timing_insert` BEFORE INSERT ON `media_jobs` FOR EACH ROW
SET NEW.`startedAt` = IF(NEW.`status` = 'leased', COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)), NEW.`startedAt`),
    NEW.`processingFinishedAt` = IF(NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL, COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)), NEW.`processingFinishedAt`),
    NEW.`completedAt` = IF(NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped'), COALESCE(NEW.`completedAt`, UTC_TIMESTAMP(3)), NEW.`completedAt`);

CREATE TRIGGER `compression_jobs_timing_update` BEFORE UPDATE ON `compression_jobs` FOR EACH ROW
SET NEW.`queuedAt` = IF(NEW.`status` = 'queued' AND OLD.`status` <> 'queued', UTC_TIMESTAMP(3), NEW.`queuedAt`),
    NEW.`startedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` = 'leased' AND OLD.`status` <> 'leased' THEN COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`startedAt` END,
    NEW.`processingFinishedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL THEN COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`processingFinishedAt` END,
    NEW.`completedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped') THEN COALESCE(NEW.`completedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`completedAt` END;

CREATE TRIGGER `compression_jobs_timing_insert` BEFORE INSERT ON `compression_jobs` FOR EACH ROW
SET NEW.`startedAt` = IF(NEW.`status` = 'leased', COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)), NEW.`startedAt`),
    NEW.`processingFinishedAt` = IF(NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL, COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)), NEW.`processingFinishedAt`),
    NEW.`completedAt` = IF(NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped'), COALESCE(NEW.`completedAt`, UTC_TIMESTAMP(3)), NEW.`completedAt`);

CREATE TRIGGER `ai_jobs_timing_update` BEFORE UPDATE ON `ai_jobs` FOR EACH ROW
SET NEW.`queuedAt` = IF(NEW.`status` = 'queued' AND OLD.`status` <> 'queued', UTC_TIMESTAMP(3), NEW.`queuedAt`),
    NEW.`startedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` = 'leased' AND OLD.`status` <> 'leased' THEN COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`startedAt` END,
    NEW.`processingFinishedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL THEN COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`processingFinishedAt` END,
    NEW.`completed_at` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped') THEN COALESCE(NEW.`completed_at`, UTC_TIMESTAMP(3)) ELSE NEW.`completed_at` END;

CREATE TRIGGER `ai_jobs_timing_insert` BEFORE INSERT ON `ai_jobs` FOR EACH ROW
SET NEW.`startedAt` = IF(NEW.`status` = 'leased', COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)), NEW.`startedAt`),
    NEW.`processingFinishedAt` = IF(NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL, COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)), NEW.`processingFinishedAt`),
    NEW.`completed_at` = IF(NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped'), COALESCE(NEW.`completed_at`, UTC_TIMESTAMP(3)), NEW.`completed_at`);

CREATE TRIGGER `processing_jobs_timing_update` BEFORE UPDATE ON `processing_jobs` FOR EACH ROW
SET NEW.`queuedAt` = IF(NEW.`status` = 'queued' AND OLD.`status` <> 'queued', UTC_TIMESTAMP(3), NEW.`queuedAt`),
    NEW.`startedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` = 'leased' AND OLD.`status` <> 'leased' THEN COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`startedAt` END,
    NEW.`processingFinishedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL THEN COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`processingFinishedAt` END,
    NEW.`completedAt` = CASE WHEN NEW.`status` = 'queued' AND OLD.`status` <> 'queued' THEN NULL
      WHEN NEW.`status` <> OLD.`status` AND NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped') THEN COALESCE(NEW.`completedAt`, UTC_TIMESTAMP(3)) ELSE NEW.`completedAt` END;

CREATE TRIGGER `processing_jobs_timing_insert` BEFORE INSERT ON `processing_jobs` FOR EACH ROW
SET NEW.`startedAt` = IF(NEW.`status` = 'leased', COALESCE(NEW.`startedAt`, UTC_TIMESTAMP(3)), NEW.`startedAt`),
    NEW.`processingFinishedAt` = IF(NEW.`status` IN ('validating', 'review', 'completed', 'failed', 'cancelled', 'skipped') AND NEW.`startedAt` IS NOT NULL, COALESCE(NEW.`processingFinishedAt`, UTC_TIMESTAMP(3)), NEW.`processingFinishedAt`),
    NEW.`completedAt` = IF(NEW.`status` IN ('completed', 'failed', 'cancelled', 'skipped'), COALESCE(NEW.`completedAt`, UTC_TIMESTAMP(3)), NEW.`completedAt`);
