ALTER TABLE `upload_sessions`
  ADD COLUMN `s3_upload_id` TEXT NULL,
  ADD COLUMN `s3_part_size` INTEGER NULL,
  ADD COLUMN `s3_offset` BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN `s3_parts` JSON NULL,
  ADD COLUMN `s3_updated_at` DATETIME(3) NULL,
  ADD INDEX `upload_sessions_status_s3_updated_at_idx` (`status`, `s3_updated_at`),
  ADD INDEX `upload_sessions_target_connected_account_id_status_idx` (`target_connected_account_id`, `status`);

CREATE INDEX `connected_accounts_status_updated_at_idx` ON `connected_accounts`(`status`, `updated_at`);
