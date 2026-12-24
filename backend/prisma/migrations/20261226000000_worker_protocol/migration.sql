-- CreateTable
CREATE TABLE `ai_workers` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `name` VARCHAR(80) NOT NULL,
    `model_id` VARCHAR(96) COLLATE utf8mb4_bin NOT NULL,
    `model_revision` VARCHAR(96) COLLATE utf8mb4_bin NOT NULL,
    `max_concurrency` INTEGER NOT NULL DEFAULT 1,
    `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
    `enrollment_hash` CHAR(64) NULL,
    `enrollment_expires_at` DATETIME(3) NULL,
    `credential_hash` CHAR(64) NULL,
    `session_hash` CHAR(64) NULL,
    `session_expires_at` DATETIME(3) NULL,
    `last_seen_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `ai_workers_enrollment_hash_key`(`enrollment_hash`),
    UNIQUE INDEX `ai_workers_credential_hash_key`(`credential_hash`),
    UNIQUE INDEX `ai_workers_session_hash_key`(`session_hash`),
    INDEX `ai_workers_user_id_created_at_idx`(`user_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ai_jobs` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `file_id` CHAR(36) NOT NULL,
    `task` VARCHAR(48) NOT NULL DEFAULT 'image.classification',
    `model_id` VARCHAR(96) COLLATE utf8mb4_bin NOT NULL,
    `model_revision` VARCHAR(96) COLLATE utf8mb4_bin NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'queued',
    `priority` INTEGER NOT NULL DEFAULT 10,
    `attempt` INTEGER NOT NULL DEFAULT 0,
    `available_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `worker_id` CHAR(36) NULL,
    `lease_hash` CHAR(64) NULL,
    `lease_expires_at` DATETIME(3) NULL,
    `completed_at` DATETIME(3) NULL,
    `error_code` VARCHAR(48) NULL,
    `result` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `ai_job_claim_idx`(`user_id`, `task`, `model_id`, `model_revision`, `status`, `priority`, `available_at`, `id`),
    INDEX `ai_jobs_worker_id_status_lease_expires_at_idx`(`worker_id`, `status`, `lease_expires_at`),
    INDEX `ai_jobs_status_lease_expires_at_idx`(`status`, `lease_expires_at`),
    INDEX `ai_jobs_user_id_updated_at_idx`(`user_id`, `updated_at`),
    INDEX `ai_job_profile_idx`(`user_id`, `model_id`, `model_revision`, `updated_at`),
    UNIQUE INDEX `ai_jobs_file_id_task_model_id_model_revision_key`(`file_id`, `task`, `model_id`, `model_revision`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `ai_workers` ADD CONSTRAINT `ai_workers_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_jobs` ADD CONSTRAINT `ai_jobs_worker_id_fkey` FOREIGN KEY (`worker_id`) REFERENCES `ai_workers`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `ai_jobs` ADD CONSTRAINT `ai_jobs_file_id_fkey` FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Bounded owner-scoped backfill by file ID.
CREATE INDEX `files_user_id_status_id_idx` ON `files`(`user_id`, `status`, `id`);
