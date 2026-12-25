CREATE TABLE `compression_quota_refreshes` (
    `account_id` CHAR(36) NOT NULL,
    `revision` CHAR(36) NOT NULL,
    `next_check` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `compression_quota_refreshes_next_check_idx`(`next_check`),
    PRIMARY KEY (`account_id`),
    CONSTRAINT `compression_quota_refreshes_account_id_fkey`
        FOREIGN KEY (`account_id`) REFERENCES `connected_accounts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
