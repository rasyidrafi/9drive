-- CreateTable
CREATE TABLE `ai_people_states` (
    `user_id` CHAR(36) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `revision` INTEGER NOT NULL DEFAULT 0,
    `undo` JSON NULL,
    `work_key` CHAR(64) NULL,
    `cursor` CHAR(64) NULL,
    `failed` BOOLEAN NOT NULL DEFAULT false,
    `last_sync_at` DATETIME(3) NULL,

    PRIMARY KEY (`user_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_people` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `name` VARCHAR(191) NULL,
    `hidden` BOOLEAN NOT NULL DEFAULT false,
    `cover_id` CHAR(64) NULL,

    INDEX `ai_people_user_id_hidden_idx`(`user_id`, `hidden`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_people_sources` (
    `job_id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `version` DATETIME(3) NOT NULL,
    `space` VARCHAR(76) NOT NULL,
    `faces` JSON NOT NULL,

    INDEX `ai_people_sources_user_id_space_idx`(`user_id`, `space`),
    PRIMARY KEY (`job_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ai_people_states` ADD CONSTRAINT `ai_people_states_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_people` ADD CONSTRAINT `ai_people_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ai_people_states`(`user_id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_people_sources` ADD CONSTRAINT `ai_people_sources_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ai_people_states`(`user_id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_people_sources` ADD CONSTRAINT `ai_people_sources_job_id_fkey` FOREIGN KEY (`job_id`) REFERENCES `ai_jobs`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
