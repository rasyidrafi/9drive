-- Immutable People grouping payloads live outside processing_jobs so lease,
-- renewal and status updates never rewrite them into FULL row binlog images.
CREATE TABLE `processing_grouping_evidence` (
  `jobId` CHAR(36) NOT NULL,
  `params` JSON NOT NULL,
  `expiresAt` DATETIME(3) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `processing_grouping_evidence_expiresAt_idx`(`expiresAt`),
  PRIMARY KEY (`jobId`),
  CONSTRAINT `processing_grouping_evidence_jobId_fkey` FOREIGN KEY (`jobId`) REFERENCES `processing_jobs` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
