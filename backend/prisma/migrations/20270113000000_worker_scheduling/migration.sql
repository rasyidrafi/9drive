ALTER TABLE `workers` ADD COLUMN `compressionConcurrency` INTEGER NOT NULL DEFAULT 1;
ALTER TABLE `compression_policies` ADD COLUMN `routing` TEXT NULL;
ALTER TABLE `compression_jobs`
  ADD COLUMN `queuedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ADD COLUMN `startedAt` DATETIME(3) NULL,
  ADD COLUMN `processingFinishedAt` DATETIME(3) NULL,
  ADD COLUMN `completedAt` DATETIME(3) NULL,
  ADD COLUMN `progressPercent` INTEGER NULL,
  ADD COLUMN `etaAt` DATETIME(3) NULL;

UPDATE `compression_jobs` SET `queuedAt` = `createdAt`;
