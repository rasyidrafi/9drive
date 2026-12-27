-- Clean pre-release cutover. Run with application writers stopped. Abort before
-- changing persistent tables if there is legacy AI state; there is no importer.
CREATE TEMPORARY TABLE `ai_profile_cutover_guard` (
    `must_be_empty` INTEGER NOT NULL,
    UNIQUE INDEX `legacy_ai_state_requires_empty_database` (`must_be_empty`)
);
INSERT INTO `ai_profile_cutover_guard` VALUES (1);
INSERT INTO `ai_profile_cutover_guard`
SELECT 1 WHERE EXISTS (SELECT 1 FROM `ai_jobs`)
    OR EXISTS (SELECT 1 FROM `ai_automation_policies`)
    OR EXISTS (SELECT 1 FROM `ai_automation_grants`)
    OR EXISTS (SELECT 1 FROM `ai_vector_policies`)
    OR EXISTS (SELECT 1 FROM `ai_vector_entries`)
    OR EXISTS (SELECT 1 FROM `ai_vector_leases`)
    OR EXISTS (SELECT 1 FROM `ai_canonical_previews`)
    OR EXISTS (SELECT 1 FROM `ai_people_states`)
    OR EXISTS (SELECT 1 FROM `ai_people`)
    OR EXISTS (SELECT 1 FROM `ai_people_sources`)
    OR EXISTS (SELECT 1 FROM `ai_people_faces`)
    OR EXISTS (SELECT 1 FROM `ai_people_thumbnails`)
    OR EXISTS (SELECT 1 FROM `ai_people_rejections`)
    OR EXISTS (SELECT 1 FROM `ai_people_questions`)
    OR EXISTS (SELECT 1 FROM `ai_people_work`)
    OR EXISTS (SELECT 1 FROM `ai_people_operations`);
DROP TEMPORARY TABLE `ai_profile_cutover_guard`;

DROP TABLE `ai_people_work`, `ai_people_thumbnails`, `ai_people_rejections`, `ai_people_questions`;
DROP TABLE `ai_people_faces`;
DROP TABLE `ai_people_sources`, `ai_people`;

CREATE TABLE `ai_profiles` (
    `id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `task` VARCHAR(48) COLLATE utf8mb4_0900_bin NOT NULL,
    `model_id` VARCHAR(96) COLLATE utf8mb4_0900_bin NOT NULL,
    `model_revision` VARCHAR(96) COLLATE utf8mb4_0900_bin NOT NULL,
    `spec` JSON NOT NULL,
    `spec_digest` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`),
    UNIQUE INDEX `ai_profile_model_key` (`task`, `model_id`, `model_revision`),
    UNIQUE INDEX `ai_profile_task_key` (`task`, `id`),
    UNIQUE INDEX `ai_profile_exact_key` (`task`, `id`, `model_id`, `model_revision`),
    CONSTRAINT `ai_profile_id_hex` CHECK (REGEXP_LIKE(`id`, '^[0-9a-f]{64}$', 'c')),
    CONSTRAINT `ai_profile_digest_hex` CHECK (REGEXP_LIKE(`spec_digest`, '^[0-9a-f]{64}$', 'c')),
    CONSTRAINT `ai_profile_model_nonempty` CHECK (`model_id` <> '' AND `model_revision` <> '')
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_owner_profiles` (
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `disposition` ENUM('available', 'archived', 'erasing') NOT NULL DEFAULT 'available',
    `scope_epoch` INTEGER NOT NULL DEFAULT 0,
    `retain_index` BOOLEAN NOT NULL DEFAULT TRUE,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`user_id`, `profile_id`),
    CONSTRAINT `ai_owner_profiles_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `ai_owner_profiles_profile_id_fkey` FOREIGN KEY (`profile_id`) REFERENCES `ai_profiles` (`id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT `ai_owner_profile_epoch_nonnegative` CHECK (`scope_epoch` >= 0)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `workers` MODIFY COLUMN `managed_key` VARCHAR(96) NULL;

ALTER TABLE `files` ADD UNIQUE INDEX `files_owner_key` (`user_id`, `id`);

ALTER TABLE `ai_automation_policies`
    ADD COLUMN `policy_version` INTEGER NOT NULL DEFAULT 0,
    ADD CONSTRAINT `ai_automation_policy_version_nonnegative` CHECK (`policy_version` >= 0);

ALTER TABLE `ai_automation_grants`
    DROP COLUMN `model_id`,
    DROP COLUMN `model_revision`,
    MODIFY COLUMN `task` VARCHAR(48) COLLATE utf8mb4_0900_bin NOT NULL,
    ADD COLUMN `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NULL,
    ADD CONSTRAINT `ai_automation_grants_task_profile_id_fkey`
        FOREIGN KEY (`task`, `profile_id`) REFERENCES `ai_profiles` (`task`, `id`) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE `ai_jobs` DROP FOREIGN KEY `ai_jobs_file_id_fkey`;

ALTER TABLE `ai_jobs`
    DROP INDEX `ai_job_people_source_key`,
    DROP INDEX `ai_job_vector_scan_idx`,
    DROP COLUMN `result`,
    MODIFY COLUMN `task` VARCHAR(48) COLLATE utf8mb4_0900_bin NOT NULL,
    MODIFY COLUMN `model_id` VARCHAR(96) COLLATE utf8mb4_0900_bin NOT NULL,
    MODIFY COLUMN `model_revision` VARCHAR(96) COLLATE utf8mb4_0900_bin NOT NULL,
    MODIFY COLUMN `execution_model_id` VARCHAR(96) COLLATE utf8mb4_0900_bin NULL,
    MODIFY COLUMN `execution_model_revision` VARCHAR(96) COLLATE utf8mb4_0900_bin NULL,
    ADD COLUMN `base_result_id` CHAR(36) NULL,
    ADD COLUMN `base_revision` INTEGER NULL,
    ADD COLUMN `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NULL,
    ADD COLUMN `scope_epoch` INTEGER NULL,
    ADD COLUMN `source_version` CHAR(64) COLLATE utf8mb4_0900_bin NULL,
    ADD UNIQUE INDEX `ai_job_result_key` (`user_id`, `id`, `file_id`, `task`),
    ADD UNIQUE INDEX `ai_job_pinned_result_key` (`user_id`, `id`, `file_id`, `task`, `profile_id`),
    ADD INDEX `ai_job_owner_file_idx` (`user_id`, `file_id`),
    ADD INDEX `ai_job_owner_profile_idx` (`user_id`, `profile_id`, `updated_at`),
    ADD CONSTRAINT `ai_job_owner_file_fkey`
        FOREIGN KEY (`user_id`, `file_id`) REFERENCES `files` (`user_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT `ai_job_exact_profile_fkey`
        FOREIGN KEY (`task`, `profile_id`, `model_id`, `model_revision`)
        REFERENCES `ai_profiles` (`task`, `id`, `model_id`, `model_revision`) ON DELETE RESTRICT ON UPDATE RESTRICT,
    ADD CONSTRAINT `ai_job_queue_binding` CHECK (
        (`profile_id` IS NULL AND `model_id` = '' AND `model_revision` = '') OR
        (`profile_id` IS NOT NULL AND `model_id` <> '' AND `model_revision` <> '')
    );

CREATE TABLE `ai_results` (
    `id` CHAR(36) NOT NULL,
    `job_id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `file_id` CHAR(36) NOT NULL,
    `task` VARCHAR(48) COLLATE utf8mb4_0900_bin NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NULL,
    `model_id` VARCHAR(96) COLLATE utf8mb4_0900_bin NOT NULL,
    `model_revision` VARCHAR(96) COLLATE utf8mb4_0900_bin NOT NULL,
    `taxonomy_version` INTEGER NOT NULL DEFAULT 1,
    `source_version` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `frame_digests` JSON NULL,
    `result` JSON NOT NULL,
    `completed_at` DATETIME(3) NOT NULL,
    `video_face_consent` BOOLEAN NOT NULL DEFAULT FALSE,

    PRIMARY KEY (`id`),
    UNIQUE INDEX `ai_results_job_id_key` (`job_id`),
    UNIQUE INDEX `ai_result_owner_job_key` (`user_id`, `job_id`, `file_id`, `task`),
    UNIQUE INDEX `ai_result_pinned_job_key` (`user_id`, `job_id`, `file_id`, `task`, `profile_id`),
    UNIQUE INDEX `ai_result_people_source_key` (`user_id`, `profile_id`, `id`, `file_id`, `completed_at`),
    INDEX `ai_result_file_task_idx` (`user_id`, `file_id`, `task`, `profile_id`),
    INDEX `ai_result_scope_scan_idx` (`user_id`, `profile_id`, `completed_at`, `id`),
    INDEX `ai_result_task_scan_idx` (`task`, `id`),
    CONSTRAINT `ai_result_job_fkey`
        FOREIGN KEY (`user_id`, `job_id`, `file_id`, `task`) REFERENCES `ai_jobs` (`user_id`, `id`, `file_id`, `task`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `ai_result_pinned_job_fkey`
        FOREIGN KEY (`user_id`, `job_id`, `file_id`, `task`, `profile_id`)
        REFERENCES `ai_jobs` (`user_id`, `id`, `file_id`, `task`, `profile_id`) ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT `ai_result_exact_profile_fkey`
        FOREIGN KEY (`task`, `profile_id`, `model_id`, `model_revision`)
        REFERENCES `ai_profiles` (`task`, `id`, `model_id`, `model_revision`) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT `ai_result_source_version_hex` CHECK (REGEXP_LIKE(`source_version`, '^[0-9a-f]{64}$', 'c'))
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Deliberately no result/profile FK: pending remote cleanup survives deletion.
ALTER TABLE `ai_vector_entries`
    DROP PRIMARY KEY,
    DROP COLUMN `job_id`,
    ADD COLUMN `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    ADD COLUMN `result_id` CHAR(36) NOT NULL,
    ADD PRIMARY KEY (`result_id`),
    ADD INDEX `ai_vector_entry_scope_state_idx` (`user_id`, `profile_id`, `state`);

ALTER TABLE `ai_people_states`
    DROP COLUMN `cursor`,
    DROP COLUMN `failed`,
    DROP COLUMN `last_sync_at`,
    DROP COLUMN `work_key`;

CREATE TABLE `ai_people_scopes` (
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `work_key` CHAR(64) NULL,
    `cursor` CHAR(64) NULL,
    `failed` BOOLEAN NOT NULL DEFAULT FALSE,
    `last_sync_at` DATETIME(3) NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT FALSE,

    PRIMARY KEY (`user_id`, `profile_id`),
    CONSTRAINT `ai_people_scopes_user_id_fkey`
        FOREIGN KEY (`user_id`) REFERENCES `ai_people_states` (`user_id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `ai_people_scopes_user_id_profile_id_fkey`
        FOREIGN KEY (`user_id`, `profile_id`) REFERENCES `ai_owner_profiles` (`user_id`, `profile_id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `people_identities` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `name` VARCHAR(191) NULL,
    `hidden` BOOLEAN NOT NULL DEFAULT FALSE,
    `cover_id` CHAR(64) NULL,

    PRIMARY KEY (`id`),
    UNIQUE INDEX `people_identity_owner_key` (`user_id`, `id`),
    INDEX `people_identity_hidden_idx` (`user_id`, `hidden`),
    CONSTRAINT `people_identities_user_id_fkey`
        FOREIGN KEY (`user_id`) REFERENCES `ai_people_states` (`user_id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_clusters` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `identity_id` CHAR(36) NULL,
    `provisional` BOOLEAN NOT NULL DEFAULT FALSE,
    `separated` JSON NOT NULL,

    PRIMARY KEY (`id`),
    UNIQUE INDEX `ai_cluster_scope_key` (`user_id`, `profile_id`, `id`),
    INDEX `ai_cluster_identity_idx` (`user_id`, `identity_id`, `profile_id`, `id`),
    CONSTRAINT `ai_clusters_user_id_profile_id_fkey`
        FOREIGN KEY (`user_id`, `profile_id`) REFERENCES `ai_people_scopes` (`user_id`, `profile_id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `ai_clusters_user_id_identity_id_fkey`
        FOREIGN KEY (`user_id`, `identity_id`) REFERENCES `people_identities` (`user_id`, `id`) ON DELETE NO ACTION ON UPDATE NO ACTION
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_sources` (
    `result_id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `file_id` CHAR(36) NOT NULL,
    `version` DATETIME(3) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `available` BOOLEAN NOT NULL DEFAULT TRUE,

    PRIMARY KEY (`result_id`),
    UNIQUE INDEX `ai_people_source_observation_key` (`user_id`, `profile_id`, `result_id`, `file_id`),
    UNIQUE INDEX `ai_people_source_version_key` (`user_id`, `profile_id`, `result_id`, `file_id`, `version`),
    CONSTRAINT `ai_people_sources_user_id_profile_id_fkey`
        FOREIGN KEY (`user_id`, `profile_id`) REFERENCES `ai_people_scopes` (`user_id`, `profile_id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `ai_people_source_result_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `result_id`, `file_id`, `version`)
        REFERENCES `ai_results` (`user_id`, `profile_id`, `id`, `file_id`, `completed_at`) ON DELETE CASCADE ON UPDATE NO ACTION
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_faces` (
    `id` CHAR(64) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `result_id` CHAR(36) NOT NULL,
    `file_id` CHAR(36) NOT NULL,
    `slot` INTEGER NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `cluster_id` CHAR(36) NULL,
    `confirmed` BOOLEAN NOT NULL DEFAULT FALSE,
    `core` BOOLEAN NOT NULL DEFAULT FALSE,
    `quality` DOUBLE NOT NULL DEFAULT 0,
    `evidence_key` VARCHAR(191) NOT NULL,
    `frames` JSON NOT NULL,
    `suggestion` CHAR(36) NULL,
    `alternative` CHAR(36) NULL,
    `skipped` BOOLEAN NOT NULL DEFAULT FALSE,

    PRIMARY KEY (`id`),
    UNIQUE INDEX `ai_people_face_scope_key` (`user_id`, `profile_id`, `id`),
    UNIQUE INDEX `ai_people_face_slot_key` (`result_id`, `slot`),
    INDEX `ai_people_face_source_idx` (`user_id`, `profile_id`, `result_id`, `file_id`),
    INDEX `ai_people_face_membership_idx` (`user_id`, `profile_id`, `cluster_id`, `confirmed`, `core`),
    INDEX `ai_people_faces_user_id_file_id_idx` (`user_id`, `file_id`),
    CONSTRAINT `ai_people_face_source_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `result_id`, `file_id`) REFERENCES `ai_people_sources` (`user_id`, `profile_id`, `result_id`, `file_id`) ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT `ai_people_face_cluster_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `cluster_id`) REFERENCES `ai_clusters` (`user_id`, `profile_id`, `id`) ON DELETE NO ACTION ON UPDATE NO ACTION
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_thumbnails` (
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `face_id` CHAR(64) NOT NULL,
    `identity` CHAR(64) NOT NULL,
    `proof` CHAR(64) NOT NULL,
    `image` MEDIUMBLOB NOT NULL,

    PRIMARY KEY (`user_id`, `profile_id`, `face_id`),
    CONSTRAINT `ai_people_thumbnail_face_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `face_id`) REFERENCES `ai_people_faces` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_rejections` (
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `cluster_id` CHAR(36) NOT NULL,
    `face_id` CHAR(64) NOT NULL,

    PRIMARY KEY (`user_id`, `profile_id`, `cluster_id`, `face_id`),
    INDEX `ai_people_rejection_face_idx` (`user_id`, `profile_id`, `face_id`, `cluster_id`),
    CONSTRAINT `ai_people_rejection_cluster_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `cluster_id`) REFERENCES `ai_clusters` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT `ai_people_rejection_face_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `face_id`) REFERENCES `ai_people_faces` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_questions` (
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `first_id` CHAR(36) NOT NULL,
    `second_id` CHAR(36) NOT NULL,
    `evidence` CHAR(64) NOT NULL,

    PRIMARY KEY (`user_id`, `profile_id`, `first_id`, `second_id`),
    INDEX `ai_people_question_second_idx` (`user_id`, `profile_id`, `second_id`),
    CONSTRAINT `ai_people_question_first_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `first_id`) REFERENCES `ai_clusters` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT `ai_people_question_second_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `second_id`) REFERENCES `ai_clusters` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_work` (
    `user_id` CHAR(36) NOT NULL,
    `profile_id` CHAR(64) COLLATE utf8mb4_0900_bin NOT NULL,
    `face_id` CHAR(64) NOT NULL,
    `pass` INTEGER NOT NULL DEFAULT 0,
    `revision` INTEGER NOT NULL,
    `ready_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`user_id`, `profile_id`, `face_id`),
    INDEX `ai_people_work_pass_idx` (`user_id`, `profile_id`, `pass`, `face_id`),
    INDEX `ai_people_work_ready_idx` (`user_id`, `profile_id`, `ready_at`, `face_id`),
    CONSTRAINT `ai_people_work_face_fkey`
        FOREIGN KEY (`user_id`, `profile_id`, `face_id`) REFERENCES `ai_people_faces` (`user_id`, `profile_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
