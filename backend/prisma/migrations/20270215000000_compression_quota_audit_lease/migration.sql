ALTER TABLE `compression_quota_refreshes`
  ADD COLUMN `failures` INT NOT NULL DEFAULT 0,
  ADD COLUMN `lease_until` DATETIME(3) NULL;
