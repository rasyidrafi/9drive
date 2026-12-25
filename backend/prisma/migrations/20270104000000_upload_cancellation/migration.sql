ALTER TABLE `upload_sessions`
  ADD COLUMN `cancel_requested_at` DATETIME(3) NULL,
  ADD INDEX `upload_sessions_cancel_requested_at_id_idx` (`cancel_requested_at`, `id`);
