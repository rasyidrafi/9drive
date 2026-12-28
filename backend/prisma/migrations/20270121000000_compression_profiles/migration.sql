ALTER TABLE `compression_policies` ADD COLUMN `workerPlan` TEXT NULL;
ALTER TABLE `compression_jobs` ADD COLUMN `workerPlan` TEXT NULL;
