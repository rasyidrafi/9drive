-- CreateTable
CREATE TABLE `ai_vector_policies` (
    `user_id` CHAR(36) NOT NULL,
    `image` BOOLEAN NOT NULL DEFAULT false,
    `face` BOOLEAN NOT NULL DEFAULT false,

    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_vector_entries` (
    `job_id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `collection` VARCHAR(76) NOT NULL,
    `source_updated_at` DATETIME(3) NOT NULL,
    `state` VARCHAR(16) NOT NULL,
    `points` INTEGER NOT NULL DEFAULT 0,
    `synced_at` DATETIME(3) NULL,

    INDEX `ai_vector_entries_user_id_state_idx`(`user_id`, `state`),
    INDEX `ai_vector_entries_collection_idx`(`collection`),
    PRIMARY KEY (`job_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_vector_leases` (
    `id` INTEGER NOT NULL,
    `token` CHAR(36) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `ai_job_vector_scan_idx` ON `ai_jobs`(`task`, `status`, `id`);

-- AddForeignKey
ALTER TABLE `ai_vector_policies` ADD CONSTRAINT `ai_vector_policies_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
