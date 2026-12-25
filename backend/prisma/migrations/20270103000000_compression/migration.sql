-- AlterTable
ALTER TABLE `files` ADD COLUMN `compressedVersion` CHAR(64) NULL;

-- AlterTable
ALTER TABLE `workers` ADD COLUMN `compressionCooldownUntil` DATETIME(3) NULL,
    ADD COLUMN `compressionGrants` JSON NULL,
    ADD COLUMN `compressionHeartbeatAt` DATETIME(3) NULL,
    ADD COLUMN `compressionTasks` JSON NULL;

-- AlterTable
ALTER TABLE `ai_jobs` ADD COLUMN `compressionDeadline` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `compression_policies` (
    `userId` CHAR(36) NOT NULL,
    `automatic` BOOLEAN NOT NULL DEFAULT false,
    `mode` VARCHAR(12) NOT NULL DEFAULT 'review',
    `imageMiB` INTEGER NOT NULL DEFAULT 5,
    `videoMiB` INTEGER NOT NULL DEFAULT 100,

    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `compression_jobs` (
    `id` CHAR(36) NOT NULL,
    `fileId` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `sourceVersion` CHAR(64) NOT NULL,
    `task` VARCHAR(24) NOT NULL,
    `mode` VARCHAR(12) NOT NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'queued',
    `originalBytes` BIGINT NOT NULL,
    `mimeType` VARCHAR(191) NOT NULL,
    `outputMime` VARCHAR(32) NULL,
    `outputBytes` BIGINT NULL,
    `sha256` CHAR(64) NULL,
    `sourceEtag` VARCHAR(255) NULL,
    `objectId` VARCHAR(191) NULL,
    `outputEtag` VARCHAR(255) NULL,
    `previewHash` CHAR(64) NULL,
    `previewSession` CHAR(36) NULL,
    `previewUntil` DATETIME(3) NULL,
    `expiresAt` DATETIME(3) NULL,
    `workerId` VARCHAR(48) NULL,
    `leaseHash` CHAR(64) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `availableAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `attempt` INTEGER NOT NULL DEFAULT 0,
    `errorCode` VARCHAR(64) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `compression_jobs_userId_status_createdAt_idx`(`userId`, `status`, `createdAt`),
    INDEX `compression_jobs_status_availableAt_idx`(`status`, `availableAt`),
    INDEX `compression_jobs_workerId_status_idx`(`workerId`, `status`),
    INDEX `compression_jobs_objectId_idx`(`objectId`),
    UNIQUE INDEX `compression_jobs_fileId_sourceVersion_key`(`fileId`, `sourceVersion`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `compression_objects` (
    `id` CHAR(36) NOT NULL,
    `accountId` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `jobId` CHAR(36) NOT NULL,
    `objectId` VARCHAR(191) NOT NULL,
    `etag` VARCHAR(255) NULL,
    `bytes` BIGINT NOT NULL,
    `session` MEDIUMTEXT NULL,
    `state` VARCHAR(16) NOT NULL,
    `nextCheck` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `compression_objects_state_nextCheck_idx`(`state`, `nextCheck`),
    INDEX `compression_objects_jobId_idx`(`jobId`),
    UNIQUE INDEX `compression_objects_accountId_objectId_key`(`accountId`, `objectId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `compression_policies` ADD CONSTRAINT `compression_policies_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `compression_jobs` ADD CONSTRAINT `compression_jobs_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
