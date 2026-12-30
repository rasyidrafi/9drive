ALTER TABLE `s3_storage_configs`
  ADD COLUMN `etag_mode` VARCHAR(16) NOT NULL DEFAULT 'auto',
  ADD COLUMN `etag_probe_at` DATETIME NULL;
