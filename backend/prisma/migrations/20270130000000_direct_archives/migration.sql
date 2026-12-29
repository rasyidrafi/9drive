CREATE TABLE `archive_jobs` (
 `id` CHAR(36) NOT NULL, `userId` CHAR(36) NOT NULL, `accountId` CHAR(36) NOT NULL, `sources` JSON NOT NULL,
 `totalBytes` BIGINT NOT NULL, `status` VARCHAR(12) NOT NULL DEFAULT 'queued', `leaseHash` CHAR(64) NULL,
 `leaseUntil` DATETIME(3) NULL, `availableAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 `expiresAt` DATETIME(3) NOT NULL, `digest` CHAR(64) NULL, `outputBytes` BIGINT NULL, `attempts` INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (`id`), UNIQUE INDEX `archive_jobs_leaseHash_key` (`leaseHash`),
 INDEX `archive_jobs_userId_status_availableAt_idx` (`userId`, `status`, `availableAt`),
 INDEX `archive_jobs_expiresAt_idx` (`expiresAt`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
