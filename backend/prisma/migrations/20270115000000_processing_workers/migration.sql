-- AlterTable
ALTER TABLE `workers` ADD COLUMN `processingCapabilities` JSON NULL,
    ADD COLUMN `processingConcurrency` INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN `processingGrants` JSON NULL,
    ADD COLUMN `processingHeartbeatAt` DATETIME(3) NULL,
    ADD COLUMN `processingResources` JSON NULL,
    ADD COLUMN `processingTasks` JSON NULL;

-- CreateTable
CREATE TABLE `worker_policies` (
    `userId` CHAR(36) NOT NULL,
    `routing` TEXT NOT NULL,

    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `processing_jobs` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `task` VARCHAR(40) NOT NULL,
    `status` VARCHAR(20) NOT NULL DEFAULT 'queued',
    `params` JSON NOT NULL,
    `result` JSON NULL,
    `inputBytes` BIGINT NOT NULL,
    `priority` INTEGER NOT NULL DEFAULT 2,
    `workerId` CHAR(36) NULL,
    `targetWorkerId` CHAR(36) NULL,
    `leaseHash` CHAR(64) NULL,
    `leaseExpiresAt` DATETIME(3) NULL,
    `attempt` INTEGER NOT NULL DEFAULT 0,
    `progressPercent` INTEGER NULL,
    `etaAt` DATETIME(3) NULL,
    `errorCode` VARCHAR(64) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `startedAt` DATETIME(3) NULL,
    `completedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,

    INDEX `processing_jobs_userId_status_createdAt_idx`(`userId`, `status`, `createdAt`),
    INDEX `processing_jobs_workerId_status_idx`(`workerId`, `status`),
    INDEX `processing_jobs_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `worker_policies` ADD CONSTRAINT `worker_policies_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `processing_jobs` ADD CONSTRAINT `processing_jobs_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE `media_policies`
  MODIFY `imageRouting` VARCHAR(48) NOT NULL DEFAULT 'prefer-external',
  MODIFY `videoRouting` VARCHAR(48) NOT NULL DEFAULT 'prefer-external';

ALTER TABLE `media_jobs`
  ADD COLUMN `startedAt` DATETIME(3) NULL,
  ADD COLUMN `completedAt` DATETIME(3) NULL,
  ADD COLUMN `progressPercent` INTEGER NULL,
  ADD COLUMN `etaAt` DATETIME(3) NULL;
ALTER TABLE `ai_jobs`
  ADD COLUMN `startedAt` DATETIME(3) NULL,
  ADD COLUMN `progressPercent` INTEGER NULL,
  ADD COLUMN `etaAt` DATETIME(3) NULL;
