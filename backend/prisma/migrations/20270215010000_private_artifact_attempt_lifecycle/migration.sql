-- Lifecycle metadata for reclaiming abandoned, unpublished attempt uploads.
-- Existing rows keep NULL ownership and remain fail-closed for the attempt reaper.
ALTER TABLE `private_artifacts`
  ADD COLUMN `storage_fingerprint` CHAR(64) NULL,
  ADD COLUMN `attempt_kind` VARCHAR(16) NULL,
  ADD COLUMN `attempt_id` CHAR(36) NULL,
  ADD COLUMN `write_expires_at` DATETIME(3) NULL,
  ADD COLUMN `abandoned_at` DATETIME(3) NULL,
  ADD COLUMN `absence_seen_at` DATETIME(3) NULL,
  ADD COLUMN `reclaim_claimed_at` DATETIME(3) NULL,
  ADD COLUMN `reclaim_after` DATETIME(3) NULL,
  ADD INDEX `private_artifacts_write_expires_at_idx`(`write_expires_at`),
  ADD INDEX `private_artifacts_reclaim_after_idx`(`reclaim_after`),
  ADD INDEX `private_artifacts_attempt_kind_attempt_id_idx`(`attempt_kind`, `attempt_id`);
