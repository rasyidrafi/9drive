ALTER TABLE `files`
    ADD COLUMN `thumbnailPositionX` DOUBLE NOT NULL DEFAULT 0.5,
    ADD COLUMN `thumbnailPositionY` DOUBLE NOT NULL DEFAULT 0.5,
    ADD COLUMN `thumbnailOverrideVersion` CHAR(64) NULL,
    ADD COLUMN `thumbnailOverrideSource` CHAR(64) NULL;

CREATE TABLE `thumbnail_overrides` (
    `fileId` CHAR(36) NOT NULL,
    `thumbnail` MEDIUMBLOB NULL,
    `poster` MEDIUMBLOB NULL,
    `version` CHAR(64) NULL,
    `timestampMs` DOUBLE NULL,
    `requestId` CHAR(64) NULL,
    `requestSource` CHAR(64) NULL,
    `requestTimestampMs` DOUBLE NULL,
    `requestX` DOUBLE NULL,
    `requestY` DOUBLE NULL,
    `requestStatus` VARCHAR(16) NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `availableAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `claimToken` CHAR(64) NULL,
    `claimExpiresAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    INDEX `thumbnail_overrides_requestStatus_availableAt_idx`(`requestStatus`, `availableAt`),
    INDEX `thumbnail_overrides_requestStatus_claimExpiresAt_idx`(`requestStatus`, `claimExpiresAt`),
    PRIMARY KEY (`fileId`),
    CONSTRAINT `thumbnail_overrides_fileId_fkey` FOREIGN KEY (`fileId`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
