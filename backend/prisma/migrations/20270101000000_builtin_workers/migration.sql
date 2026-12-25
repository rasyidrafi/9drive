ALTER TABLE `ai_workers`
  ADD COLUMN `managed_key` VARCHAR(48) NULL,
  ADD COLUMN `cloud_config` TEXT NULL,
  ADD COLUMN `cloud_last_run` DATETIME(3) NULL,
  ADD COLUMN `cloud_error` VARCHAR(100) NULL,
  ADD UNIQUE INDEX `ai_workers_user_id_managed_key_key` (`user_id`, `managed_key`);
