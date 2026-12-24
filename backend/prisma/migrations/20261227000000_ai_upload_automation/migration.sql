-- Only a successful application upload sets uploaded_at. Keep all pre-existing
-- and provider-discovered files NULL; there is no automatic backfill.
ALTER TABLE `files`
    ADD COLUMN `uploaded_at` DATETIME(3) NULL,
    ADD COLUMN `ai_automation_processed_at` DATETIME(3) NULL,
    ADD INDEX `files_ai_automation_pending_idx` (`user_id`, `status`, `ai_automation_processed_at`, `uploaded_at`, `id`);

ALTER TABLE `ai_jobs`
    ADD COLUMN `automatic` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `automatic_revoked` BOOLEAN NOT NULL DEFAULT false,
    ADD INDEX `ai_job_auto_revoke_idx` (`user_id`, `automatic`, `status`, `task`);

CREATE TABLE `ai_automation_policies` (
    `user_id` CHAR(36) NOT NULL,
    `consent` BOOLEAN NOT NULL DEFAULT false,
    `face_consent` BOOLEAN NOT NULL DEFAULT false,
    `tasks` JSON NOT NULL,
    INDEX `ai_automation_policies_consent_user_id_idx` (`consent`, `user_id`),
    PRIMARY KEY (`user_id`),
    CONSTRAINT `ai_automation_policies_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_automation_grants` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `task` VARCHAR(48) NOT NULL,
    `model_id` VARCHAR(96) NOT NULL,
    `model_revision` VARCHAR(96) NOT NULL,
    `effective_after` DATETIME(3) NOT NULL,
    `effective_until` DATETIME(3) NULL,
    INDEX `ai_automation_grant_start_idx` (`user_id`, `effective_after`),
    INDEX `ai_automation_grant_end_idx` (`user_id`, `effective_until`),
    PRIMARY KEY (`id`),
    CONSTRAINT `ai_automation_grants_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ai_automation_policies`(`user_id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
