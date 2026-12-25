-- Media and AI use one registry. Rename in place; no compatibility view or second copy.
RENAME TABLE `ai_workers` TO `workers`;
ALTER TABLE `workers`
    DROP FOREIGN KEY `ai_workers_user_id_fkey`,
    RENAME INDEX `ai_workers_enrollment_hash_key` TO `workers_enrollment_hash_key`,
    RENAME INDEX `ai_workers_credential_hash_key` TO `workers_credential_hash_key`,
    RENAME INDEX `ai_workers_session_hash_key` TO `workers_session_hash_key`,
    RENAME INDEX `ai_workers_user_id_created_at_idx` TO `workers_user_id_created_at_idx`,
    RENAME INDEX `ai_workers_user_id_managed_key_key` TO `workers_user_id_managed_key_key`,
    ADD CONSTRAINT `workers_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE `workers` ADD COLUMN `mediaCapacity` INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN `mediaCooldownUntil` DATETIME(3) NULL,
    ADD COLUMN `mediaFailures` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `mediaFormats` JSON NULL,
    ADD COLUMN `mediaHeartbeatAt` DATETIME(3) NULL,
    ADD COLUMN `mediaOnlineSince` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `media_jobs` (
    `id` CHAR(36) NOT NULL,
    `fileId` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `task` VARCHAR(48) NOT NULL,
    `sourceVersion` CHAR(64) NOT NULL,
    `profileVersion` INTEGER NOT NULL DEFAULT 1,
    `priority` INTEGER NOT NULL DEFAULT 10,
    `status` VARCHAR(16) NOT NULL DEFAULT 'queued',
    `attempt` INTEGER NOT NULL DEFAULT 0,
    `availableAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `workerId` VARCHAR(48) NULL,
    `leaseHash` CHAR(64) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `errorCode` VARCHAR(48) NULL,
    `outputKey` VARCHAR(128) NULL,
    `outputBytes` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `media_jobs_userId_status_priority_availableAt_idx`(`userId`, `status`, `priority`, `availableAt`),
    INDEX `media_jobs_status_leaseExpiresAt_idx`(`status`, `leaseExpiresAt`),
    INDEX `media_jobs_outputKey_idx`(`outputKey`),
    INDEX `media_jobs_workerId_status_leaseExpiresAt_idx`(`workerId`, `status`, `leaseExpiresAt`),
    INDEX `media_jobs_status_availableAt_idx`(`status`, `availableAt`),
    UNIQUE INDEX `media_jobs_fileId_task_sourceVersion_profileVersion_key`(`fileId`, `task`, `sourceVersion`, `profileVersion`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `media_runtime` (
    `id` VARCHAR(48) NOT NULL,
    `cooldownUntil` DATETIME(3) NULL,
    `failures` INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `media_policies` (
    `userId` CHAR(36) NOT NULL,
    `imageRouting` VARCHAR(24) NOT NULL DEFAULT 'prefer-external',
    `videoRouting` VARCHAR(24) NOT NULL DEFAULT 'prefer-external',
    `imageEnabled` BOOLEAN NOT NULL DEFAULT true,
    `videoEnabled` BOOLEAN NOT NULL DEFAULT true,
    `backfillCursor` CHAR(36) NULL,
    `backfillActive` BOOLEAN NOT NULL DEFAULT false,

    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `media_jobs` ADD CONSTRAINT `media_jobs_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `media_policies` ADD CONSTRAINT `media_policies_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
