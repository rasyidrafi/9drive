-- People has a clean cutover; refuse to discard legacy decisions implicitly.
CREATE TEMPORARY TABLE `_people_cutover_check` (`has_legacy_people` INTEGER NOT NULL CHECK (`has_legacy_people` = 0));
INSERT INTO `_people_cutover_check` VALUES (
    EXISTS (SELECT 1 FROM `ai_people_sources`)
    OR EXISTS (SELECT 1 FROM `ai_people`)
    OR EXISTS (SELECT 1 FROM `ai_people_states` WHERE `undo` IS NOT NULL)
);
DROP TEMPORARY TABLE `_people_cutover_check`;

ALTER TABLE `ai_people_sources` DROP FOREIGN KEY `ai_people_sources_job_id_fkey`;
ALTER TABLE `ai_people_states` DROP COLUMN `undo`;
ALTER TABLE `ai_people` ADD COLUMN `provisional` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `separated` JSON NOT NULL;
ALTER TABLE `ai_people_sources` DROP COLUMN `faces`, ADD COLUMN `file_id` CHAR(36) NOT NULL,
    ADD COLUMN `available` BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE `ai_people_faces` (
    `id` CHAR(64) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `job_id` CHAR(36) NOT NULL,
    `file_id` CHAR(36) NOT NULL,
    `slot` INTEGER NOT NULL,
    `space` VARCHAR(76) NOT NULL,
    `person_id` CHAR(36) NULL,
    `confirmed` BOOLEAN NOT NULL DEFAULT false,
    `core` BOOLEAN NOT NULL DEFAULT false,
    `quality` DOUBLE NOT NULL DEFAULT 0,
    `evidence_key` VARCHAR(191) NOT NULL,
    `frames` JSON NOT NULL,
    `suggestion` CHAR(36) NULL,
    `alternative` CHAR(36) NULL,
    `skipped` BOOLEAN NOT NULL DEFAULT false,

    INDEX `ai_people_face_source_idx`(`user_id`, `job_id`, `file_id`, `space`),
    INDEX `ai_people_face_membership_idx`(`user_id`, `person_id`, `space`, `confirmed`, `core`),
    INDEX `ai_people_face_file_idx`(`user_id`, `file_id`),
    UNIQUE INDEX `ai_people_face_owner_key`(`user_id`, `id`),
    UNIQUE INDEX `ai_people_face_slot_key`(`user_id`, `job_id`, `slot`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_rejections` (
    `user_id` CHAR(36) NOT NULL,
    `person_id` CHAR(36) NOT NULL,
    `face_id` CHAR(64) NOT NULL,

    INDEX `ai_people_rejection_face_idx`(`user_id`, `face_id`, `person_id`),
    PRIMARY KEY (`user_id`, `person_id`, `face_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_questions` (
    `user_id` CHAR(36) NOT NULL,
    `first_id` CHAR(36) NOT NULL,
    `second_id` CHAR(36) NOT NULL,
    `evidence` CHAR(64) NOT NULL,

    INDEX `ai_people_question_second_idx`(`user_id`, `second_id`),
    PRIMARY KEY (`user_id`, `first_id`, `second_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_operations` (
    `id` CHAR(36) NOT NULL,
    `user_id` CHAR(36) NOT NULL,
    `revision` INTEGER NOT NULL,
    `kind` VARCHAR(32) NOT NULL,
    `entry` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ai_people_operation_revision_idx`(`user_id`, `revision`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `ai_people_work` (
    `user_id` CHAR(36) NOT NULL,
    `face_id` CHAR(64) NOT NULL,
    `pass` INTEGER NOT NULL DEFAULT 0,
    `revision` INTEGER NOT NULL,

    INDEX `ai_people_work_pass_idx`(`user_id`, `pass`, `face_id`),
    PRIMARY KEY (`user_id`, `face_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE UNIQUE INDEX `ai_job_people_source_key` ON `ai_jobs`(`user_id`, `id`, `file_id`);
CREATE UNIQUE INDEX `ai_person_owner_key` ON `ai_people`(`user_id`, `id`);
CREATE UNIQUE INDEX `ai_people_source_job_key` ON `ai_people_sources`(`user_id`, `job_id`, `file_id`);
CREATE UNIQUE INDEX `ai_people_source_observation_key` ON `ai_people_sources`(`user_id`, `job_id`, `file_id`, `space`);

ALTER TABLE `ai_people_sources` ADD CONSTRAINT `ai_people_sources_user_id_job_id_file_id_fkey` FOREIGN KEY (`user_id`, `job_id`, `file_id`) REFERENCES `ai_jobs`(`user_id`, `id`, `file_id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ai_people_faces` ADD CONSTRAINT `ai_people_faces_user_id_job_id_file_id_space_fkey` FOREIGN KEY (`user_id`, `job_id`, `file_id`, `space`) REFERENCES `ai_people_sources`(`user_id`, `job_id`, `file_id`, `space`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ai_people_faces` ADD CONSTRAINT `ai_people_faces_user_id_person_id_fkey` FOREIGN KEY (`user_id`, `person_id`) REFERENCES `ai_people`(`user_id`, `id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE `ai_people_rejections` ADD CONSTRAINT `ai_people_rejections_user_id_person_id_fkey` FOREIGN KEY (`user_id`, `person_id`) REFERENCES `ai_people`(`user_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE `ai_people_rejections` ADD CONSTRAINT `ai_people_rejections_user_id_face_id_fkey` FOREIGN KEY (`user_id`, `face_id`) REFERENCES `ai_people_faces`(`user_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE `ai_people_questions` ADD CONSTRAINT `ai_people_questions_user_id_first_id_fkey` FOREIGN KEY (`user_id`, `first_id`) REFERENCES `ai_people`(`user_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE `ai_people_questions` ADD CONSTRAINT `ai_people_questions_user_id_second_id_fkey` FOREIGN KEY (`user_id`, `second_id`) REFERENCES `ai_people`(`user_id`, `id`) ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE `ai_people_operations` ADD CONSTRAINT `ai_people_operations_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `ai_people_states`(`user_id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ai_people_work` ADD CONSTRAINT `ai_people_work_user_id_face_id_fkey` FOREIGN KEY (`user_id`, `face_id`) REFERENCES `ai_people_faces`(`user_id`, `id`) ON DELETE CASCADE ON UPDATE CASCADE;
